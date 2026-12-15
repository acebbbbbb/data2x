# DATA2X 安全与数据一致性整改 — 最终报告

| 项目 | 值 |
|---|---|
| 任务书 | `DATA2X_安全与数据一致性整改任务书.md`（仓库外，上级目录） |
| 实际审计/修改的基线 HEAD | **`2fdb88f1b73f`**（`chore: 初始化 Data2X 项目源码仓库`，分支 `main`，起始工作区干净） |
| 整改日期 | 2026-12-15 至 2026-12-16（Asia/Shanghai；第四轮为 12-15 晚至 12-16 凌晨） |
| 第四轮基线 HEAD | **`417f20f`**（第三轮提交，`main`，起始树干净；任务书为 `DATA2X_一次性完整审计与集中整改任务书.md`） |
| 工程 | `data2x`：Rust workspace（`data2x-server` v0.12.9，套件 1.100.0 工具链：`rustc 1.100.0` / `cargo 1.100.0`）+ `web/` Vue 3（Node `v26.12.1`） |
| 阶段 A 计划 | [`docs/audit/DATA2X_REMEDIATION_PLAN.md`](DATA2X_REMEDIATION_PLAN.md)（先落盘，再按用户「按照文件改，改好测试后没有问题后同步到Github」继续实施） |
| 结论 | 前三轮（SEC-01～06、DATA-01/02、第二轮 6 项、第三轮缓存身份/失效 1 项）已完成并已推送；本轮完成第四轮任务书 **P1×10、P2×11、P3-01**，并交付 P3-02 的 CI workflow/离线自检与 P3-03 的 E2E 脚本/离线自检（**GitHub Actions 实跑、main 分支保护、真实 HANA/MySQL/Doris 与拆分 Compose E2E 未执行**，见 §11.5/§11.6）。当前最终实测：全量 **385 passed / 0 failed / 1 ignored**，fmt/check/clippy/web build 通过；clean-context 镜像构建 rc=0、secret scan 31/0、selftest 124/124；**未连接/未改动任何生产环境**。残余风险与未执行验证见 §7、§10.4、§11.6，不能把本报告理解为「系统已绝对安全」 |

> 本报告与整改代码位于同一个提交。`2fdb88f1b73f` 是整改前的基线，也是实际审计和修改的起点；整改提交的 SHA 见推送后的 `git log -1` / 交付消息。

---

## 1. 验证总览（实测）

> **当前交付状态（2026-12-16 04:59，第四轮收口）见 [§11.5](#115-第四轮最终实测)**：全量 `cargo test --workspace --offline` **385 passed / 0 failed / 1 ignored**（lib 381 + 集成 4；ignored 为手工恢复演练用例，已单独 exit 0），fmt/check/clippy/web build 通过，镜像构建/扫描/selftest 见 §11.5。下面第一节的第三轮/第二轮/首轮实测保留为历史记录。

### 第三轮复审 P1 缓存修复后最终实测（2026-12-15 22:05–22:16；当前交付状态）

工作目录：`data2x/`。环境同下（Windows 上 `TMP`/`TEMP`/`TMPDIR` 指向 `data/_testtmp`，`CARGO_NET_OFFLINE=true`）。日志位于 `data/_testtmp/r3/round3_gate.log`（被 `.gitignore` 忽略、未提交）。

| 检查 | 结果 | 证据（`round3_gate.log`） |
|---|---|---|
| `cargo fmt --all -- --check` | **exit 0**（5.0s；运行前 `cargo fmt --all` exit 0） | `round3_gate.log` |
| `cargo check --workspace --locked` | **exit 0**（44.3s） | `round3_gate.log` |
| `cargo clippy --workspace --all-targets --all-features --locked -- -D warnings` | **exit 0**（38.8s） | `round3_gate.log` |
| `cargo test --workspace --locked` | **exit 0**（549.0s 墙钟）；lib **265 passed / 0 failed / 0 ignored**（311.30s）；6 个 bin 0 tests；`tests/sec01_startup.rs` **4 passed / 0 failed / 0 ignored**（1.75s）；Doc-tests 0。合计 **269 passed / 0 failed** | `round3_gate.log` |
| `npm run build`（`web/`） | **exit 0**（28.1s；vite v6.4.5，95 modules，built in 19.01s） | `round3_gate.log` |
| `git diff --check` | **exit 0**（提交前用 Git 全路径复跑） | 见交付消息 |

第三轮变更后的领域用例数（均在全量运行中通过）：`api::dataapi` **22**（原 18，新增 4 条缓存回归：分隔符/多值边界碰撞、接口定义或 `SHOW GRANTS` 摘要变化、连接 id/配置变化、关闭 `data_readonly` 后旧缓存拒绝）；其余同第二轮：`api::metrics` 8、`api::policy` 5（178 条矩阵，Admin 141）、`auth::tests` 35、`boot` 1、`api::jobs` 12。定向先行实测：`cargo test -p data2x-server --lib api::dataapi::tests` → 22 passed / 0 failed（243 filtered out）。

### 第二轮复审 + 内部复审 BLOCKER 收口后实测（历史，2026-12-15 20:46；已被第三轮取代）

| 检查 | 结果 | 证据（`data/_testtmp/`） |
|---|---|---|
| `cargo fmt --all -- --check` | **exit 0**（3.5s） | `round2_final2_gate.log` |
| `cargo check --workspace --locked` | **exit 0**（55.2s） | `round2_final2_gate.log` |
| `cargo test --workspace --locked` | **exit 0**（443s 墙钟）；lib **261 passed / 0 failed / 0 ignored**（220.12s）；6 个 bin 0 tests；`tests/sec01_startup.rs` **4 passed**（1.37s）；Doc-tests 0。合计 **265 passed / 0 failed** | `round2_final2_test.log` |
| `cargo clippy --workspace --all-targets --all-features --locked -- -D warnings` | **exit 0**（76.1s） | `round2_final2_gate.log` |
| `npm run build`（`web/`） | **exit 0**（26.1s；vite build 17.25s，95 modules） | `round2_final2_gate.log` |
| `git diff --check` | **exit 0**（提交前复跑） | 见交付消息 |

第二轮变更后的领域用例数（均在全量运行中通过；`round2_final2_test.log`）：`api::metrics` **8**（原 1）、`api::dataapi` **18**（原 14）、`api::policy` **5（178 条矩阵，Admin 141）**、`auth::tests` **35**（原 12）、`boot` **1**（新增）、`api::jobs` **12**；其余同首轮。新增覆盖：连接级指标脱敏/列掩码/跨连接隔离、Data API 专属只读凭据（`conn_for` 不返回主账号）+ 未启用/缺凭据 400 + `SHOW GRANTS` 白名单 parser 正反例、审计凭据字段不回显、初始弱口令拒绝启动且不写库、初始管理员并发首启幂等、API Key 生命周期审计（普通用户 403 / admin 200 / `old_meta`/`new_meta` 完整元数据 / 不含明文与哈希）、`insecure_cookie_warning`（仅 `all`/`control`）、`assign_children` 全量校验。

### 首轮整改后实测（历史，2026-12-15 17:42–17:51）

工作目录：`data2x/`。Windows 上把 `TMP`/`TEMP`/`TMPDIR` 指向 `data/_testtmp`（`engine::backup` 等测试需要可写临时目录；这是沙箱环境问题，与代码无关），`CARGO_NET_OFFLINE=true`。以下日志位于 `data/_testtmp/`（被 `.gitignore` 忽略、未提交）：

| 检查 | 结果 | 证据 |
|---|---|---|
| `cargo fmt --all -- --check` | **exit 0** | 2026-12-15 17:51 复跑 |
| `cargo check --workspace --locked` | **exit 0**（19.62s） | `final_check.log` |
| `cargo test --workspace --locked` | **exit 0**；`data2x-server` lib **252 passed / 0 failed / 0 ignored**（197.17s）；6 个 bin 0 tests；`tests/sec01_startup.rs` **4 passed / 0 failed / 0 ignored**（1.06s）；Doc-tests **0 tests**。合计 **256 passed / 0 failed** | `final_test.log`（17:42:41 起跑，17:48 完成） |
| `cargo clippy --workspace --all-targets --all-features --locked -- -D warnings` | **exit 0**（1m29s；基线既有 8 条告警全部清零，未新增 `#[allow]`） | `final_clippy.log` |
| `npm run build`（`web/`） | **exit 0**，11.07s；`vite build` 产物正常 | `final_web_build.log` |
| `git diff --check` | **exit 0**（见下方 `.gitattributes` 说明） | 17:49 复跑 |
| 基线（整改前） | lib **176 passed**；1 个 doctest 失败（`api/mcp.rs` 文档围栏）；clippy **8 条既有告警** | 见计划 §1 |

**领域用例计数（均在全量运行中通过；此前亦按模块定向复跑）**：

| 领域 | 用例数 | 日志/备注 |
|---|---|---|
| `internal_auth::tests::*`（令牌规则/常量时间/开发模式） | 10 | 随 lib |
| `api::internal::tests::*`（5 个内部端点鉴权、health） | 3 | 随 lib |
| `tests/sec01_startup.rs`（独立子进程启动失败路径） | 4 | `eh_sec01_final.log` |
| `api::policy::tests::*`（177 条矩阵、源码对账、角色矩阵） | 5 | 随 lib |
| `api::auth::tests::*`（限流、Cookie、统一错误、角色矩阵、overview 脱敏） | 10 | 随 lib（组内串行，曾约 313s） |
| `auth::tests::*`（初始口令、密码策略、TTL、PBKDF2） | 12 | 随 lib |
| `authz::tests::*`（表级授权） | 4 | 随 lib |
| `api::metrics::tests::*`（新增：表级授权 + 写操作 admin-only） | 1 | 随 lib |
| `api::dataapi::tests::*`（SEC-03/05、Key scope、管理面 admin-only） | 14 | `dataapi_single.log` |
| `api::mcp::tests::*`（scope 边界） | 7 | `mcp_single.log` |
| `api::jobs::tests::*`（DATA-02 事务/校验/回滚） | 12 | 随 lib |
| `engine::spool::tests::*`（DATA-01） | 10 | `eh_spool_final.log` |
| `engine::doris::tests::*`（SEC-04 TLS/重定向/CA） | 17 | `eh_doris_final.log` |
| `engine::native::tests::*`（spool 签名/键/编码） | 14 | 随 lib |
| `db::tests`（ensure_columns 迁移） | 1 | `eh_db_final.log` |

**前端**：`web/package.json` 实际 scripts 为 `dev=vite`、`build=vite build`、`preview=vite preview`（无 lint/typecheck 脚本）；`web/dist` 未被 Git 跟踪。

**未执行/无法在本机执行的验证**：真实 HANA / MySQL / Doris 集成；真实反向代理 TLS 终止；多副本限流；拆分部署（control/executor/notify/dataapi/modeling）端到端；浏览器 E2E 与人工 UI 交互；吞吐/压测；`cargo audit` 等依赖漏洞扫描；Doris 老集群上的实际升级演练。详见第 7 节。

---

## 2. 逐项整改

### SEC-01 — 内部令牌固定默认值 / 内部接口裸奔（P0，已修复）

**根因**：`Settings::from_env` 给 `DATA2X_INTERNAL_TOKEN` 默认值 `d2x-dev-token`；`api/internal.rs` 只用 `guard!` 判断非空，五个 `/internal/*` 操作端点任何匿名请求只要不带 token 也能过（或带默认值即可）。

**改动**：
- 新增 [`crates/data2x-server/src/internal_auth.rs`](../../crates/data2x-server/src/internal_auth.rs)：
  - `validate_internal_token`（:114）：显式令牌必须 ≥32 字节、可见 ASCII、非占位/弱口令、非周期重复、不同字符 ≥8 且 Shannon 熵 ≥3.0 bit/byte；错误只说明原因和长度，**不回显令牌**。
  - `resolve_internal_token`（:185）：生产或拆分部署（role≠`all`，或配置了 `DATA2X_EXECUTOR_URL`/`DATA2X_NOTIFY_URL`/`DATA2X_DEPS`）缺令牌/空白直接拒绝；只有「role=all + 无下游 + 显式 `DATA2X_DEV_MODE=1`」才生成 32 字节 CSPRNG 一次性令牌（重启即换），并置进程内标记。
  - `parse_dev_mode`（:64）：`1/true/yes/on` 与 `0/false/no/off` 之外的取值直接报错，避免拼错开关；`constant_time_eq`（:238）：常量时间比较，不按字节短路。
- [`src/state.rs`](../../crates/data2x-server/src/state.rs:56)：`Settings::from_env_with_role` 先解析角色/下游/DEV_MODE 并调用 `resolve_internal_token`，返回 `anyhow::Result<Settings>`；`internal_token` 默认值改为空。`Settings::from_env`（:107）保留为 `all` 角色兼容包装。
- [`src/boot.rs`](../../crates/data2x-server/src/boot.rs:93)：`boot::init` 第一行先做 `Settings::from_env_with_role(role)?`，**先于日志、数据库打开/迁移、建号等任何副作用**；开发模式只在日志里警告「一次性令牌已生成」，不打印令牌。入口 `main` 拿到 `Err` 时打印可读错误并退出非 0。
- [`src/api/internal.rs`](../../crates/data2x-server/src/api/internal.rs:71)：以请求提取器 `InternalAuth`（`FromRequestParts`）在 handler 与 JSON 提取器之前校验 `x-d2x-token` 或 `Authorization: Bearer`；常量时间比较；空配置永不授权；失败 401 统一文案。`/internal/health`（:96）保持公开，仅 `{ok, role, ...}` 最小字段，无 token/版本/数据库细节。
- 部署/文档同步：`docker-compose.split.yml` 五个服务用 `${DATA2X_INTERNAL_TOKEN:?...}` 必填；`docker-compose.yml` 不再给默认值（`${DATA2X_INTERNAL_TOKEN:-}` + `DATA2X_DEV_MODE:-0`，由应用 fail-closed）；`docker/quadlet/` 五个 unit 改为 `EnvironmentFile=/etc/data2x/internal.env`，`docker/quadlet/README.md` 给出 `umask 077`、root-only、五服务同值的说明；`scripts/dev.ps1` 未配 token 且未显式设 DEV_MODE 时自动 `DATA2X_DEV_MODE=1` 并黄色告警；`README.md` 配置表与「安全与数据一致性」章节写明规则；`docs/deploy-140.59.md` 增加生产上线检查。

**兼容性/运维注意**：
- 直接 `cargo run` 而没有任何 env 的旧用法会**启动失败**（这是有意的 fail-closed）。本地开发请用 `scripts/dev.ps1`，或显式设置 `DATA2X_DEV_MODE=1`；生产必须配置同一份 `openssl rand -hex 32` 生成的令牌到所有服务。
- 拆分部署下各服务**不能**各自随机生成；如果只给 control 配了令牌，executor 会启动失败，这是预期。
- 旧仓库历史里出现过 `d2x-dev-token`；本次未改写 Git 历史，只在代码中清除默认值并拒绝该占位值。若旧部署曾用该值，必须换新令牌。

**测试**：`internal_auth::tests::*` 10 条（强/弱令牌、占位、重复、低熵、错误不回显、DEV_MODE 严格解析、开发一次性令牌互异、常量时间语义）；`api::internal::tests::*` 3 条（5 个端点 × 无/错 header/错 Bearer 均 401 且响应不含令牌；正确 token 通过鉴权到达提取器/处理器；空 token 永不授权；health 公开且仅最小字段）；`tests/sec01_startup.rs` 4 条独立进程测试（生产缺 token 在创建 DB 前退出；占位/短/低熵拒绝；拆分角色/配置下游拒绝临时令牌；非法 `DATA2X_DEV_MODE` 拒绝）。

---

### SEC-02 — 普通用户可调用管理接口 / 角色未强制（P0，已修复）

**根因**：`api/auth.rs::guard` 只校验「有会话」，没有按路由×角色做策略；各 handler 默认按管理员能力设计，editor/viewer 可调用任务、连接、用户、权限、系统、指标写等管理面。

**改动**：
- 新增 [`src/api/policy.rs`](../../crates/data2x-server/src/api/policy.rs)：`Access::{Public, SelfOnly, Editor, Member, Admin}`（:42）；`ROUTES: &[(method, MatchedPath, Access)]`（:72）共 **178 条**（第二轮新增 `GET /api/keys/audit`）；`classify`（:272）按 HTTP 方法 + axum `MatchedPath`（**不是原始 URI**）精确匹配；`allows`（:287）只认精确小写角色 `admin`/`editor`/`viewer`，其他字符串（`Admin`、`root`、带空格、空串）一律拒绝；未登记路由返回 `None` → 403（fail-closed）。测试扫描全部 `.route(` 调用做双向对账：漏登记/陈旧登记都会失败。
- `guard`（[`src/api/auth.rs`](../../crates/data2x-server/src/api/auth.rs:164)，在 `boot.rs:189` 以 `layer` 挂载于路由匹配之后）：`/api/*` 必须命中策略；`Public` 放行；其余查会话（查询 DB 失败 → 500，不当作匿名）；角色不允许 → 403 + 告警日志；无会话/过期 → 401。非 `/api` 的 `/open/*`、`/mcp`、`/internal/*`、`/metrics`、静态资源由各自机制处理。
- **分布（docs/security-rbac.md 附录 A 为逐条矩阵）**：Public 16、SelfOnly 4、Editor 14、Member 3、Admin 141（合计 178 = 134 个 `.route` 调用按方法/路径展开并去重后的规则数）。
  - **admin-only（141）**：所有用户/权限/系统/密钥/连接/探测/数据 API/物化视图写/指标写/告警策略/质量写/血缘写/通知/任务设计等高危面。`/api/keys*`（含 `GET /api/keys/audit`）全组 admin-only；`*`、`mcp:write` 或空 `apis` 的 Key 只有 admin 可以签发/修改（非 admin 在路由层与 `ensure_scope_issuable` 双层拒绝；见 SEC-03/05）。
  - **editor 额外白名单（14）**：任务、运行、链路、增量、对账等设计/执行只读与任务写相关端点（以 `policy.rs` 表为准）；editor 不能再管理连接、用户、权限、系统、指标定义写入等。
  - **Member（3）**：`POST /api/metrics/query` 等表级授权读端点——任意已登录角色可到达 handler，但 handler 仍执行 `can_read` / 列脱敏（见 [`api/metrics.rs`](../../crates/data2x-server/src/api/metrics.rs:390) 与 :1020 新测试）。
  - **SelfOnly（4）**：`/api/auth/me`、`/api/auth/password` 等本人接口。
- Handler 纵深防御（即使误改策略也不越权）：
  - `api::auth::require_admin`（:146）覆盖用户管理、重置口令、权限、系统设置等写入口；
  - `api/dataapi.rs` 的 `list/one/create/update/remove/test_run/try_run/calls/keys/*` 第一行 `require_admin`；`ensure_scope_issuable`（:391）禁止非 admin 或越权签发高权限 scope；
  - `api/metrics.rs` 读按表授权；写入口仅 admin。
  - `/api/overview` 对非 admin 不返回 `st_url`（[`api/overview.rs`](../../crates/data2x-server/src/api/overview.rs)）；`/api/metrics` 响应不改既有形状。
  - 路由层之外仍有既有 `authz.rs` 表级授权（`can_read`/`can_write`、列脱敏）；`api/mcp.rs::scope_ok`（:208）继续限制 API Key 的 scope（`mcp:write` 写权限只来自显式写 scope；`*`/`mcp:write` Key 仅 admin 可签发，历史存量 Key 需审计）。

**行为变化（升级必读）**：
- editor 不再能写连接/密钥/用户/权限/系统设置/指标定义/数据 API；viewer 除本人接口与表级授权读（metrics）外，调用任务/运行/总览/血缘/目录等只读端点会 403（是否可读以 `policy.rs` 为准；`Member` 仅 3 条）。前端若按旧权限展示入口，接口会返回 403。
- 新增用户/改密/重置口令统一走密码策略（SEC-06），旧弱口令账号仍可登录但下次改密会被强制新规则（不强制过期）。
- 无角色的未知字符串账号按拒绝处理；数据库里手工写入的异常角色不再被当作管理员。

**测试**：`api::policy::tests::*` 5（178 条对账、`allows` 矩阵、敏感路由抽样、editor/member 精确集合、Admin/Editor/Member 边界）；`api::auth::tests::*` 10（`router_role_matrix` 走真实路由表：admin 全通、editor 14 条白名单逐条 200/非 403、member 仅 3 条、viewer 越权 403、未登记 403、AUTH=off 旁路、overview 隐藏 `st_url`）；`authz::tests::*` 4（表级仍生效）；`api::metrics::tests::*` 8；`api::dataapi::tests::*` 18（管理面 admin-only、只读凭据边界、Key 审计）；`api::mcp::tests::*` 7（scope 边界）。逐路由清单见 [`docs/security-rbac.md`](../security-rbac.md)。

---

### SEC-03 — SQL 测试/预览接口可绕过表级授权 / 管理面越权（P0，已修复）

**根因**：`POST /api/dataapis/test` 与 `POST /api/dataapis/{id}/try` 在读取连接、拼接/执行 SQL 前未限制调用者；普通用户可借连接凭据对任意源库执行只读查询；数据 API 管理本身也未做 admin 校验；`mcp:write`/`*` Key 可被非 admin 创建或扩大权限。

**改动**（[`src/api/dataapi.rs`](../../crates/data2x-server/src/api/dataapi.rs)）：
- `test_run`（:545）在读取 `sql_readonly` 配置、加载连接、执行 SQL **之前**先 `require_admin`；`try_run`（:597）在 `load_api`、`run_api` 之前先 `require_admin`。非 admin 得到 403，且**不建连、不执行任何 SQL**，错误体不回显连接串/SQL。
- `list/one/create/update/remove/calls/keys/create_key/update_key/key_usage/remove_key` 全部第一行 `require_admin`（约 :746 起）。
- `ensure_scope_issuable`（:391）：把 `*`、`mcp:write`（忽略大小写）以及空/空白/纯逗号（历史「全部允许」语义）视为高权限 scope，**仅 admin 可签发**；`create_key`/`update_key` 先 `require_admin`（非 admin 一律 403），并在 `:753`/`:805` 再调用 `ensure_scope_grant`（:403）复核，不能通过修改绕过。
- `mcp.rs::scope_ok` + 新测试 `scope_ok_edge_cases_stay_read_only`（:943）：空、空白、纯逗号、`mcp:read` 等不允许写；写 scope 必须显式 `mcp:write`。
- **SQL 只读边界（第二轮复审 + BLOCKER 收口后更新）**：Data API 只用连接上配置的**专属只读凭据**（`data_ro_username`/`data_ro_password`，加密存储、只写不回显），`data_readonly` 未启用或缺只读凭据返回 400 且不建连、不执行；每次执行前用只读账号执行 `SHOW GRANTS` 并按白名单（`SELECT`/`SELECT_PRIV`、`SHOW VIEW`、`SHOW DATABASES`、`USAGE`/`USAGE_PRIV`）校验，任何写/管理/`WITH GRANT OPTION`/角色/未知授权或解析失败一律拒绝；同步任务/`load_cfg` 仍用主账号，不受该开关限制。`sql_readonly`（前缀/分号）仍保留但只是辅助，不是 SQL AST 沙箱；未连真实 MySQL/Doris 验证 `SHOW GRANTS` 实际输出。详细见第 9 节第 2 项与 [`docs/deploy-140.59.md`](../deploy-140.59.md)。OpenAPI `/open/openapi.json` 与 `/open/{name}` 使用同一套 scope 授权（SEC-05）。

**测试**：`api::dataapi::tests::*` 18 passed：普通用户调用 `test_run`/`try_run`/管理接口 403 且无副作用；admin 可管理；Key scope 越权签发/扩权被拒；`/open` + `_catalog` scope 正反例；`open_catalog_and_openapi_require_catalog_scope`；Data API 只读凭据边界与 `SHOW GRANTS` parser 正反例；`api::mcp::tests::*` 7 passed。未做真实 MySQL/Doris 集成（见第 7 节）。

---

### SEC-04 — Doris Stream Load 明文传输 / 重定向泄露凭据（P0，已修复）

**根因**：Doris 目标固定 `http://`，Basic 认证头随每次请求发送；重定向时可能把 `Authorization` 带到任意主机；无 TLS 校验选项。

**改动**：
- [`src/engine/doris.rs`](../../crates/data2x-server/src/engine/doris.rs)：新增 `DorisTls`（:35）与 `DorisScheme`，`DorisTls::default()` 为 **https + verify=true**；`from_parts`（:57）缺省/未知一律按安全默认，仅显式 `http` 或显式 `verify=false` 才放开；`DorisTarget` 带 `tls`，`from_conn`（:217）从连接配置构造。
- 传输：改用 `reqwest`（`rustls-tls`，不依赖系统 OpenSSL）；`https` 时校验证书链 + 主机名（`rustls-tls` 默认），支持 `doris_ca_pem` 追加私有 CA / 自签证书；`verify=false` 仅开发使用（文档与配置 UI 告警）。
- 重定向：使用不自动跟随的 HTTP 客户端，手动处理 307/308；仅允许同 scheme+host+port 或 `doris_be_hosts` 白名单中的 BE（默认只允许 8040/8041、可写 `host:port`）；**跨主机重定向不携带 `Authorization`**；不允许降级 scheme；未知/畸形 Location 直接报错。
- 连接配置：`ConnCfg` 增加 4 个可选字段（[`meta/mod.rs`](../../crates/data2x-server/src/meta/mod.rs:23)）：`doris_scheme`、`doris_tls_verify`、`doris_be_hosts`、`doris_ca_pem`。[`db.rs`](../../crates/data2x-server/src/db.rs:553) `ensure_columns` 追加 4 列：`doris_scheme TEXT NOT NULL DEFAULT 'https'`、`doris_tls_verify INTEGER NOT NULL DEFAULT 1`、`doris_be_hosts TEXT`、`doris_ca_pem TEXT`（旧库升级后默认 HTTPS + 校验）。
- API：`api/connections.rs` 的入参 `doris_scheme`/`doris_tls_verify: Option<bool>`/`doris_be_hosts`/`doris_ca_pem` 全部可选（旧客户端不传 → https+校验）；`doris_scheme=http` 或 `doris_tls_verify=false` 时服务端日志告警；`api/probe.rs` 3 处 `DorisTarget::from_conn` 改用连接的安全配置。
- 前端：[`web/src/api.ts`](../../web/src/api.ts) 与 [`web/src/views/Connections.vue`](../../web/src/views/Connections.vue) 增加协议（https/http）、证书校验开关、BE 白名单、CA PEM 字段与风险提示（默认 `https` + 校验开）。`npm run build` 通过。
- 文档：[`docs/native-engine.md:74`](../native-engine.md)「目标端传输安全（SEC-04）」、[`docs/deploy-140.59.md`](../deploy-140.59.md)。

**兼容性/迁移**：
- 旧连接没有 4 列 → 自动 `ALTER TABLE conn ADD COLUMN`（幂等），旧行取默认 `https` + `verify=1`；旧客户端调用 `POST/PUT /api/connections` 不传新字段同样默认安全值。
- 旧 Doris 部署是明文 8040 HTTP 的，升级后会连不上：需（推荐）给 Doris 开 HTTPS 并配置 CA；或由 admin 显式将 `doris_scheme` 设为 `http`（记录告警）。这是有意的安全默认变化，不能静默降级。
- 回滚：旧版本忽略新列（SQLite 多列不影响旧查询/插入默认值）；如必须回滚到旧程序，旧程序会退回明文 HTTP——需同时知悉风险。
- 反向代理/自定义证书：把 CA 写进 `doris_ca_pem`；BE 重定向到非 FE 主机时把 BE 主机加入 `doris_be_hosts`。
- **注意**：`/api/connections/test`（若存在）也使用 `DorisTarget::from_conn`，不再绕过 TLS 设置。

**测试**：`engine::doris::tests::*` **17 passed**（`eh_doris_final.log`）：默认 https+校验；显式 http 允许；证书校验失败拒绝（自签无 CA、过期、hostname 不匹配、未知 CA）；`doris_ca_pem` 信任私有 CA；verify=false 仅显式关闭；https→http 降级/跨主机重定向拒绝；白名单 BE 的主机/端口规则；`Location` 缺失/畸形拒绝；凭据只在同源/白名单请求中发送；`from_conn` 缺省字段安全默认；`parse_allowed_hosts` 规范化。fixtures 在 `crates/data2x-server/tests/fixtures/tls/`（测试用自签 `server`/`wronghost`/`expired`/`ca`；仅本地 mock socket）。未做真实 Doris 集群验证（第 7 节）。

---

### SEC-05 — OpenAPI 公开策略与鉴权不一致（P1，已修复）

**根因**：`/open/openapi.json` 原先允许匿名或仅凭 API Key 存在即返回；`/open/{name}` 按 `apis` scope 判断，导致「OpenAPI 公开」与数据面不公开不一致，且泄露全部接口结构。

**改动**（[`src/api/dataapi.rs`](../../crates/data2x-server/src/api/dataapi.rs)）：
- `catalog`（:1632）与 `openapi`（:1654）第一行统一调用 `auth(&st, &headers, "_catalog").await?`（鉴权函数 `:969` 起；不是 `ensure_scope_grant`），在查库/构建文档前执行。要求有效 API Key（`X-API-Key` 或既有方式）：`apis` 非空时须精确包含 `_catalog`；`apis` 为空时保留历史「全部允许」语义（可访问 `_catalog`；仅 admin 可签发，属高风险遗留配置，须审计）。`*` 只在 `/mcp` 侧作通配，`/open/*` 不把 `*` 当作 `_catalog`。
- `open/{name}` 仍按该 API 的 `apis` 字段匹配，语义不变；`/open` 列表同样受 `_catalog` 约束（与文档一致）。**没有**新增匿名开关，也不回退为 owner 特权。
- 文档：[`docs/mcp.md`](../mcp.md)（:10-29、:130+）与 `docs/deploy-140.59.md` 写明 Key scope、公开/受保护边界、curl 验证；README 鉴权章节同步。

**行为变化**：
- 原先匿名可访问 `/open/openapi.json`、或任何 Key 不校验 scope 也能拿到的，现在会 401/403（fail-closed）。现有非空 `apis` 的 Key 必须显式包含 `_catalog` 才能取目录/OpenAPI；`*` Key 不覆盖 `/open*`；只有遗留空 `apis` Key（仅 admin 可签发）仍可访问全部，需审计并轮换。调用具体数据 API 的既有 `apis` 配置不受影响。
- `_catalog` 是保留 scope 名；admin 可以签发/修改 `*`、`mcp:write` 与空 `apis`（后两者是历史/高权限语义），普通用户不能签发或扩大任何 Key。

**测试**：`api::dataapi::tests::*` 18 passed，含 `open_catalog_and_openapi_require_catalog_scope`：无 Key/错 Key/Cookie → 401；仅 `open_probe` scope → 403；有 `_catalog` → 200；`*` Key 访问 `/open*` → 403；空 `apis` 遗留 Key → 200 且具体 API 可达；`/open/{name}` 对未授权 API 仍 403；`/mcp` 边界由 `mcp` 7 条覆盖。

---

### SEC-06 — 登录暴力破解 / 弱口令 / Cookie 属性（P1，已修复）

**改动**（[`src/auth.rs`](../../crates/data2x-server/src/auth.rs)、[`src/api/auth.rs`](../../crates/data2x-server/src/api/auth.rs)、[`src/api/users` 相关 handler、docs）：
- **登录限流**（进程内，`api/auth.rs:218`）：`LOGIN_MAX_FAILS=5`、`LOGIN_WINDOW_SECS=900`、`LOGIN_LOCK_SECS=900`。key = `(TCP 对端 IP, lowercase(trim(username)))`（`limiter_key` :253、`peer_ip` :319）；**只信任 `ConnectInfo<SocketAddr>`（`boot.rs:203` 带 connect info），不读 `X-Forwarded-For`**，防伪造。窗口内 5 次失败锁定 15 分钟，返回 **429 + `Retry-After`**（同时 JSON `retry_after_ms`）；锁定期在查库/验密前直接拒绝；成功登录清零；窗口过期自动清理；不存在账号也做等价 PBKDF2 并计数（避免时序枚举）；DB 查询失败是 500，不计失败、不泄露账号存在性。进程重启/多副本不共享计数（残余风险见第 7 节）。
- **统一错误**：不存在/口令错误统一 401 `账号或口令不对`；仅「口令正确但账号被停用」返回 403 `这个账号已被停用`（`login` :382 起，先验密再判停用，避免用 403/401 差异枚举停用账号）；空/畸形 JSON 走既有 400；登录响应不回显口令/hash。
- **密码策略**（`auth.rs::validate_new_password` :401）：长度 **12–256 个字符**；拒绝常见弱口令片段（`password`、`123456`、`qwerty`、`admin`、`letmein`、`welcome`、`iloveyou`、`p@ssw0rd` 等，见 `WEAK_FRAGMENTS`）；拒绝 1–4 字符片段周期重复（`aaaaaaaaaaaa`、`abcabc...`）；拒绝 4 位连续升/降序字母数字（`1234`、`abcd`、`9876`）；账号名 ≥3 字符时拒绝包含账号名（大小写不敏感）。应用于**新建用户、管理员重置口令、本人改密**（`api/auth.rs:523/580/623`）；错误文案不含口令。
- **Cookie 加固**（`api/auth.rs:338-363`）：`HttpOnly`、`SameSite=Lax`、`Path=/`；`Max-Age` 与 DB 会话 TTL 使用同一个 `clamp_session_hours`（1..=2160 小时，`auth.rs:239`）。**`Secure` 只由显式 `DATA2X_COOKIE_SECURE=on|1|true` 开启，默认关**——因为常见部署在反向代理终止 TLS、后端走 HTTP，自动按 `X-Forwarded-Proto` 判断可被伪造或误配；生产在 HTTPS 入口（或反代终止 TLS 且已知安全）时应显式开启。不提供 `TRUST_PROXY`。`logout` 清除 Cookie 时使用同样的 Secure 配置。
- **初始管理员口令**（`auth.rs::ensure_admin` :169）：认证开启时不再使用 `admin/admin`。`DATA2X_ADMIN_PASSWORD` 优先（先 trim 再校验/哈希），且第二轮起**必须通过 `validate_new_password("admin", pw)` 强口令校验**（12–256 字符、非常见弱口令/重复/连续序列/含账号名），不合规 `ensure_admin` 直接返回错误阻止启动、不落库；未设置则首启生成 20 位随机 hex 口令，只在本次启动日志显示一次。并发首启使用 `INSERT ... ON CONFLICT(username) DO NOTHING`，只有一个管理员生效、未入库的随机口令不打印。`DATA2X_AUTH=off` 本地联调模式才回退固定 `admin/admin`（启动警告；生产禁止）。
- 文档：`docs/security-auth-hardening.md`（策略参数、限流表、Cookie、反代注意、残余风险与回归）；README 配置表与安全章节。

**行为变化/运维注意**：
- 连续输错 5 次会被锁 15 分钟；脚本/自动化登录请使用 API Key 或避免失败重试；锁定状态在进程重启后清空。
- 旧账号的弱口令仍可登录（不强制改密/不使会话失效）；新设口令必须满足新策略。
- 新装或删除 `DATA2X_ADMIN_PASSWORD` 后首次启动，管理员口令在日志中；运维需立即改密并清理日志访问权限。**不要**在已初始化过的库上依赖重新生成口令（不会重置已有 admin）。
- 生产 HTTPS 必须启用 Secure Cookie：生产 `docker-compose.yml`/`docker-compose.split.yml` 与 quadlet 已默认 `DATA2X_COOKIE_SECURE=on`；直接运行裸二进制时该变量仍默认关，非 dev 且 auth on 且未开启时，仅会签发 Cookie 的 `all`/`control` 角色启动 WARN（dataapi/executor/modeling/notify 不误报）；本地 HTTP 开发用 `docker-compose.dev.yml`（仅本机）显式关闭。

**测试**：`api::auth::tests::*` 10 passed（限流 5 次锁定 15 分钟与 429/Retry-After、成功清零、key 规范化与 IP 隔离、不读 XFF、Cookie Secure 仅显式、统一错误不暴露停用账号、角色矩阵）；`auth::tests::*` 第二轮 **35 passed**（随机初始口令、环境变量优先、仅 AUTH=off 回退、口令策略正反例、TTL clamp、PBKDF2 RFC 向量，以及初始管理员强口令：合规可用/trim、弱值拒绝且不落库、未设时随机、并发首启幂等）；`boot::...` 1 passed（insecure_cookie_warning 条件矩阵 + 仅 `all`/`control` 告警角色过滤）；`api::auth` 的限流相关测试组内串行避免全局状态互相干扰。

---

### DATA-01 — Doris 目标端断点续灌签名过弱 / 身份变化未失效（P0，已修复）

**根因**：旧 spool 目录键/签名不覆盖连接身份（host/port/凭据/库等），源或目标连接变更后可能复用旧断点把数据灌到错误目标；签名可伪造/碰撞。

**改动**：
- [`src/engine/native.rs`](../../crates/data2x-server/src/engine/native.rs): `spool_sig`（:450）改为带版本 `v2:sha256:<64hex>`，覆盖完整定义：规范化后的连接身份（含 scheme/host/port/库/用户名/密码指纹等）、源表、目标表、投影列、过滤、编码版本及执行配置；`spool_sig_with_encoding`（:455）、`spool_key`（:1051）。`SPOOL_ENCODING_VERSION=1`。
- [`src/engine/spool.rs`](../../crates/data2x-server/src/engine/spool.rs): `is_current_sig`（:58）只接受 `v2:sha256:<64 lowercase hex>`；`open_for`（:112）在旧目录/无 `.sig` / 非当前签名时按「stale」丢弃（旧格式不兼容复灌），返回 `SpoolOpen::Fresh` 并在结果/日志给出 dropped reason；目录名带 16 位身份摘要；写入使用 create_new/独占；`.sig` 原子写。
- 文档：[`docs/native-engine.md:99`](../native-engine.md) 断点续灌与签名（覆盖字段、版本、连接身份）；[`docs/spool-recovery.md`](../spool-recovery.md)（签名守卫 :33、dropped/reason 对照 :60-65、运维清理建议）。
- 兼容性：升级后旧 spool 全部被视为非当前签名 → 丢弃并从头重灌（安全第一）；不会错误续灌。回滚到旧版本可继续用旧格式；如需保留进度，应在升级前让运行自然完成或接受重灌成本（文档说明）。
- 注意：spool 仍是本机磁盘数据（可能含业务数据），需按 `spool-recovery.md` 的目录权限/清理要求；签名不是加密。

**测试**：`engine::spool::tests::*` 10 passed（旧签名/缺少 `.sig`/格式错误一律 stale；v2:sha256 合法才续；`open_for` 并发/创建语义；目录键）；`engine::native::tests::*` 14 passed（签名随投影/过滤/目标表/连接身份变化，同定义稳定，覆盖编码版本，v2 格式 64 hex 等）。

---

### DATA-02 — 任务主记录与表清单非原子（P0，已修复）

**根因**：创建/更新任务时主表 `job` 与子表 `job_table` 分步写（部分写成功），中途失败留下「有主记录无表清单」或「新主记录 + 半套新表」；校验在写后才做，可出现孤儿/不完整任务；并发更新无事务保护。

**改动**（[`src/api/jobs.rs`](../../crates/data2x-server/src/api/jobs.rs)）：
- `create`（:524）、`update`（:561）、`remove`（:596）、`create_group`（:673）、`set_children`（:732）等任务写路径全部在单个 `st.db.begin()` 事务内完成（`save_tables` 接收 `&mut SqliteConnection`）：主记录 + 全部 `job_table` 子行任一失败即整体回滚（`.commit()` 失败同样返回错误，不吞）；`remove` 同时原子清理子表/依赖。
- `validate_tables`（:241）在**读取/删除旧子表之前**执行（`save_tables` 第一行；create/update handler 亦先调用：:382/:529/:567）：校验表名/目标表、`columns` 标识符、`extra_cols` 标识符与类型/表达式、`link_*` 完整性（主表必须在本任务表清单内、不能自引用、列名合法、最长 64、空白视同缺省）、同任务内表不能重复等；任何不合法返回 400，且**不留下任何孤儿主记录/半套表**。`ident_ok`（:212）统一标识符规则。
- 兼容性：旧库里已存在的非法/半成品任务不会自动删除；读取仍可用，但**更新/删除/重建**时会按新校验被拒（400）——运维需先修复脏数据（如补 link 字段/修正表名）或删除旧任务；这属于行为收紧。合法旧数据不受影响；`delete_before` 未传时沿用旧行值（既有语义保留）。
- 回滚：事务保证运行中失败不留半态；回滚代码版本不改变库结构（本项无 schema 变更）。

**测试**：`api::jobs::tests::*` **12 passed**：`create_persists_job_and_all_tables_in_one_transaction`（:1327）；`create_rejects_late_invalid_extra_col_without_orphan_job`（:1364）；`create_rolls_back_job_when_a_child_insert_fails`（:1395，故障注入子插入失败）；`update_replaces_tables_and_preserves_legacy_delete_before`（:1430）；`update_late_invalid_extra_col_leaves_job_and_tables_untouched`（:1490）；`update_rolls_back_main_and_old_tables_when_new_table_insert_fails`（:1533）；`validate_tables_enforces_link_completeness_and_references`（:1569）等 12 条（含删除/分组/子任务回滚与并发场景）。

**第二轮复审补充**：`assign_children`（`set_children`/`create_group` 共用）改为全量校验——父任务必须存在且自身不能是别的任务的子任务（只允许一层分组）、子任务必须存在、不得重复、不得自引用、子任务自己不能已有子任务，任何非法 ID 返回 400 并整体回滚；`create_group`/`set_children` 不再静默丢弃 `<=0` 的 ID。新增单测覆盖自引用/不存在/重复/非法 ID/子任务嵌套/create_group 非法子任务。

---

## 3. 权限矩阵摘要（100% 逐路由清单见 `docs/security-rbac.md` 附录 A；第二轮后 178 条）

| 角色 | 能力（按 178 条策略） |
|---|---|
| `admin` | 全部已登记路由；唯一可管理用户/权限/系统/连接/密钥/数据 API/指标写入/物化视图写入等 141 条 Admin 路由（第二轮新增 `GET /api/keys/audit`）；唯一可签发 `*`/`mcp:write`/空 `apis` API Key 的角色（审计与最小权限仍必须） |
| `editor` | admin 权限中仅 **14 条** Editor 白名单（任务/运行/链路等设计执行相关，见 policy.rs）；另可访问 SelfOnly 4 + Member 3；无连接/用户/密钥/数据 API/指标写权限 |
| `viewer` | SelfOnly 4（本人） + Member 3（表级授权读，如 metrics query）；其余 403 |
| 任意未登录 | 仅 Public 16（登录/探活/引导等；`/open/*`、`/mcp` 走 API Key；`/internal/*` 走内部令牌；`/metrics` 保持公开） |
| API Key | `/open/*`（含 catalog/openapi 的 `_catalog`）按 `apis` 精确匹配，空 `apis` 为历史「全部允许」语义；`*` 只在 `/mcp` 通配、不覆盖 `/open*`；`mcp:write`/`*`/空 `apis` 仅 admin 可签发（需审计，不推荐新发空 scope） |
| 内部调用 | `x-d2x-token` 或 `Authorization: Bearer`，仅 `/internal/*`（health 除外），常量时间比较，空配置永不通过 |

> 注：`/metrics`、`/api/health*`、`/api/health/deps`、`/api/boot`、`/api/auth/login` 等 Public 规则是既有对外/前端行为，本次**未**额外收紧；如果部署面向公网，请按第 7 节网络边界建议自行用反代/IP 白名单限制 `/metrics` 与 `/api/health/deps`。

> 第二轮后策略表为 **178 条**：Public 16 / SelfOnly 4 / Editor 14 / Member 3 / Admin 141；`.route(` 调用 134 处（`api::policy` 对账测试校验）。新增的 `GET /api/keys/audit` 归入 Admin。`api::metrics` 的 `GET /api/metrics`、`POST /api/metrics/{id}/query`、`GET /api/metrics/{id}/sql` 仍为 Member，但 handler 内按「该指标所属 Doris 连接」的 `conn_id` 做表级/列级授权（不再是全局 `conn_id=0`）。

> 第三轮（Data API 缓存）不改路由或角色：仍 **178 条**（`.route(` 134，Admin 141）；`api::dataapi` 测试由 18 增至 **22**（新增 4 条缓存回归，见 §10）。第三轮语义变更集中在 `/open` 的缓存命中前校验与缓存 key，不涉及管理面权限。

---

## 4. 数据库/配置迁移影响

1. **SQLite 自动迁移**：`db.rs::ensure_columns` 启动时幂等补列；首轮新增 `conn` 表 4 列（`doris_scheme` 默认 `https`、`doris_tls_verify` 默认 1、`doris_be_hosts`、`doris_ca_pem`）；第二轮再增 `conn.data_readonly INTEGER NOT NULL DEFAULT 0`（旧连接默认未启用 → Data API 拒绝）、`conn.data_ro_username TEXT`、`conn.data_ro_password TEXT`（专属只读凭据，口令加密存储，旧连接均为 NULL → 需 admin 在连接管理启用并补全凭据），以及新表 `api_key_audit`（`CREATE TABLE IF NOT EXISTS` + 三个索引 + `old_meta`/`new_meta` TEXT；只存 Key 元数据，不存明文/prefix/哈希）。无独立迁移文件/无降级迁移；旧库启动即迁移，旧程序兼容新列。迁移前按惯例备份 `data/data2x.db`；旧版回滚只读旧列，Doris 会回到明文 HTTP（风险自担）；`data_ro_password` 以本机 `data/.key` 加密，备份/迁移需连同该密钥文件。
2. **环境变量**（新增/变更）：
   - `DATA2X_INTERNAL_TOKEN`：不再有默认值；生产/拆分必须配置 ≥32 字节高熵值，所有服务一致。
   - `DATA2X_DEV_MODE=1`：仅本机单体开发允许生成一次性令牌；生产禁止。非法值启动失败。
   - `DATA2X_COOKIE_SECURE=on|1|true`：裸二进制默认仍为关；第二轮起生产 `docker-compose.yml`/`docker-compose.split.yml` 与 quadlet 默认 `on`，非 dev + auth on + 未开启时 `boot` 启动 WARN；本地 HTTP 开发用 `docker-compose.dev.yml`（仅 localhost）显式 `off`。
   - `DATA2X_ADMIN_PASSWORD`：可选首启管理员口令（优先于随机生成）；第二轮起**必须满足 `validate_new_password` 强口令策略**，弱值使启动失败且不建号；仅首次库为空生效。
   - 旧有 `DATA2X_AUTH=off`、`DATA2X_SESSION_HOURS`（现 clamp 1..2160）、`DATA2X_ROLE`、`DATA2X_EXECUTOR_URL`/`DATA2X_NOTIFY_URL`/`DATA2X_DEPS` 继续有效；下游地址会触发「必须显式内部令牌」判定。
3. **Spool**：升级后旧格式目录全部按 stale 丢弃重灌；不需要手工迁移，但需磁盘空间与重灌时间；不要手动伪造 `.sig`（必须 v2:sha256 64hex）。
4. **任务数据**：旧脏任务在更新时可能被新校验拒绝；合法数据不受影响。
5. **配置文档**：README 配置表、`docs/security-rbac.md`、`docs/security-auth-hardening.md`、`docs/deploy-140.59.md`、`docs/mcp.md`、`docs/native-engine.md`、`docs/spool-recovery.md`、`docker/quadlet/README.md` 已同步。
6. **Data API 缓存（第三轮，无 schema/迁移）**：缓存仍为进程内内存，无需清库或迁移。行为变化：每次 `/open` **包括缓存命中**都先重新解析当前只读连接（`data_readonly`、只读凭据）并执行 `SHOW GRANTS`，再用「接口定义 + 连接配置摘要 + 权限摘要 + 结构化参数」生成 `v2:` key；关闭只读、清空凭据、源库不可达或校验失败一律 fail-closed，旧条目不再被读取。多一次源库往返的延迟、TTL 内源数据变化仍按 `cache_secs` 刷新等边界见第 7 节与 §10。

---

## 5. 实际修改文件与关键函数（按领域）

> 完整 diff 以 `git show` 为准。下列为关键落点；行号为最终代码所在行。

- **SEC-01**：`crates/data2x-server/src/internal_auth.rs`（新）`validate_internal_token:114`、`resolve_internal_token:185`、`constant_time_eq:238`、`parse_dev_mode:64`；`api/internal.rs` `InternalAuth:71`、`health:96`、`tests:238`；`state.rs:56/107`；`boot.rs:93/119/203`；`lib.rs`；`docker-compose.yml`、`docker-compose.split.yml`、`docker/quadlet/*.container`、`docker/quadlet/README.md`、`scripts/dev.ps1`；`tests/sec01_startup.rs`（新）；`README.md`。
- **SEC-02**：`api/policy.rs`（新，`Access:42`、`ROUTES:72`、`classify:272`、`allows:287`、tests:298）；`api/auth.rs`（`require_admin:146`、`guard:164`、限流段 :218-330、`login:382`）；`api/mod.rs` 注册 `policy`；`api/mv.rs`/`overview.rs`/`system.rs`/`api/metrics.rs` 等 handler 的 `require_admin`/授权收口；`authz.rs`；`docs/security-rbac.md`（新）。
- **SEC-03/05**：`api/dataapi.rs`（`test_run:545`、`try_run:597`、`create_key:746`、`catalog:1632`、`openapi:1654`、`scope_is_elevated:382`、`ensure_scope_issuable:391`、`ensure_scope_grant:403`、tests:2568+）；`api/mcp.rs`（`scope_ok:208`、`:943`）；`docs/deploy-140.59.md`、`docs/mcp.md`。
- **SEC-04**：`engine/doris.rs`（`DorisTls:35`、`from_parts:57`、`from_conn:217`、TLS/redirect 逻辑，+1372/−82）；`api/connections.rs`（+110/−6）；`api/probe.rs`；`meta/mod.rs:23`；`db.rs:553`；`crates/data2x-server/Cargo.toml` + `Cargo.lock`（reqwest rustls 等，无升级既有依赖）；`tests/fixtures/tls/*`（新）；`web/src/api.ts`、`web/src/views/Connections.vue`；`docs/native-engine.md`、`docs/deploy-140.59.md`。
- **SEC-06**：`api/auth.rs`（+1182/−91：限流、cookie、统一错误、角色矩阵、改密策略接入）；`auth.rs`（+233/−17：`ensure_admin:169`、`find_by_name:208`、`clamp_session_hours:239`、`validate_new_password:401`）；`docs/security-auth-hardening.md`（新）；`README.md`。
- **DATA-01**：`engine/native.rs`（`spool_sig:450`、`spool_sig_with_encoding:455`、`spool_key:1051`）；`engine/spool.rs`（`is_current_sig:58`、`open_for:112`）；`engine/runner.rs`、`engine/source.rs`（配合）；`docs/native-engine.md`、`docs/spool-recovery.md`。
- **DATA-02**：`api/jobs.rs`（+1167/−45：`ident_ok:212`、`validate_tables:241`、`save_tables`、`create:524`、`update:561`、`remove:596`、`begin` 事务在 :533/:571/:600/:682/:737；tests:1327+）。
- **其他**：`.gitattributes`（新，仅为 `api/perms.rs` 既有 CRLF 行尾设置 `whitespace=cr-at-eol`，避免整文件换行改写）；`docs/audit/DATA2X_REMEDIATION_PLAN.md`、本报告。
- **第二轮复审 6 项 + 内部复审 BLOCKER 收口（2026-12-15 晚）**：`api/metrics.rs`（`doris_conn_id`、`masks_for_metric`、`ensure_table_read` 连接级化）；`api/dataapi.rs`（`conn_for` 只读凭据拦截、`verify_readonly_account`/`parse_readonly_grants`/`split_grant_privileges` SHOW GRANTS 白名单校验、`api_key_audit` 的 Transaction 写入与 `old_meta`/`new_meta`、`key_audit` handler、18 条测试）、`api/connections.rs`（`data_readonly`+`data_ro_username`/`data_ro_password` 加密存储与不回显、`has_data_ro_password`）、`db.rs`（`conn.data_readonly`/`data_ro_username`/`data_ro_password`、`api_key_audit` 表含 `old_meta`/`new_meta`、审计写入）、`auth.rs`（`validate_initial_admin_password`、`ensure_admin_with_password`、trim、`ON CONFLICT DO NOTHING` 并发幂等、35 条 tests）、`boot.rs`（`insecure_cookie_warning` 仅 `all`/`control`）、`api/jobs.rs`（`assign_children` 全量校验）、`api/policy.rs`（178 条）、`docker-compose.yml`/`docker-compose.split.yml`/`docker/quadlet/d2x-control.container`/`docker-compose.dev.yml`/`docker-compose.split.dev.yml`、`web/src/views/Connections.vue`/`web/src/views/DataApi.vue`/`web/src/api.ts`、README 与 docs 同步。
- **第三轮复审 P1（Data API 缓存，2026-12-15 22:00 后）**：`crates/data2x-server/src/api/dataapi.rs`：新增 `ResolvedConn`/`conn_identity_digest`/`resolve_conn_for`（替换 `conn_for`，`#[cfg(test)]` 包装保留）、`VerifiedConn`/`verified_conn_for`、`verify_readonly_account` 返回 `SHOW GRANTS` 摘要、拆分 `run_api_with_conn`/`run_sql_with_conn`、`cache_key` 改为 `v2:` + 结构化 JSON SHA-256、`invoke` 命中缓存前强制 `verified_conn_for` 并用同一 key 读/写缓存；新增 4 条缓存测试（`:api::dataapi::tests` 22 条）。文档：`README.md`（缓存配置表、只读边界、Key 审计、三个缓存坑）、`docs/deploy-140.59.md`（第三轮上线检查）、本报告 §10、整改计划 §10。无 DB、环境变量、前端或路由改动。

---

## 6. 失败与修复记录（供复盘）

- 基线 `cargo test` 的临时目录问题：`engine::backup` 等 10 个测试因沙箱 `TEMP` 不可写失败，指到 `data/_testtmp` 后通过——属环境，不是产品缺陷。
- 基线 clippy 8 条既有告警（dead field、`contains`→`any`、too_many_arguments、items_after_test_module、doc list、manual char comparison 等）按「与整改相邻的小修」清零，使 `-D warnings` 成为有效门禁；未做无关重构。
- 文档围栏 doctest 失败（`mcp.rs`）改为 ```text，最终 Doc-tests 0 tests。
- SEC-04 首次集成编译出现测试 fixture 相对路径错误（`../../../tests` vs `../../tests`）与 `Deref` trait object 问题（`doris.rs`），已由 engine 修复；随后 17/17 通过。
- DATA-01 一处测试夹具用 `sig("x")` 生成非 hex 签名，被新实现正确判为 legacy；只修测试输入为 `sig("c")`，**实现未放宽**（保留 fail-closed）。
- 文档同步时发现 `docs/deploy-140.59.md` 中 `/open/openapi.json` 曾有「公开」旧描述、README 有旧默认 `admin/admin` 与旧登录说明；已逐处改为最终实现（`docs/deploy-140.59.md:138` 起、`README.md` 顶部、配置表、鉴权安全章节、旧发布记录加历史注记）。

---

## 7. 残余风险、未执行验证与上线建议（必读）

**未执行的真实环境验证（不能声称已验证）**：
1. 没有连接任何真实 HANA / MySQL / Doris；全部单元/集成测试使用临时 SQLite、本地 mock TCP/TLS socket、自签证书。真实 Doris 2.x/3.x 的 Stream Load HTTPS、307/308 Location 形态、BE 端口、私有 CA 链未实测；上线前在预发按 `docs/deploy-140.59.md` 用真实只读账号做 4 态 curl 与一次小表导入。
2. 未做真实反向代理 TLS 终止下的浏览器 E2E；`DATA2X_COOKIE_SECURE` 与 `SameSite=Lax` 在跨域前端/反代路径下需按实际部署确认（若前后端不同站点，Lax 会阻止 Cookie，请使用同站反代或显式 API 头方案测试）。
3. 未做多副本/多实例的限流测试：限流是**进程内** `Mutex<HashMap>`，多副本各算各的（N 副本约等于 N×5 次尝试）；重启清空；高并发下为全局锁（请求量极大时可能成为热点）。公网/多副本部署应在网关层加等价限流，或后续引入共享存储（本次未做）。
4. 未做拆分部署（control/executor/notify/dataapi/modeling）真实联调；仅静态核对 compose/quadlet 与单进程启动失败测试。首次拆分上线请按文档验证五服务共享同一令牌、内部 health 可达、执行器/通知回调成功。
5. 未做真实数据量的性能/压测、未做 `cargo audit`/SCA 扫描、未做数据库备份/恢复演练与迁移回滚演练；迁移前请备份 SQLite 文件。
6. 未改 Git 历史：旧提交/旧文档中的 `d2x-dev-token` 与历史发布记录仍在历史里，但当前代码已无默认值并拒绝该值；曾用该令牌的部署必须轮换。

**保留（未在本次范围内消除）的风险与边界**：
- **安全不是二值**：本次只修任务书列出的 8 类问题，不能证明系统「已安全」。缺少的纵深防护（WAF、网络分段、审计告警、密钥轮换、依赖漏洞管理、渗透测试）仍建议按上线流程补齐。
- `DATA2X_AUTH=off` 仍存在：显式关闭时任何请求视为 admin（本地/内网联调用）；生产必须 `on` 并在网关封禁/清理该环境变量。旧文档中的 `admin/admin` 兜底仅在该模式生效。
- Public 面：`/metrics`（Prometheus 指标）、`/api/health*`、`/api/health/deps`、`/api/boot` 仍匿名可访问（既有产品行为，本次范围外）；面向公网建议在反向代理限制来源或改为内网/鉴权。`/open/openapi.json` 已按 `_catalog` 保护，不再匿名。
- 限流细节：按 `(peer IP, normalized username)` 计数，攻击者更换用户名/代理 IP 可绕过/放大；账号锁定可能被用于针对特定账号的 DoS（15 分钟）；无全局验证码/设备指纹。429 与 403/401 的差异仍可用于枚举「已停用且口令正确」的账号（仅在口令已知时）。
- 密码策略是规则式（长度/片段/重复/序列/账号名），不阻止 `Password!2026` 类可猜变体；PBKDF2 迭代次数沿用历史存储值（旧账号不自动升级）；无 MFA、无强制历史弱口令改密。
- API Key：`legacy` 空 `apis` 仍表示历史「全部允许」语义（为兼容存量 Key），因此**审计并轮换存量 Key**，不要新建空 scope Key（仅 admin 可签发，但 admin 账号被攻陷仍可签发）；高权限 scope（`*`、`mcp:write`、空 `apis`）仅 admin 可签发；`*` 不覆盖 `/open*`。Key 的哈希存储/明文回显策略未在本次重构范围内。
- `sql_readonly` 仍非 SQL AST 级沙箱；必须靠只读数据库账号兜底。`test_run`/`try_run` 现在仅 admin 可用，admin 仍可能执行慢查询（无超时/配额改造）。
- TLS：`doris_tls_verify=false` 仍为显式逃生开关；`doris_ca_pem` 与 BE 白名单配置错误会导致导入失败（fail-closed，偏安全）；未实现证书吊销（CRL/OCSP）。
- 内部令牌：无自动轮换/多令牌并存滚动；轮换需要所有服务同步更新并重启；无逐服务独立凭据/最小权限（所有服务共享同一令牌）。令牌比较常量时间但 HTTP 层仍应在内网 TLS/私网边界使用（本次未强制内部接口 HTTPS）。
- Spool：签名使用 SHA-256 覆盖身份但不加密落盘数据；旧 spool 丢弃会重灌，可能造成时间窗口/重复写入（目标端幂等/唯一键由既有任务语义决定，未新增去重）；`.sig` 创建/原子替换依赖本地文件系统语义，网络文件系统未验证。
- DATA-02 只覆盖 SQLite 事务内的本地原子性；执行器实际写目标库是外部副作用，不在事务内（既有架构）；并发更新同一任务依赖 SQLite 写锁，超高并发未压测；旧脏任务更新会被拒，需人工清理。
- 前端只做了 `vite build`，未做权限相关的 UI 隐藏/交互 E2E；原有页面在 editor/viewer 新权限下可能出现 403 提示，需实际点检。
- 注释/文档规模大，关键结论以代码与测试为准；`docs/security-rbac.md` 附录是生成式清单，若后续新增路由，`api::policy` 对账测试会失败提醒更新策略表。

**第二轮复审后新增/变化的残余风险（必读）**：
- **Data API 只读边界 = 专属只读凭据 + 执行前 `SHOW GRANTS` 白名单校验，仍不是 SQL AST 沙箱**：Data API 只使用 `data_ro_username`/`data_ro_password`（加密存储、只写不回显），主账号（`load_cfg`）不被 Data API 使用；`data_readonly` 未启用或缺只读凭据 → 400 且不建连。每次执行前用只读账号执行 `SHOW GRANTS`，仅放行 `SELECT`/`SELECT_PRIV`（Doris）、`SHOW VIEW`、`SHOW DATABASES`、`USAGE`/`USAGE_PRIV`；出现任何写/管理权限、`WITH GRANT OPTION`、角色/未知授权或解析失败一律拒绝。**未连真实 MySQL/Doris 验证 `SHOW GRANTS` 的实际输出格式、权限命名与账号隔离**；若真实数据库授权文本含未列入白名单的只读权限会被 fail-closed 拒绝（按实际输出补白名单）。同步/任务仍用主账号、不受 `data_readonly` 限制；`conn_id=0` 优先取已启用且只读凭据完整的最小 id Doris 连接，否则回落首条 Doris 并给出未启用/缺凭据错误；多 Doris 连接时请确认首条或显式传 `conn_id`。
- **指标仍只绑定 id 最小的 Doris 连接**：`doris_conn_id` 取 `SELECT id FROM conn WHERE kind='doris' ORDER BY id LIMIT 1`；多 Doris 连接时其他连接上的指标不会自动映射到对应连接。表级/列级权限现在按该 `conn_id` 生效；admin 跳过 mask。
- **API Key 审计不是防篡改日志**：`api_key_audit` 由应用层在同一 SQLite 事务写入；DB 管理员/拿到数据库文件者可删改；只记元数据（不记明文/prefix/hash；含 `old_meta`/`new_meta` 的 name/apis/enabled/per_minute/qps/quota_per_day/expires_at 快照），无独立导出/告警/保留期清理。`GET /api/keys/audit` 仅 admin；`key_id` 非整数 400。
- **初始管理员口令**：`DATA2X_ADMIN_PASSWORD` 仅在首次空库创建管理员时生效；已初始化库改该变量不会重置已有 admin；弱值只在首次启动阻断；未设 env 时随机口令仍会在首启日志打印一次，需首次登录后立即改密。
- **Cookie Secure**：裸二进制默认仍为 off；生产默认 on 依赖仓库提供的 compose/quadlet，若自行编写启动脚本务必显式设置；启动 WARN 不能阻止错误部署；本地开发必须用 dev compose，不能在生产叠加 `data2x.dev` 文件。
- **任务分组收紧**：`assign_children` 的全量校验会让历史上含非法/不存在/重复子 ID 的分组更新失败（400），需先清理脏分组；`create_group`/`set_children` 不再静默丢弃 `<=0` ID。
- 第二轮未做真实生产只读账号越权测试（含真实 `SHOW GRANTS` 输出/权限语义）、多 Doris 连接场景与浏览器 E2E；所有验证仍是本机 SQLite + 单元/集成测试。
- **Data API 缓存（第三轮 P1 修复后的边界，必读）**：缓存 key 已覆盖接口定义（`id`/`name`/`updated_at`/SQL/参数 schema/`method`/`max_rows`/`timeout_secs`/`cache_secs`）、连接配置（显式 `conn_id`、解析出的只读连接 id、整行 `conn` 摘要含 `data_readonly` 与只读凭据密文）、`SHOW GRANTS` 规范化摘要和结构化完整参数；**每次请求（含缓存命中）都重新解析只读连接并执行 `SHOW GRANTS`**，关闭只读/清空凭据/不可达/校验失败一律 fail-closed。仍保留：① TTL 内**源表数据本身**变化按 `cache_secs` 刷新，不属于授权失效，需要即时数据请设 `cache_secs=0` 或缩短 TTL；② 缓存是进程内内存，不跨实例共享，每个实例各自校验；③ 淘汰仍是 4096 上限 + 过期惰性清理，旧条目只是不再被读取；④ `SHOW GRANTS` 仍是文本白名单解析，未连真实 MySQL/Doris 验证实际输出与权限语义（真实 `REVOKE`/角色/列级授权文本需预发核对）；⑤ 命中缓存会多一次源库 `SHOW GRANTS` 往返（计入同一 `timeout_secs`），源库故障时原本可命中缓存的请求也会失败（预期 fail-closed，需监控/告警）；⑥ 权限撤销以数据库 `SHOW GRANTS` 可见变化为准，若数据库权限通过应用不可见途径（如代理改写账号、会话级临时授权）变化则无法感知，仍以最小权限只读账号与数据库侧控制为准。

**上线/回滚建议**：先在预发备份 → 配置 `DATA2X_INTERNAL_TOKEN`（全服务一致）、`DATA2X_COOKIE_SECURE=on`（HTTPS 入口）、`DATA2X_AUTH=on`；迁移旧连接为 HTTPS（或明确接受 http 风险）；清理/轮换旧 API Key 与过期 spool；用只读 DB 账号运行数据 API；重点验证登录（含 5 次错误锁定与管理员随机口令）、editor/viewer 越权 403、`/open/openapi.json` 无 Key 401、Doris HTTPS 导入、任务更新/断点重灌。回滚代码可保留新列（旧程序兼容），但会退回旧安全行为（明文 Doris、无策略限制等），仅应作为紧急止损并同步评估风险。

---

## 8. 完成定义核对

| 完成定义 | 状态 | 证据 |
|---|---|---|
| SEC-01 无固定默认令牌，缺失/弱配置 fail-closed | 完成 | `internal_auth` 10、`api::internal` 3、`sec01_startup` 4；compose/quadlet/dev.ps1/README |
| SEC-02 全路由经核实授权；普通用户无管理能力；不能创建/扩大 MCP 写 Key | 完成 | `policy` 5（178 条对账，Admin 141）、`api::auth` 10、`authz` 4、`metrics` 8、`dataapi` 22、`mcp` 7；`docs/security-rbac.md` |
| SEC-03 SQL 测试/预览不能绕过表级授权，fail-closed | 完成 | `dataapi` 22（含首轮 14 条安全用例；第二轮 Data API 专属只读凭据 + `SHOW GRANTS` 白名单；第三轮缓存身份/失效 4 条）；`test_run`/`try_run` 前置 require_admin；`sql_readonly` 仅辅助边界 |
| DATA-01 源/目标连接身份变化使旧 Spool 失效 | 完成 | `spool` 10、`native` 14；`docs/spool-recovery.md`/`native-engine.md` |
| DATA-02 任务主记录与表清单事务原子 | 完成 | `jobs` 12（含故障注入回滚） |
| SEC-04 Doris HTTPS 证书校验 + 重定向不泄露凭据 | 完成 | `doris` 17；fixtures；前端字段；迁移列 |
| SEC-05 OpenAPI 公开策略明确且有测试 | 完成 | `dataapi` 22 含 `open_catalog_and_openapi_require_catalog_scope`；`docs/mcp.md`/`deploy-140.59.md` |
| SEC-06 登录限流、密码策略、Cookie 加固完成/边界写明 | 完成 | `api::auth` 10、`auth` 35、`boot` 1；`docs/security-auth-hardening.md`；边界见第 7 节 |
| 第二轮①：指标查询/列表/SQL 按连接级授权与列脱敏 | 完成 | `metrics` 8；`docs/security-rbac.md`、README 指标章节 |
| 第二轮②：Data API 专属只读凭据 + 执行前 `SHOW GRANTS` 校验（只有只读权限才执行） | 完成 | `dataapi` 22 含只读凭据拒绝/放行 + SHOW GRANTS parser 正反例 + 第三轮缓存；`conn.data_ro_*` 与前端；`deploy-140.59.md`；未真库验证见第 7 节 |
| 第二轮③：初始管理员弱口令拒绝启动且不落库（含 trim、并发幂等） | 完成 | `auth` 35；`boot` 启动链；README/安全文档 |
| 第二轮④：API Key 创建/更新/启停/删除生命周期审计（含完整元数据快照） | 完成 | `api_key_audit` 表（含 `old_meta`/`new_meta`）+ `GET /api/keys/audit`（Admin）+ `dataapi` 22 中审计用例；policy 178 条 |
| 第二轮⑤：生产 Cookie Secure 默认 on + 仅 `all`/`control` 启动告警 + 本地 dev 覆盖 | 完成 | compose/quadlet；`boot` 1；README/部署文档 |
| 第二轮⑥：任务分组 `assign_children` 全量 ID 校验 | 完成 | `jobs` 12 含新增用例；README DATA-02 |
| 第三轮 P1：Data API 缓存身份结构化、定义/连接/权限变化不串用、关闭只读不命中旧缓存 | 完成 | `dataapi` 22（新增 4 条缓存回归：分隔符碰撞、定义/grants 变化、连接变化、关闭只读后旧缓存拒绝）；README/报告 §10；未真库验证见第 7 节 |
| 相关测试通过；未执行项如实记录；无无关重构；报告与部署/migration 文档完成 | 完成（未执行真实环境验证已列第 7 节） | 第 1 节全量结果 + 第 7 节 |
| `cargo fmt --check`、`cargo check --workspace --locked`、`cargo test --workspace --locked`（265+4=269 passed）、`cargo clippy ... -D warnings`、`npm run build`、`git diff --check` | **全部通过**（实测 exit 0；见第 1 节第三轮最终表） | `round3_gate.log` 与提交前 diff 复跑 |

---

## 9. 第二轮复审整改（6 项，2026-12-15 晚）

第二轮由用户复审首轮交付后提出 6 项 P1/P2 问题；全部在本轮修复并补测；提交前内部复审判定第 2 项为 BLOCKER，随后完成专属只读凭据与 `SHOW GRANTS` 校验收口。最终全量结果见第 1 节「第二轮复审 + 内部复审 BLOCKER 收口后最终实测」：lib **261** + `sec01_startup` **4** = **265 passed / 0 failed**，`cargo check`/`clippy -D warnings`/`fmt --check`/`npm run build` 全部 exit 0。

> 计数说明：§9 各条内的测试数为**第二轮当时快照**（`dataapi` 18、lib 261）；第三轮新增 4 条缓存测试后当前为 `dataapi` 22、lib 265（见 §1 与 §10）。

### 1) P1 指标查询的脱敏/表级授权未按真实连接生效

- **根因**：`api/metrics.rs` 的 `ensure_table_read` 与 `masks_for` 调用传的是全局 `conn_id=0`，即只认 `conn_id=0` 的 perm/column_mask；实际 Doris 指标运行在 `id` 不小于 1 的 `conn` 上，导致普通用户要么被错拒、要么绕过针对真实连接的表级/列级策略（列脱敏形同虚设）。
- **修复**：新增 `doris_conn_id(&st)` 解析（`SELECT id FROM conn WHERE kind='doris' ORDER BY id LIMIT 1`）；`list`、`query_metric`、`generate_sql`/`preview` 全部用同一 `conn_id` 做 `ensure_table_read` 与 `masks_for_metric`；mask 解析失败返回 500 且不执行查询，admin 不查 mask。
- **测试**：`api::metrics::tests::*` 8 条通过：连接级表权限（有/无）、列掩码按真实 conn 生效、全局 `conn_id=0` 种子兼容、跨连接隔离（其他连接授权不影响该连接）、写操作 admin-only 等。
- **残余边界**：指标模块仍只绑定 id 最小的 Doris 连接（见第 7 节）；多 Doris 连接若要按指标选择连接，需要后续 schema 变更（本轮未做）。

### 2) P1 Data API 使用可写账号，只读仅靠 SQL 前缀

- **根因**：Data API 复用可写同步连接，`sql_readonly` 只是「首关键字 + 无分号」前缀校验，可被注释/多语句/存储过程等绕过。首版整改只加了 `data_readonly` 布尔标记，`conn_for` 仍 `load_cfg` 取同一组主账号——属于「自证式标记」：管理员在可写连接上勾选只读后，Data API 仍拿可写账号执行；若把主账号换成只读账号，同步任务又会坏。内部复审据此判为 **BLOCKER**，已二次收口。
- **最终修复（专属只读凭据 + 数据库权限校验）**：
  - `conn` 表新增 `data_ro_username TEXT`、`data_ro_password TEXT`（加密存储）；`data_readonly` 作为启用开关（旧连接默认 0 → fail-closed）。连接 API/UI 支持「启用 Data API 只读访问」+ 独立只读用户名/口令；口令只写不回显，响应仅回 `has_data_ro_password`；编辑时留空=不修改，清空用户名或显式传空口令可清除。同步任务/`load_cfg` 仍使用主账号，不受影响。
  - `api/dataapi.rs::conn_for` 只返回**只读凭据**配置：`cfg.username = data_ro_username`、`cfg.password = decrypt(data_ro_password)`。未启用、或启用但缺只读用户名/口令 → **400**，不建连、不执行。`conn_id>0` 校验指定连接；`conn_id=0` 优先取「已启用且只读凭据完整」的最小 id Doris 连接，否则回落第一条 Doris 以保留明确错误文案（未启用/缺凭据仍拒）。
  - **每次执行前用只读账号自身执行 `SHOW GRANTS` 校验实际权限**（`verify_readonly_account` → `parse_readonly_grants`）：只允许 `SELECT` / `SELECT_PRIV`（Doris）、`SHOW VIEW`、`SHOW DATABASES`、`USAGE` / `USAGE_PRIV`；`GRANT` 头必须以 `GRANT` 开始、以深度 0 逗号切分权限（正确支持列级 `SELECT (a, b)`）；任何写/管理权限、`WITH GRANT OPTION`、角色/未知授权、空结果、文本异常或查询失败一律拒绝（fail-closed），不会执行用户 SQL。`SHOW GRANTS` 在 `run_sql` 的同一超时预算内执行，超时 504。
  - `sql_readonly`（`select`/`with` 开头、无分号）、`max_rows`、`timeout_secs` 继续保留。前端 `Connections.vue` 增加只读账号/口令字段、说明与「缺只读凭据」标记；`DataApi.vue` 提示跳转连接管理；`api.ts` 类型同步。
- **测试**：`api::dataapi::tests::*` **18 passed**：`dataapi_requires_connection_marked_readonly` 覆盖未启用/缺凭据 400、配置只读凭据后 `conn_for` 返回 `ro_reader/ro-secret` 而非主账号 `u/p`、`load_cfg` 仍为主账号；`connection_data_readonly_roundtrips_through_api` 覆盖只读字段创建/不回显口令/旧客户端不传保持/口令留空保持/显式空清空；`readonly_grants_parser_accepts_only_read_privileges` 覆盖 MySQL 列级 SELECT、Doris `SELECT_PRIV`/`USAGE_PRIV` 放行，以及 ALL/INSERT/LOAD_PRIV/WITH GRANT OPTION/角色授权/空集等拒绝。原有 14 条安全/业务测试全过。
- **残余边界**：只读边界是「独立只读凭据 + 每次执行前 SHOW GRANTS 校验」，不是 SQL AST 沙箱；`SHOW GRANTS` 的输出解析只在单元测试用文本 fixture 验证，**未连真实 MySQL/Doris 验证其实际输出格式与权限语义**（第 7 节）；数据库账号的权限由 DB 管理员授予，若只读账号被授予了未列入白名单的自定义权限会拒绝（fail-closed，可能需要按实际授权补充白名单）。

### 3) P2 初始管理员口令可绕过新口令策略

- **根因**：`DATA2X_ADMIN_PASSWORD` 只在 `ensure_admin` 中直接哈希落库，没有走 `validate_new_password`；运维可以设置弱口令作为初始管理员。
- **修复**：新增 `auth::validate_initial_admin_password`，`ensure_admin`（测试用 `ensure_admin_with_password`）在写库前校验显式 env 口令（账号名 `admin`；先 trim 再校验/哈希）；不合规返回 anyhow 错误使启动失败，且**不写入 app_user**；未设 env 的随机 20 位 hex 生成与 auth off 的本地兜底保持原语义。`ensure_admin` 返回 `anyhow::Result` 由 `boot::init` 传播。内部复审后补充：`INSERT ... ON CONFLICT(username) DO NOTHING` 并发幂等，未入库的随机口令不打印。
- **测试**：`auth::tests::*` **35 passed**（原 12 + 初始口令与并发：合规/trim 可用、弱值拒绝且无管理员行、未设时随机、并发首启仅一个 admin）。
- **行为变化**：已初始化库改该 env 不重置已有 admin；弱值只在首次建号时阻断启动。

### 4) P2 API Key 生命周期无审计

- **根因**：`/api/keys` 的创建、修改、启停、删除没有任何操作记录，密钥泄露/越权签发无法追溯。
- **修复**：`db.rs` 新增 `api_key_audit` 表与 3 个索引；`api/dataapi.rs` 在创建/更新（含启停、改 scope/配额/限速/有效期/名称）/删除的**同一 SQLite 事务**内写审计（操作失败/回滚则审计也不落）；记录 actor_id/actor/operation/key_id/key_name/old_scope/new_scope/old_enabled/new_enabled，并新增 `old_meta`/`new_meta` JSON 快照（name/apis/enabled/per_minute/qps/quota_per_day/expires_at）；只存元数据不存完整 Key/prefix/hash；新增 `GET /api/keys/audit?key_id=&limit=`（默认 100，限制 1..500），仅 admin，`key_id` 非整数严格 400（不再静默当作无过滤）；路由加入 `policy.rs`（Admin，178 条）。前端 DataApi.vue 增加审计入口/列表。
- **测试**：`api::dataapi::tests::*` 18 条含 `api_key_lifecycle_is_audited_without_secrets`：未登录 401、普通用户 403、admin 200；创建/改（含配额/限速/有效期）/启停/删均有记录；断言 `old_meta`/`new_meta` 各字段与 `key_id=abc` → 400；响应与 DB 均不含明文 Key/哈希；policy 对账覆盖新路由。
- **残余边界**：审计不是防篡改日志，无独立告警/导出/保留期（第 7 节）。

### 5) P2 生产默认未开启 Secure Cookie

- **根因**：`DATA2X_COOKIE_SECURE` 默认关；生产 compose/quadlet 未显式设 on，部署者容易忘记导致 Cookie 经 HTTP 发送。
- **修复**：生产 `docker-compose.yml`、`docker-compose.split.yml` 默认 `${DATA2X_COOKIE_SECURE:-on}`，quadlet control 显式 `Environment=DATA2X_COOKIE_SECURE=on`；`boot.rs` 新增 `insecure_cookie_warning(role, auth_on, dev_mode, cookie_secure)`，仅对会签发 Cookie 的 `all`/`control` 角色在非 dev、auth on、未开 Secure 时启动 WARN（dataapi/executor/modeling/notify 不误报）；新增仅本机开发用 `docker-compose.dev.yml`/`docker-compose.split.dev.yml`（`DATA2X_DEV_MODE=1` + `DATA2X_COOKIE_SECURE=off`，localhost 限定，禁止生产叠加）；README/部署文档同步。
- **测试**：`boot` 单测 1 条覆盖 auth on/off、dev、cookie secure 组合与 `all`/`control` vs 其它角色；`api::auth` 10 条既有 Cookie 属性测试继续通过；全量 check/test/clippy 通过。
- **残余边界**：裸二进制默认仍 off；自行写启动脚本必须显式设置（第 7 节）。

### 6) P2 任务分组子任务 ID 校验不严谨

- **根因**：`assign_children` 对传入子任务 ID 校验不完整，非法/不存在/重复/自引用/嵌套可能被静默过滤或写入错误关联；`create_group`/`set_children` 还会吞掉 `<=0` 的 ID。
- **修复**：`api/jobs.rs::assign_children` 统一全量校验：父任务存在且不能是别的任务的子任务（只允许一层分组）、不得自引用、每个子任务存在、不得重复、子任务自己不能已有子任务、非法 ID 返回 400；`create_group` 与 `set_children` 在事务内调用并整体回滚，不再静默过滤。
- **测试**：`api::jobs::tests::*` **12 passed**（新增自引用/不存在/重复/非法 ID/子任务嵌套/create_group 非法子任务等）。
- **残余边界**：历史脏分组需清理后更新（第 7 节）。

### 7) 内部复审 BLOCKER 收口：Data API 专属只读凭据 + SHOW GRANTS + 审计载荷（2026-12-15 20:xx）

第二轮整改提交前由内部复审（`round2-reviewer`）复核，结论：其余 5 项成立，第 2 项 Data API 只读边界「只实现自证式标记」为唯一 BLOCKER；另有 2 条 SHOULD-FIX（审计载荷缺配额/限速/有效期；`ensure_admin` 并发首启竞态）与 3 条 NIT（`key_id` 解析、Cookie 告警误报、env 口令未 trim）。全部 BLOCKER/SHOULD-FIX 与 NIT 已修复：

- Data API：见上面第 2 项最终修复（`data_ro_username`/`data_ro_password`、`conn_for` 仅用只读凭据、每次执行前 `SHOW GRANTS` 白名单校验）；迁移 `db.rs` 的 `conn` 新增两列 + `api_key_audit` 新增 `old_meta`/`new_meta`。
- Key 审计：补齐完整可变元数据快照（第 4 项）；`key_id` 非整数 → 400。
- 管理员首启：env trim、强校验、`ON CONFLICT DO NOTHING` 幂等 + 并发测试（第 3 项）。
- Cookie 告警：仅 `all`/`control` 角色告警（第 5 项）；boot 测试覆盖。
- 前端：`Connections.vue` 增加只读账号/口令输入与「缺只读凭据」标记；`api.ts` 类型同步；`npm run build` 通过。
- 最终全量结果：lib **261 passed** + `sec01_startup` **4 passed** = **265 passed / 0 failed**；check/clippy/fmt/web build 全部 exit 0（第 1 节）。

---

## 10. 第三轮复审整改：Data API 缓存身份与失效（P1，2026-12-15 晚）

第三轮用户复审确认：第二轮 6 项及内部复审 BLOCKER 收口在代码层面通过；新增 **1 项 P1：Data API 缓存数据串用与旧权限残留**，要求「继续修改再推送到 GitHub」，并建议本轮不扩大范围，集中修缓存身份/失效/权限撤销一致性。本轮据此只改 Data API 缓存与只读校验顺序（`crates/data2x-server/src/api/dataapi.rs`），未改 DB schema、环境变量、前端、路由或角色矩阵；仍为 178 条策略（Admin 141）。

### 10.1 根因（两处叠加）

1. **缓存身份可碰撞**：旧 `cache_key(d, p)` 用 `format!("{}|", d.id)` 再逐参数 `k=v`、多值 `join(",")`、参数间 `;` 拼接，无长度/类型/转义边界。参数值里合法的 `= ; ,` 可让不同参数组得到同一 key（如 `{a:"1;b=2", b:"3"}` 与 `{a:"1", b:"2;b=3"}` 都得到 `id|a=1;b=2;b=3;`）；空值、单值/多值边界也可构造歧义。缓存 `cache_secs` 上限 3600。
2. **key 不含定义/连接/权限，且命中缓存前不校验只读状态**：旧 `invoke` 在 `collect_params` 后直接查缓存，命中即返回，`run_api → run_sql → conn_for → verify_readonly_account → SHOW GRANTS` 只在 miss 时走。于是改 SQL、参数 schema、行数/超时、换连接/改连接配置、关闭 `data_readonly`、清空或轮换只读凭据、数据库侧 `GRANT`/`REVOKE` 之后，旧缓存仍可返回旧数据或越过只读边界。

### 10.2 修复（`api/dataapi.rs`）

- **结构化缓存身份（`v2:` + SHA-256）**：`cache_key(d, p, conn_id, conn_fingerprint, grants_fingerprint)` 对结构化 JSON 取摘要，包含：缓存版本 `v`；接口 `id`/`name`/`updated_at`/`sql`/`params` schema/`method`/`max_rows`/`timeout_secs`/`cache_secs`；接口配置的 `conn_id`；实际解析出的只读连接 `resolved_conn_id` 与整行 `conn` 配置摘要（`conn_identity_digest` 覆盖 id/name/kind/host/port/database/username/password/options/remark/doris_scheme/doris_tls_verify/doris_be_hosts/doris_ca_pem/`data_readonly`/`data_ro_username`/`data_ro_password`/created_at/updated_at）；当前 `SHOW GRANTS` 行摘要 `grants_fingerprint`；`BTreeMap<String, Vec<String>>` 形式的完整结构化参数。参数顺序无关、类型与边界无歧义，分隔符字符不再有特殊含义。
- **连接解析与权限摘要**：`conn_for` 改为 `resolve_conn_for` → `ResolvedConn{ id, cfg, fingerprint }`（显式 `conn_id` 校验、默认连接选取、`data_readonly` 与只读凭据完整性拒绝、只用只读凭据等既有逻辑不变）；`verify_readonly_account` 成功时返回规范化的 `SHOW GRANTS` 行 JSON 的 SHA-256；新增 `verified_conn_for(st, d) -> VerifiedConn{ conn, grants_fingerprint }`。
- **命中缓存前强制校验**：`invoke` 在 `collect_params` 之后先 `verified_conn_for`（错误按与 `run_api` 相同的口径写审计并返回），再算 cache key；`cache_secs>0` 命中才返回旧值。因此 **每次 `/open`（包括缓存命中）**都重新解析当前只读连接并做 `SHOW GRANTS` 白名单校验：关闭 `data_readonly`/清空凭据 → **400**；`SHOW GRANTS` 失败、解析异常或源库不可达/超时 → 按原错误 fail-closed，**不回退旧缓存**。外部 `GRANT`/`REVOKE` 一旦改变 `SHOW GRANTS` 输出 → `grants_fingerprint` 变 → 旧 key 失配，重新计算并重新校验；权限变差（如被加写权限或角色）会被白名单直接拒绝。
- **执行链拆分避免双次校验**：`run_api`/`run_sql` 先 `verified_conn_for` 再调 `run_api_with_conn`/`run_sql_with_conn`；`invoke` 命中路径只校验一次、miss 路径复用同一 `VerifiedConn` 与 key 写回缓存。`try_run`/`test_run` 仍走 `run_api`/`run_sql` 的完整校验。
- **未改行为**：缓存仍是进程内内存、每实例独立；4096 条上限、过期惰性清理、`cache_secs` 上限 3600 与 TTL 语义不变；TTL 内**源表数据本身**变化仍按 TTL 刷新（不是授权失效）；`sql_readonly`/`max_rows`/`timeout_secs` 限制照旧，白名单解析照旧。无迁移、无新 env、无前端改动。

### 10.3 第三轮回归测试（`api::dataapi::tests`，新增 4 条 → 共 22 条）

| 测试 | 覆盖 |
|---|---|
| `cache_key_is_structured_and_delimiters_cannot_collide` | `{a:"1;b=2",b:"3"}` vs `{a:"1",b:"2;b=3"}` 不同 key；`"x,y"` vs `["x","y"]` 不同；空值 vs 未传不同；参数插入顺序不同但内容相同 → key 相同；格式为 `v2:` + 64 位 hex |
| `cache_identity_changes_when_api_definition_or_grants_change` | 写旧哨兵到旧 key 后，依次改 SQL、`updated_at`、参数 schema、`max_rows`、`SHOW GRANTS` 摘要：新 key 与旧 key 不同且 `cache_get(new_key)==None`（不会返回旧哨兵） |
| `cache_identity_changes_when_connection_changes` | 连接 id 变化、连接整行配置指纹变化、显式 `conn_id` 变化：新 key 与旧 key 不同且不命中旧哨兵 |
| `disabling_readonly_rejects_even_when_cached_entry_exists` | 启用只读并可解析时写入合法缓存（哨兵 `CACHED-LEAK`）；随后关闭 `data_readonly=0`，同一 API Key 请求 `/open/cache_probe` → **400**、响应不含 `CACHED-LEAK`、错误明确为未标记 Data API 只读连接、旧缓存条目仍在内存但未被读取 |

**定向实测**：`cargo test -p data2x-server --lib api::dataapi::tests` → **22 passed / 0 failed / 0 ignored**（243 filtered out）；`cargo clippy -p data2x-server --all-targets -- -D warnings` 0 告警。**全量实测**见第 1 节第三轮最终表（`round3_gate.log`）。

### 10.4 第三轮残余边界（与第 7 节一起阅读）

- **TTL 内源数据变化不是授权变化**：缓存身份失效的是定义/连接/权限维度；同一 key/TTL 内源表数据行变化仍返回缓存快照。需要即时数据请设 `cache_secs=0`（或缩短 TTL）；这是既有缓存语义，未改为主动失效。
- **`SHOW GRANTS` 仍是文本白名单解析**：未连真实 MySQL/Doris 验证实际输出格式、角色授权、列级/库级授权文本、`REVOKE` 后输出形态；真实库若出现白名单外的只读权限名会被 fail-closed 拒绝，需按真实输出补白名单并补测试。权限撤销以 `SHOW GRANTS` 可见变化为准；代理改写账号或会话级临时授权等应用不可见变化无法感知，仍须最小权限只读账号 + 数据库侧控制。
- **缓存仍是进程内、每实例独立**：多副本/滚动发布时新旧实例不共享缓存；每个实例每次请求都独立解析只读连接并执行 `SHOW GRANTS`，无共享失效广播。
- **性能与可用性**：命中缓存现在也会多一次源库 `SHOW GRANTS` 往返（走同一 `timeout_secs` 预算）；源库不可达/超时会使原本可命中缓存的请求失败（预期 fail-closed，需要监控与容量评估）；`SHOW GRANTS` 失败不会自动降级。
- **旧条目**：不做主动清理/删除，仅上限 4096 + 过期惰性淘汰；旧 key（非 `v2:`）条目不会再被任何新请求读取，重启后清空。回滚到旧版程序会恢复旧缓存语义与风险（见部署文档）。
- 未做真实生产只读账号/缓存串用复现测试、多 Doris 连接 E2E、浏览器 E2E；验证仍为本机 SQLite + 单元/集成测试（含一个 HTTP 层的关闭只读缓存拒绝用例）。

### 10.5 第三轮变更文件（相对第二轮提交 `c625747`）

`crates/data2x-server/src/api/dataapi.rs`、`README.md`、`docs/audit/DATA2X_REMEDIATION_REPORT.md`、`docs/audit/DATA2X_REMEDIATION_PLAN.md`、`docs/deploy-140.59.md`。另：测试/门禁日志在 `data/_testtmp/r3/`（被 `.gitignore` 忽略，不提交）。

---

## 11. 第四轮一次性集中整改（2026-12-15 晚 — 2026-12-16 凌晨）

### 11.1 范围与结论

- **任务书**：`DATA2X_一次性完整审计与集中整改任务书.md`（仓库外，上级目录）。**基线**：第三轮提交 `417f20f`（`main`，起始树干净）；本轮实际修改文件见 §11.7。
- **范围**：P1-01～P1-10、P2-01～P2-11、P3-01～P3-03 共 **24 项**。本轮仍未连接/未修改任何生产数据库或生产主机；所有动态验证都在本机 Windows + SQLite + 单元/集成测试/本地镜像上完成。
- **结果**：代码/脚本/文档层面 P1×10、P2×11、P3-01 完成；P3-02 的 CI workflow、离线自检、镜像 secret scan 已落地，**GitHub 分支保护规则与 Actions 实际运行结果见 §11.5/§11.6（未在 GitHub 上实际执行的部分不宣称通过）**；P3-03 的 E2E 脚本、离线自检与 dry-run 完成，**真实 HANA/MySQL/Doris 与拆分 Compose 实跑未执行**，留给用户/运维按 `docs/E2E.md` 在隔离环境演练。

### 11.2 P1 级（10 项）

| 项 | 根因 | 本轮修复 | 验证与残余边界 |
|---|---|---|---|
| P1-01 运行租约 | 每个进程启动时无条件把全部 `RUNNING` 改成 FAILED，非执行角色重启误伤长任务 | `run` 增 `owner/heartbeat_at/lease_until`（迁移 v2）；执行器只回收 **租约过期** 的 RUNNING；owner 心跳默认 30s（强制 ≤ 租约 1/2）、租约默认 120s（`DATA2X_RUN_LEASE_SECS` / `DATA2X_HEARTBEAT_SECS` / `DATA2X_INSTANCE_ID`）；心跳发现 run/资源租约不属于自己即返回 false，运行侧停止且不用旧结果覆盖已回收状态 | `engine::lease` 5 条（非执行角色不回收、过期回收、owner 心跳续租、被回收后心跳 false、旧 RUNNING 仅执行器回收）；`boot` 7、`engine::scheduler` 2。依赖数据库时钟/过期时间；多 executor 须配置唯一 `DATA2X_INSTANCE_ID` |
| P1-02 Cron 单实例 | 五个角色镜像都启动同一份 Debian cron | 镜像移除 Debian cron；`data2x-scheduler` 读 `/etc/data2x/crontab`，entrypoint 与 Rust 双重门禁：仅 `all|control` 且 `DATA2X_ENABLE_CRON=auto|on` 才启动（非 owner 即使 `on` 也拒绝）；每任务 `flock -n /data/.locks/<name>.lock`，调度器自身 `/data/.locks/scheduler.lock`；`DATA2X_CRON_GRACE_MIN` 默认 45 分钟防补跑风暴 | `engine::scheduler` 2 条；`docker/selftest_seed.sh` 124/124（含 cron-run/scheduler 跨分钟 tick）；`ci_selfcheck` 80/0/0。边界：只对共享同一 `/data` 卷的实例有效；NFS/多主机文件锁语义未验证 |
| P1-03 `.d2xkey` 原子落盘 | 先写后改权限的竞争窗口 + 无显式 0600 | 仅在不存在时创建；临时文件 `create_new`、`0600`（Windows 等价当前用户受限 ACL）、`sync_all` + 目录 fsync 后原子 rename；并发 loser 收到 `AlreadyExists` 后重读胜者 key；`.d2xkey` 权限/非空校验失败 fail-closed | `crypto` 6 条（多进程/多线程初始化、权限、加解密互通）；多子进程同时初始化同一空目录实测通过。Windows ACL 与 POSIX mode 的等价范围已在 `docs/security-auth-hardening.md` 说明 |
| P1-04 迁移原子性 | `ALTER TABLE` 错误被吞；多进程并发迁移无协调 | 新增 `schema_migration` 表与显式有序迁移；`BEGIN IMMEDIATE` + `busy_timeout` 获取写锁后再次读版本；迁移失败 raise 并阻止进入健康/服务；`ensure_wal_mode` 处理 SQLite 首次切 WAL 的 busy；旧库以基线版本迁移 | `db` 5 条（fresh、旧 schema 升级、五进程并发首启、DB busy、迁移失败阻断）。未在真实 HANA/MySQL 生产库跑（本轮迁移只涉及本地 SQLite） |
| P1-05 连接快照 | `resolve_conn_for()` 多次查询，验证行与实际连接行可能不同 | 单条 SQL 选出连接行并构造 `ResolvedConn` 快照；TTL/权限只看快照；`verified_conn_for_until` 每请求只解析并 `SHOW GRANTS` 一次；显式连接必须 `data_readonly=1` 且有专属只读凭据；HANA/非 Doris/缺凭据一律 400 | `api::dataapi` 33 条（含 2 条 P1-05 快照测试：验证后改 host/database/只读开关/凭据，本请求仍用旧快照，下一请求才用新值）。连接快照只在单请求生命周期内有效 |
| P1-06 Data API 限额 | 缓存只有条数上限、无字节上限；结果/LOB 无上限 | 结果：默认 256 列、单字段 1 MiB、总响应 8 MiB（`DATA2X_DATAAPI_MAX_*`，越界 413，列/字段超限有截断标记）；缓存：过期条目 LRU 淘汰，默认 512 条 / 单条 4 MiB / 总计 64 MiB（`DATA2X_DATAAPI_CACHE_*`），超限不写入并记 `oversize_skips` / `cache:"skipped_too_large"`；`GET /api/data-api/calls`（管理员）返回 `cache` 统计 | `api::dataapi` 33 条（含 4 条 P1-06：大字段/列截断、超响应 413、缓存条目/字节/总字节上限、超限条目不入缓存与统计）。并发写缓存上限用锁串行维护；统计是进程内累计、重启清零；超大单行仍在序列化前按其字段大小截断，不流式返回 |
| P1-07 资源锁 fail-open | 资源锁查询失败时当成「没锁」；锁仅进程内 HashMap，多 executor 无效 | 真实资源身份 `kind://host:port/database`（源）+ 目标 Doris 库；SQLite `resource_lease` 表在 `BEGIN IMMEDIATE` 里「清理过期 → 查占用 → 插入全部资源」；查询/事务错误 fail-closed（任务不启动）；心跳同时续 run 与资源租约；释放仅 owner 生效 | `engine::resource` 3 条 + `engine::lease` 5 条（keys 查询失败不启动、两 executor 并发只有一个成功、owner 崩溃过期后可恢复、owner 不匹配与否决）。跨主机共享 SQLite 文件不保证正确（应单控制面/单机卷） |
| P1-08 `AUTH=off` 与默认口令 | 关闭认证可绕过 RBAC；关闭时还创建 `admin/admin` | `DATA2X_AUTH=off` 仅允许**同时**满足：显式 `DATA2X_DEV_MODE=1`、`role=all` 且无下游 URL、监听 loopback；否则拒绝启动。auth off 不创建默认管理员；强口令策略（长度≥12、拒绝字典/重复/连续/含账号名等）用于新建/重置/显式 `DATA2X_ADMIN_PASSWORD`；已有启用 admin 若命中默认/弱口令：认证开启时强制用合规 `DATA2X_ADMIN_PASSWORD` 重置并清空其全部会话，否则拒绝启动（错误不含口令/哈希）；auth off 时 WARN 并保留，待开启时处理 | `auth` 26 条、`state` 8 条、`api::auth` 12 条；覆盖弱口令列表、并发首启幂等、存量弱 admin 重置/拒启、会话清理。未做真实生产库存量账号扫描；升级后首次启动需按文档注入强口令或先重置弱 admin |
| P1-09 dbt 专用凭据 | `profiles.yml` 以明文写主账号（Doris 同步账号）口令到共享卷 | 建模连接凭据只取 `DATA2X_DBT_USER`+`DATA2X_DBT_PASSWORD`（两者必须同时），或连接显式 `data_readonly=1` 的 `data_ro_username/data_ro_password`；拒绝使用主账号/主口令；profiles.yml 仅 `all|modeling` 角色初始化，文件 0600；启动日志说明角色受限；不改数据库 master 口令 | `modeling` 9 条、`meta` 相关用例；覆盖专用账号优先、缺一 env 报错不回退、`data_readonly=0` 拒绝、非 all/modeling 不创建/不读取。dbt/profiles 的真实 Doris 连接与建模 E2E 未跑；old profiles 中可能残留旧主账号口令，升级后需重新生成/轮换（见部署文档） |
| P1-10 镜像泄漏 | Dockerfile `COPY . .` 绕过 `.gitignore`，把本地 `tools/` 等敏感脚本/配置带入镜像与历史 layer | 多阶段 Dockerfile：`web-builder`（node:22 `npm ci && npm run build`）+ Rust builder + slim runtime；`.dockerignore` 排除 `tools/`、`.env*`、`data/`、`web/dist`、日志/测试产物；运行时仅 `tools-runtime/` 7 个白名单脚本（凭据全部 env 注入，无内置主机/口令）；`docker/scan-image-secrets.sh` 31 项扫描 | 04:06:32 起 clean-context 重建 **rc=0，1650s**；镜像 `sha256:941eba65…`、`User=10001:10001`、`Size≈920 MB`；secret scan **31 PASS / 0 FAIL**（含六类内容扫描/历史层/预置文件检查）；`selftest_seed.sh` **124/124**。**镜像快照与后续 clippy-only 清理差异见 §11.6**；CI clean clone 构建未在 GitHub 实际执行 |

### 11.3 P2 级（11 项）

| 项 | 修复 | 验证与残余边界 |
|---|---|---|
| P2-01 SHOW GRANTS 统一超时 | `Deadline` 覆盖「连接解析 → `SHOW GRANTS` → 用户 SQL」全链路；超时 504，权限不足 403，其余错误原样返回；任何失败 fail-closed，不回退旧缓存 | dataapi 定向用例（P2-01 过期 deadline、拒绝后无缓存读写）；未连真实库验证驱动层取消是否及时释放服务端查询 |
| P2-02 invoke 先鉴权 | 先 `verify_key`（失败仅 warn 不落 `api_call`），再校验 scope（无权限不读定义），最后 `load_by_name`/enabled/method；不存在/停用/无权限统一 403「接口不存在或无权访问」，内部审计记录真实原因；已授权但方法不匹配 405 | dataapi 用例（伪造/停用 key、无权限、不存在、方法不匹配、审计不含秘密）；内部日志仍区分真实原因，日志访问需管理员 |
| P2-03 可信代理 | 新增 `DATA2X_TRUSTED_PROXIES`（逗号分隔 IP/CIDR）；只有直连 peer 在信任列表时才采信 `X-Forwarded-For` / `X-Real-IP` 的最右/最左（按代码实现为可信跳数解析）；非法配置启动失败；不信任时使用 TCP 对端 IP | `api::auth` / `state` 用例（伪造 XFF 被忽略、可信代理生效、非法 CIDR 拒绝启动）；真实 Nginx/Caddy 双层代理拓扑未实跑 |
| P2-04 health 明细收敛 | `GET /api/health/deps` 公开体仅 `{db,deps:[{name,ok,status}],name,ok}`；内部 `url/detail/error` 仅管理员 Cookie/管理令牌/内部探活令牌可见；输出前对 URL 去 userinfo/query/fragment | `api::health` 4 条（匿名/普通用户仅汇总、admin/内部令牌可见详情、URL 脱敏、db 状态）；`/api/health` 与 8787 页面未变 |
| P2-05 MCP batch 限额 | JSON-RPC batch 限制条数（默认 32，`DATA2X_MCP_MAX_BATCH`）、请求体（默认 1 MiB，`DATA2X_MCP_MAX_BODY_BYTES`）、并发（默认 4，`DATA2X_MCP_BATCH_CONCURRENCY`）、总时限（默认 30s，`DATA2X_MCP_BATCH_TIMEOUT_MS`，超时 `-32603`）；**逐项**消耗 API Key 配额与 QPS；错误项返回 JSON-RPC error 而不放大配额 | `api::mcp` 19 条（batch 计数/超限/并发/超时/配额逐项消耗/未授权）；未做真实 MCP 客户端端到端压测 |
| P2-06 TLS 强制策略 | 新增 `meta/tls.rs`：默认 `verify-full`；`DATA2X_HANA_TLS_*` / `DATA2X_MYSQL_TLS_*`（MODE/CA_FILE/CA_PEM/HOSTNAME）及连接 options `tls_mode/tls_ca_pem/tls_ca_file/tls_hostname`；`verify-ca`/`require` 打 WARN，`disable` 仅 `DATA2X_TLS_ALLOW_DOWNGRADE=1` 且 WARN；HANA 不支持 verify-ca/异 hostname 直接报错；握手 fail-closed；boot 初始化日志后 `warn_downgraded_from_env()` | `meta::tls` 12、`meta::hana` 7、`meta::mysql` 9（含本地 rustls 握手，不含真实 HANA/MySQL 握手）；测试用自签 CA/服务器证书为本机测试 fixture，非生产凭据 |
| P2-07 Session 摘要存储 | 登录签发仍用随机原始 token（HttpOnly Cookie），SQLite `app_session.token` 仅存 `sha256:<hex>`；查询/续期/登出对入参摘要后比对；启动时清除无 `sha256:` 前缀的旧明文行（升级后所有旧会话失效，需重新登录） | `auth` 26 条（库里无明文、摘要匹配、摘要本身不能当 Cookie、旧明文清理、会话迁移）；Cookie 仍是 bearer credential，HTTPS 部署仍必须 `DATA2X_COOKIE_SECURE=on` |
| P2-08 备份完整性 | 每次备份生成 `<stem>.manifest.json` + `.sha256` sidecar：记录 db、key、dbt profiles/project 字节数与 SHA-256；`db_integrity` 与 `recovery_integrity` 分离；缺 `.d2xkey` 时 HTTP 200 但 `ok:false/recoverable:false/integrity:"fail:key_missing"`；`GET /api/system/backups?verify=1` 重算文件哈希/解密凭据；恢复演练 `restore_drill`（库函数） | `engine::backup` 14 条（含 1 条 ignored 的手工恢复演练 `restore_drill_cli`，已单独执行 exit 0、DB/key/2×dbt SHA-256 全匹配）+ `api::system` 9 条。旧备份无 manifest 标 `unknown`；manifest 默认不是强制要求（`DATA2X_SEED_REQUIRE_MANIFEST` 默认 0）；未在真实生产备份上演练 |
| P2-09 流式下载与上限 | 下载改 64 KiB 分块流式；`DATA2X_BACKUP_DOWNLOAD_MAX_BYTES` 默认 1 GiB（超 413）、`_CONCURRENCY` 默认 2（超 429）、`_TIMEOUT_SECS` 默认 1800；响应头 `application/octet-stream`/`attachment`/`Content-Length`/`nosniff`/`no-store`；`backup_download_audit` 记录 started/ok/aborted/timeout/stream_failed/rejected_busy/rejected_too_large/not_found/error；顺手补齐 `GET /api/system/backups` 的 `ensure_admin` | `api::system` 9 条（并发、超限、超时、审计、权限）。并发与计数为进程内；超时是读取器 poll 总时限；无独立下载 CLI；多实例需各自限额 |
| P2-10 非 root 与卷分离 | 镜像与编排 `USER 10001:10001`；拆分部署 modeling 仅挂 `data2x-dbt:/data/dbt`、control 仅挂 `data2x-backups:/data/backups`；entrypoint 仅 all/modeling 建 dbt 目录、仅 all/control 建备份目录；quadlet 同步 | 镜像 `id` 实测 `uid=10001 gid=10001`；secret scan 验证 `/data` 属主 10001:10001；selftest 124/124。**残余**：`/data`（DB、`.d2xkey`、日志、锁）仍由 5 角色共享，属同一信任域，不等于主机级隔离；旧卷升级需 `chown 10001:10001`（见 `docs/deploy-hardening.md`） |
| P2-11 Seed 原子导入 | seed 仅目标 DB 不存在时导入；缺 key 且含 `enc:` 凭据时拒绝且不生成 key；临时目录 `.seed.tmp.$$` → 校验 → 先 key 后 DB 原子发布，失败 trap 回滚；`.seed.lock` 目录锁 + 死 PID/锁龄 120s 清陈旧锁；manifest sha256 校验；目标已存在永不覆盖；已有库缺 key 且含密文拒绝启动 | selftest 124/124（含缺 key、损坏 key、篡改 DB、陈旧锁、并发/幂等/目标已存在）；`DATA2X_SEED_*` 变量见 README。manifest 默认可选（空则警告跳过）；要求强制校验请设 `DATA2X_SEED_REQUIRE_MANIFEST=1`；未用真实 HANA/MySQL 备份做 seed |

### 11.4 P3 级（3 项）

- **P3-01 CORS 收敛**：默认不发送任何跨域 CORS 头（同源策略）；`DATA2X_CORS_ORIGINS` 为逗号分隔完整来源（scheme://host[:port]，拒绝 `*`、路径、userinfo），精确匹配才回显；`DATA2X_CORS_ALLOW_ANY=1` 仅显式 `DATA2X_DEV_MODE=1` 时允许（启动 WARN），生产配置直接拒绝启动。`boot` 7 条覆盖。残余：CORS 不是 CSRF/鉴权替代，Cookie 仍依赖 SameSite 与 POST JSON/CSRF 防护设计；未做浏览器 E2E。
- **P3-02 CI 与分支保护**：新增 `.github/workflows/ci.yml`（push/PR 到 main + workflow_dispatch），6 个 job：`Rust (fmt / check / clippy / test)`、`Web (npm ci + build)`、`Docker clean build`、`Secret scan (gitleaks)`、`Compose config validation`、`E2E harness offline selftest`；`scripts/e2e/ci_selfcheck.py` 实跑 **80 PASS / 0 FAIL / 0 WARN**。**未在 GitHub Actions 实际运行、main 分支保护未启用**（详见 §11.6）；合并前必需检查与分支保护需仓库管理员按 `docs/ci.md` 配置（本报告不把本地自检当作 GitHub CI 通过）。
- **P3-03 E2E 框架**：`scripts/e2e/run_e2e.py`（guard / 隔离环境断言 / db_checks / 报告）、`docs/E2E.md`；`--selftest` 实测 **guard 10/10 + db_checks 10/10**，`--dry-run` exit 0；CI 中跑离线自检；env guard 拒绝非隔离目标与非 loopback 数据库、日志脱敏。**真实 HANA、MySQL、Doris 4.0.8 与拆分 Compose 未执行**（生产/预发演练由用户或运维执行；命令、变量与判据在 `docs/E2E.md`），因此 P3-03 只完成「脚本与文档就绪 + 离线自检」，不是「真实环境通过」。

### 11.5 第四轮最终实测

工作目录 `data2x/`；`TMP`/`TEMP`/`TMPDIR` 指向 `data/_testtmp`，`CARGO_NET_OFFLINE=true`，Rust `1.100.0`、Node `v26.12.1`；测试/门禁日志在 `data/_testtmp/`（被 `.gitignore` 忽略、不提交）。

| 检查 | 结果 | 证据 |
|---|---|---|
| `cargo fmt --all -- --check` | **exit 0** | `lead-round4-gate2.log` |
| `cargo clippy --workspace --all-targets --all-features --offline -- -D warnings` | **exit 0**（无告警；修复本轮新增 15 条 lint 后复跑） | `lead-round4-gate2.log` |
| `cargo test --workspace --offline` | **exit 0**；lib **381 passed / 0 failed / 1 ignored** + `tests/sec01_startup.rs` **4 passed** = **385 passed / 0 failed / 1 ignored**；日志墙钟约 **513s**（04:50:09–04:58:42；`finished in 359.34s` 为 lib 测试本身） | `lead-round4-fulltest3.log` |
| `npm run build`（`web/`） | **exit 0**（vite built in 19.90s） | `lead-round4-gate.log`（Rust 改动不触及 web，clippy 清理后复跑记录见 gate2） |
| `git diff --check` | **exit 0**（提交前复跑） | 见交付消息 |
| clean-context Docker build | **rc=0，1650s**（04:06:32 → 04:34:02）；镜像 `sha256:941eba65…`，`User=10001:10001`，Size 920,357,285 | `%TEMP%\data2x-build-hardened-3.log` |
| 镜像 secret scan | **rc=0，PASS=31 / FAIL=0**（六类内容扫描无命中、白名单 7 脚本、/data 属主 10001:10001、无预置文件） | `docker/scan-image-secrets.sh data2x:latest` |
| 容器 selftest | **rc=0，124 通过 / 0 失败**（P2-11/P1-02/cron-run/scheduler 跨分钟 tick） | `docker/selftest_seed.sh` |
| CI 离线自检 | **80 PASS / 0 FAIL / 0 WARN**；`run_e2e.py --selftest` guard 10/10 + db_checks 10/10，`--dry-run` exit 0 | ci-e2e-dev 报告（04:06）；`ci_selfcheck.py` |

**第四轮领域用例数（最终全量中全部通过）**：`engine::lease` 5、`engine::resource` 3、`engine::scheduler` 2、`engine::backup` 14（含 1 ignored）、`boot` 7、`crypto` 6、`db` 5、`auth` 26、`state` 8、`api::auth` 12、`api::dataapi` 33、`api::health` 4、`api::mcp` 19、`api::system` 9、`api::jobs` 12、`api::metrics` 8、`api::policy` 5、`meta::hana` 7、`meta::mysql` 9、`meta::tls` 12、`modeling` 9（其余同前几轮）。ignored 的 `restore_drill_cli` 为手工演练用例（需要单独设置环境变量调用），已由 backup-dev 于 01:29 / 02:00 两次对真实备份目录手工执行并以 exit 0、`ok=true` 通过；不计入自动全量通过数。全量耗时约 12 分钟（PBKDF2 10 万次迭代在 debug 下占主要时间）。

### 11.6 未执行验证、残余风险与平台侧待办

- **未连接真实数据库/生产**：HANA、MySQL、Doris 4.0.8 的 TLS 握手、`SHOW GRANTS`、`REVOKE`、Stream Load、迁移/backup/restore 演练均未在真实环境执行；对应代码仅单元/集成测试 + 本地 fixture。真实环境验收命令与判据见 `docs/E2E.md` 与 `docs/deploy-140.59.md`。
- **GitHub Actions 尚未实际运行**：workflow 与离线自检已交付，但本地不能替代 GitHub runner 结果；推送后是否触发/通过以 GitHub Actions 页面为准（若仓库 Actions 未启用/额度不足，按 `docs/ci.md` 开启）。**main 分支保护 required checks 尚未配置**（仓库侧设置，不由提交生效）；管理员需在 GitHub 设置或 `gh api` 配置，见 `docs/ci.md`。
- **镜像与最终源码的差异**：最终镜像于 **04:06:32 启动 clean-context 构建、04:34:02 完成**（`sha256:941eba65…`）；之后仅做了 clippy 清理（移除未用 import、`last` 死赋值、`&dir` 冗余借用、`Option::map`、文档缩进；均无行为变化）、测试断言等价改写、文档更新与本次报告；04:40:53 部署侧核对显示 04:06:32 后生产路径无改动，但 **clippy 清理后未再重建镜像**，所以镜像 digest 不回应当前 HEAD 的逐字节构建。若交付要求「镜像 digest 与提交一一对应」，请在最终提交后重新 `docker build`（预计 ~27 分钟，层缓存可能缩短）并重跑 scan/selftest。
- **P1 边界**：租约/资源锁依赖共享 SQLite 与主机时钟（跨主机共享库/时钟漂移未验证）；`DATA2X_CRON_GRACE_MIN` 只抑制补跑风暴，不能替代 missed-run 监控；`DATA2X_INSTANCE_ID` 多 executor 部署必须唯一。
- **P1-08 升级**：存量弱/默认 admin：认证开启时强制用合规 `DATA2X_ADMIN_PASSWORD` 重置并清旧会话，否则拒启；auth off 仅本机 dev 可用且不创建账号。首次升级请按 `docs/security-auth-hardening.md` 操作。
- **P1-09/P2-06 升级**：dbt 专用账号需在连接上配置 `data_readonly=1` + `data_ro_*` 或 `DATA2X_DBT_USER/PASSWORD`；旧 `profiles.yml` 可能仍含主账号口令，需重新生成并轮换；TLS 默认 verify-full，旧连接可能因无 CA/证书不符而失败，应显式配置 CA，不建议用 `DATA2X_TLS_ALLOW_DOWNGRADE=1` 绕过。
- **P2-10**：`/data` 共享 DB/key/日志仍为同一信任域；要更强隔离需拆分数据卷/主机与外部 DB，本轮未做；非 root UID 升级旧卷需 chown。
- **P2-08/P2-11**：旧备份无 manifest 标 `unknown`；seed manifest 默认不强制（建议生产设 `DATA2X_SEED_REQUIRE_MANIFEST=1`）；没有对真实生产备份/seed 做破坏性演练。
- **observability/limits**：缓存与下载限额、MCP 并发均为单进程语义；重启归零；Data API 缓存仍不跨实例共享；`SHOW GRANTS` 仍为白名单文本解析。
- **前端/浏览器**：未做浏览器 E2E、DOM fuzz、依赖漏洞扫描或第三方安全审计；本轮未改前端。
- **上轮残余不自动消失**：第三轮 Data API 授权失效的 TTL 内源数据变化、代理改写账号/会话级临时授权等应用不可见变化仍是已知边界（§10.4）。

### 11.7 第四轮变更文件（相对基线 `417f20f`）

- **新增**：`crates/data2x-server/src/engine/lease.rs`、`crates/data2x-server/src/meta/tls.rs`、`.github/workflows/ci.yml`、`docker/cron-run.sh`、`docker/scheduler.py`、`docker/scan-image-secrets.sh`、`docker/selftest_seed.sh`、`scripts/e2e/`（E2E/CI 自检/guard/DB 断言）、`tools-runtime/`（7 个白名单脚本）、`docs/E2E.md`、`docs/ci.md`、`docs/deploy-hardening.md`。
- **修改（核心）**：`crates/data2x-server/src/{boot.rs,db.rs,crypto.rs,auth.rs,state.rs,modeling.rs,api/{auth,connections,dataapi,health,mcp,modeling,probe,system}.rs,engine/{backup,mod,resource,runner,scheduler,source}.rs,meta/{hana,mysql,mod}.rs}`、`Dockerfile`、`.dockerignore`、`Cargo.lock`、`crates/data2x-server/Cargo.toml`、`docker/entrypoint.sh`、`docker/crontab`、`docker-compose*.yml`、`docker/quadlet/*`（角色/卷/非 root/调度变更）、`README.md`、本报告、`docs/audit/DATA2X_REMEDIATION_PLAN.md`、`docs/deploy-140.59.md`、`docs/security-auth-hardening.md`、`docs/security-rbac.md`。
- **日志/测试产物**：`data/_testtmp/lead-round4-*.log` 等均被 `.gitignore` 忽略，未提交；Docker 构建日志 `%TEMP%\data2x-build-hardened-3.log` 在系统临时目录、未提交。

*报告结束。*
