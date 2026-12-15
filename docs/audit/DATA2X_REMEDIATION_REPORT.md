# DATA2X 安全与数据一致性整改 — 最终报告

| 项目 | 值 |
|---|---|
| 任务书 | `DATA2X_安全与数据一致性整改任务书.md`（仓库外，上级目录） |
| 实际审计/修改的基线 HEAD | **`2fdb88f1b73f`**（`chore: 初始化 Data2X 项目源码仓库`，分支 `main`，起始工作区干净） |
| 整改日期 | 2026-12-15（Asia/Shanghai） |
| 工程 | `data2x`：Rust workspace（`data2x-server` v0.12.9，套件 1.100.0 工具链：`rustc 1.100.0` / `cargo 1.100.0`）+ `web/` Vue 3（Node `v26.12.1`） |
| 阶段 A 计划 | [`docs/audit/DATA2X_REMEDIATION_PLAN.md`](DATA2X_REMEDIATION_PLAN.md)（先落盘，再按用户「按照文件改，改好测试后没有问题后同步到Github」继续实施） |
| 结论 | SEC-01～SEC-06、DATA-01、DATA-02 **8 项全部修复**；全量测试、clippy、fmt、前端构建通过；**未连接/未改动任何生产环境**。残余风险与未执行验证见第 7 节，不能把本报告理解为「系统已绝对安全」 |

> 本报告与整改代码位于同一个提交。`2fdb88f1b73f` 是整改前的基线，也是实际审计和修改的起点；整改提交的 SHA 见推送后的 `git log -1` / 交付消息。

---

## 1. 验证总览（实测）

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
- 新增 [`src/api/policy.rs`](../../crates/data2x-server/src/api/policy.rs)：`Access::{Public, SelfOnly, Editor, Member, Admin}`（:42）；`ROUTES: &[(method, MatchedPath, Access)]`（:72）共 **177 条**；`classify`（:272）按 HTTP 方法 + axum `MatchedPath`（**不是原始 URI**）精确匹配；`allows`（:287）只认精确小写角色 `admin`/`editor`/`viewer`，其他字符串（`Admin`、`root`、带空格、空串）一律拒绝；未登记路由返回 `None` → 403（fail-closed）。测试扫描全部 `.route(` 调用做双向对账：漏登记/陈旧登记都会失败。
- `guard`（[`src/api/auth.rs`](../../crates/data2x-server/src/api/auth.rs:164)，在 `boot.rs:189` 以 `layer` 挂载于路由匹配之后）：`/api/*` 必须命中策略；`Public` 放行；其余查会话（查询 DB 失败 → 500，不当作匿名）；角色不允许 → 403 + 告警日志；无会话/过期 → 401。非 `/api` 的 `/open/*`、`/mcp`、`/internal/*`、`/metrics`、静态资源由各自机制处理。
- **分布（docs/security-rbac.md 附录 A 为逐条矩阵）**：Public 16、SelfOnly 4、Editor 14、Member 3、Admin 140（合计 177 = 133 个 `.route` 调用按方法/路径展开并去重后的规则数）。
  - **admin-only（140）**：所有用户/权限/系统/密钥/连接/探测/数据 API/物化视图写/指标写/告警策略/质量写/血缘写/通知/任务设计等高危面。`/api/keys*` 全组 admin-only；`*`、`mcp:write` 或空 `apis` 的 Key 只有 admin 可以签发/修改（非 admin 在路由层与 `ensure_scope_issuable` 双层拒绝；见 SEC-03/05）。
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

**测试**：`api::policy::tests::*` 5（177 条对账、`allows` 矩阵、敏感路由抽样、editor/member 精确集合、Admin/Editor/Member 边界）；`api::auth::tests::*` 10（`router_role_matrix` 走真实路由表：admin 全通、editor 14 条白名单逐条 200/非 403、member 仅 3 条、viewer 越权 403、未登记 403、AUTH=off 旁路、overview 隐藏 `st_url`）；`authz::tests::*` 4（表级仍生效）；`api::metrics::tests::metrics_are_table_authorized_and_writes_are_admin_only`；`api::dataapi::tests::*` 14（管理面 admin-only）；`api::mcp::tests::*` 7（scope 边界）。逐路由清单见 [`docs/security-rbac.md`](../security-rbac.md)。

---

### SEC-03 — SQL 测试/预览接口可绕过表级授权 / 管理面越权（P0，已修复）

**根因**：`POST /api/dataapis/test` 与 `POST /api/dataapis/{id}/try` 在读取连接、拼接/执行 SQL 前未限制调用者；普通用户可借连接凭据对任意源库执行只读查询；数据 API 管理本身也未做 admin 校验；`mcp:write`/`*` Key 可被非 admin 创建或扩大权限。

**改动**（[`src/api/dataapi.rs`](../../crates/data2x-server/src/api/dataapi.rs)）：
- `test_run`（:545）在读取 `sql_readonly` 配置、加载连接、执行 SQL **之前**先 `require_admin`；`try_run`（:597）在 `load_api`、`run_api` 之前先 `require_admin`。非 admin 得到 403，且**不建连、不执行任何 SQL**，错误体不回显连接串/SQL。
- `list/one/create/update/remove/calls/keys/create_key/update_key/key_usage/remove_key` 全部第一行 `require_admin`（约 :746 起）。
- `ensure_scope_issuable`（:391）：把 `*`、`mcp:write`（忽略大小写）以及空/空白/纯逗号（历史「全部允许」语义）视为高权限 scope，**仅 admin 可签发**；`create_key`/`update_key` 先 `require_admin`（非 admin 一律 403），并在 `:753`/`:805` 再调用 `ensure_scope_grant`（:403）复核，不能通过修改绕过。
- `mcp.rs::scope_ok` + 新测试 `scope_ok_edge_cases_stay_read_only`（:943）：空、空白、纯逗号、`mcp:read` 等不允许写；写 scope 必须显式 `mcp:write`。
- **SQL 只读边界（如实）**：`sql_readonly` 仍是「语句必须以只读关键字开头 + 禁止分号多语句」的前缀校验（见 `sql_readonly`），不是 SQL AST 级沙箱。**必须给 Data API 配置只读数据库账号**；部署文档 [`docs/deploy-140.59.md:138`](../deploy-140.59.md) 给出账号权限、上线检查、`curl` 四态验证与查 Key scope 的 SQL。OpenAPI `/open/openapi.json` 与 `/open/{name}` 使用同一套 scope 授权（SEC-05）。

**测试**：`api::dataapi::tests::*` 14 passed：普通用户调用 `test_run`/`try_run`/管理接口 403 且无副作用；admin 可管理；Key scope 越权签发/扩权被拒；`/open` + `_catalog` scope 正反例；`open_catalog_and_openapi_require_catalog_scope`（:2568）；`api::mcp::tests::*` 7 passed。未做真实 Doris 集成（见第 7 节）。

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

**测试**：`api::dataapi::tests::*` 14 passed，含 `open_catalog_and_openapi_require_catalog_scope`（:2568）：无 Key/错 Key/Cookie → 401；仅 `open_probe` scope → 403；有 `_catalog` → 200；`*` Key 访问 `/open*` → 403；空 `apis` 遗留 Key → 200 且具体 API 可达；`/open/{name}` 对未授权 API 仍 403；`/mcp` 边界由 `mcp` 7 条覆盖。

---

### SEC-06 — 登录暴力破解 / 弱口令 / Cookie 属性（P1，已修复）

**改动**（[`src/auth.rs`](../../crates/data2x-server/src/auth.rs)、[`src/api/auth.rs`](../../crates/data2x-server/src/api/auth.rs)、[`src/api/users` 相关 handler、docs）：
- **登录限流**（进程内，`api/auth.rs:218`）：`LOGIN_MAX_FAILS=5`、`LOGIN_WINDOW_SECS=900`、`LOGIN_LOCK_SECS=900`。key = `(TCP 对端 IP, lowercase(trim(username)))`（`limiter_key` :253、`peer_ip` :319）；**只信任 `ConnectInfo<SocketAddr>`（`boot.rs:203` 带 connect info），不读 `X-Forwarded-For`**，防伪造。窗口内 5 次失败锁定 15 分钟，返回 **429 + `Retry-After`**（同时 JSON `retry_after_ms`）；锁定期在查库/验密前直接拒绝；成功登录清零；窗口过期自动清理；不存在账号也做等价 PBKDF2 并计数（避免时序枚举）；DB 查询失败是 500，不计失败、不泄露账号存在性。进程重启/多副本不共享计数（残余风险见第 7 节）。
- **统一错误**：不存在/口令错误统一 401 `账号或口令不对`；仅「口令正确但账号被停用」返回 403 `这个账号已被停用`（`login` :382 起，先验密再判停用，避免用 403/401 差异枚举停用账号）；空/畸形 JSON 走既有 400；登录响应不回显口令/hash。
- **密码策略**（`auth.rs::validate_new_password` :401）：长度 **12–256 个字符**；拒绝常见弱口令片段（`password`、`123456`、`qwerty`、`admin`、`letmein`、`welcome`、`iloveyou`、`p@ssw0rd` 等，见 `WEAK_FRAGMENTS`）；拒绝 1–4 字符片段周期重复（`aaaaaaaaaaaa`、`abcabc...`）；拒绝 4 位连续升/降序字母数字（`1234`、`abcd`、`9876`）；账号名 ≥3 字符时拒绝包含账号名（大小写不敏感）。应用于**新建用户、管理员重置口令、本人改密**（`api/auth.rs:523/580/623`）；错误文案不含口令。
- **Cookie 加固**（`api/auth.rs:338-363`）：`HttpOnly`、`SameSite=Lax`、`Path=/`；`Max-Age` 与 DB 会话 TTL 使用同一个 `clamp_session_hours`（1..=2160 小时，`auth.rs:239`）。**`Secure` 只由显式 `DATA2X_COOKIE_SECURE=on|1|true` 开启，默认关**——因为常见部署在反向代理终止 TLS、后端走 HTTP，自动按 `X-Forwarded-Proto` 判断可被伪造或误配；生产在 HTTPS 入口（或反代终止 TLS 且已知安全）时应显式开启。不提供 `TRUST_PROXY`。`logout` 清除 Cookie 时使用同样的 Secure 配置。
- **初始管理员口令**（`auth.rs::ensure_admin` :169）：认证开启时不再使用 `admin/admin`。`DATA2X_ADMIN_PASSWORD` 优先；未设置则首启生成 20 位随机 hex 口令，只在本次启动日志显示一次，并提示尽快修改。`DATA2X_AUTH=off` 本地联调模式才回退固定 `admin/admin`（启动警告；生产禁止）。
- 文档：`docs/security-auth-hardening.md`（策略参数、限流表、Cookie、反代注意、残余风险与回归）；README 配置表与安全章节。

**行为变化/运维注意**：
- 连续输错 5 次会被锁 15 分钟；脚本/自动化登录请使用 API Key 或避免失败重试；锁定状态在进程重启后清空。
- 旧账号的弱口令仍可登录（不强制改密/不使会话失效）；新设口令必须满足新策略。
- 新装或删除 `DATA2X_ADMIN_PASSWORD` 后首次启动，管理员口令在日志中；运维需立即改密并清理日志访问权限。**不要**在已初始化过的库上依赖重新生成口令（不会重置已有 admin）。
- 生产 HTTPS 务必设 `DATA2X_COOKIE_SECURE=on`；否则浏览器会随 HTTP 发送 Cookie（本地 `http://127.0.0.1` 能登录但不应在生产裸 HTTP 使用）。

**测试**：`api::auth::tests::*` 10 passed（限流 5 次锁定 15 分钟与 429/Retry-After、成功清零、key 规范化与 IP 隔离、不读 XFF、Cookie Secure 仅显式、统一错误不暴露停用账号、角色矩阵）；`auth::tests::*` 12 passed（随机初始口令、环境变量优先、仅 AUTH=off 回退、口令策略正反例、TTL clamp、PBKDF2 RFC 向量）；`api::auth` 的限流相关测试组内串行避免全局状态互相干扰。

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

---

## 3. 权限矩阵摘要（100% 逐路由清单见 `docs/security-rbac.md` 附录 A）

| 角色 | 能力（按 177 条策略） |
|---|---|
| `admin` | 全部已登记路由；唯一可管理用户/权限/系统/连接/密钥/数据 API/指标写入/物化视图写入等 140 条 Admin 路由；唯一可签发 `*`/`mcp:write`/空 `apis` API Key 的角色（审计与最小权限仍必须） |
| `editor` | admin 权限中仅 **14 条** Editor 白名单（任务/运行/链路等设计执行相关，见 policy.rs）；另可访问 SelfOnly 4 + Member 3；无连接/用户/密钥/数据 API/指标写权限 |
| `viewer` | SelfOnly 4（本人） + Member 3（表级授权读，如 metrics query）；其余 403 |
| 任意未登录 | 仅 Public 16（登录/探活/引导等；`/open/*`、`/mcp` 走 API Key；`/internal/*` 走内部令牌；`/metrics` 保持公开） |
| API Key | `/open/*`（含 catalog/openapi 的 `_catalog`）按 `apis` 精确匹配，空 `apis` 为历史「全部允许」语义；`*` 只在 `/mcp` 通配、不覆盖 `/open*`；`mcp:write`/`*`/空 `apis` 仅 admin 可签发（需审计，不推荐新发空 scope） |
| 内部调用 | `x-d2x-token` 或 `Authorization: Bearer`，仅 `/internal/*`（health 除外），常量时间比较，空配置永不通过 |

> 注：`/metrics`、`/api/health*`、`/api/health/deps`、`/api/boot`、`/api/auth/login` 等 Public 规则是既有对外/前端行为，本次**未**额外收紧；如果部署面向公网，请按第 7 节网络边界建议自行用反代/IP 白名单限制 `/metrics` 与 `/api/health/deps`。

---

## 4. 数据库/配置迁移影响

1. **SQLite 自动迁移**：`db.rs::ensure_columns` 启动时幂等补列；本次新增 `conn` 表 4 列（`doris_scheme` 默认 `https`、`doris_tls_verify` 默认 1、`doris_be_hosts`、`doris_ca_pem`）。无独立迁移文件/无降级迁移；旧库启动即迁移，旧程序兼容新列。迁移前按惯例备份 `data/data2x.db`；旧版回滚只读旧列，Doris 会回到明文 HTTP（风险自担）。
2. **环境变量**（新增/变更）：
   - `DATA2X_INTERNAL_TOKEN`：不再有默认值；生产/拆分必须配置 ≥32 字节高熵值，所有服务一致。
   - `DATA2X_DEV_MODE=1`：仅本机单体开发允许生成一次性令牌；生产禁止。非法值启动失败。
   - `DATA2X_COOKIE_SECURE=on|1|true`（默认关）：HTTPS 生产显式开启。
   - `DATA2X_ADMIN_PASSWORD`：可选首启管理员口令（优先于随机生成）；仅首次库为空生效。
   - 旧有 `DATA2X_AUTH=off`、`DATA2X_SESSION_HOURS`（现 clamp 1..2160）、`DATA2X_ROLE`、`DATA2X_EXECUTOR_URL`/`DATA2X_NOTIFY_URL`/`DATA2X_DEPS` 继续有效；下游地址会触发「必须显式内部令牌」判定。
3. **Spool**：升级后旧格式目录全部按 stale 丢弃重灌；不需要手工迁移，但需磁盘空间与重灌时间；不要手动伪造 `.sig`（必须 v2:sha256 64hex）。
4. **任务数据**：旧脏任务在更新时可能被新校验拒绝；合法数据不受影响。
5. **配置文档**：README 配置表、`docs/security-rbac.md`、`docs/security-auth-hardening.md`、`docs/deploy-140.59.md`、`docs/mcp.md`、`docs/native-engine.md`、`docs/spool-recovery.md`、`docker/quadlet/README.md` 已同步。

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

**上线/回滚建议**：先在预发备份 → 配置 `DATA2X_INTERNAL_TOKEN`（全服务一致）、`DATA2X_COOKIE_SECURE=on`（HTTPS 入口）、`DATA2X_AUTH=on`；迁移旧连接为 HTTPS（或明确接受 http 风险）；清理/轮换旧 API Key 与过期 spool；用只读 DB 账号运行数据 API；重点验证登录（含 5 次错误锁定与管理员随机口令）、editor/viewer 越权 403、`/open/openapi.json` 无 Key 401、Doris HTTPS 导入、任务更新/断点重灌。回滚代码可保留新列（旧程序兼容），但会退回旧安全行为（明文 Doris、无策略限制等），仅应作为紧急止损并同步评估风险。

---

## 8. 完成定义核对

| 完成定义 | 状态 | 证据 |
|---|---|---|
| SEC-01 无固定默认令牌，缺失/弱配置 fail-closed | 完成 | `internal_auth` 10、`api::internal` 3、`sec01_startup` 4；compose/quadlet/dev.ps1/README |
| SEC-02 全路由经核实授权；普通用户无管理能力；不能创建/扩大 MCP 写 Key | 完成 | `policy` 5（177 条对账）、`api::auth` 10、`authz` 4、`metrics` 1、`dataapi` 14、`mcp` 7；`docs/security-rbac.md` |
| SEC-03 SQL 测试/预览不能绕过表级授权，fail-closed | 完成 | `dataapi` 14（test_run/try_run 前置 require_admin；`sql_readonly` 仅前缀边界已写入文档，需只读 DB 账号） |
| DATA-01 源/目标连接身份变化使旧 Spool 失效 | 完成 | `spool` 10、`native` 14；`docs/spool-recovery.md`/`native-engine.md` |
| DATA-02 任务主记录与表清单事务原子 | 完成 | `jobs` 12（含故障注入回滚） |
| SEC-04 Doris HTTPS 证书校验 + 重定向不泄露凭据 | 完成 | `doris` 17；fixtures；前端字段；迁移列 |
| SEC-05 OpenAPI 公开策略明确且有测试 | 完成 | `dataapi` 14 含 `open_catalog_and_openapi_require_catalog_scope`；`docs/mcp.md`/`deploy-140.59.md` |
| SEC-06 登录限流、密码策略、Cookie 加固完成/边界写明 | 完成 | `api::auth` 10、`auth` 12；`docs/security-auth-hardening.md`；边界见第 7 节 |
| 相关测试通过；未执行项如实记录；无无关重构；报告与部署/migration 文档完成 | 完成（未执行真实环境验证已列第 7 节） | 第 1 节全量结果 + 第 7 节 |
| `cargo fmt --check`、`cargo check --workspace --locked`、`cargo test --workspace --locked`、`cargo clippy ... -D warnings`、`git diff --check` | **全部通过**（实测 exit 0；见第 1 节） | `final_*.log` 与 17:51 fmt/diff 复跑 |

*报告结束。*
