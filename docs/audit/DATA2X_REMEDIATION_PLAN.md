# DATA2X 安全与数据一致性整改 — 实施计划（Stage A）

- 任务书：`DATA2X_安全与数据一致性整改任务书.md`（仓库外，上级目录）
- 计划日期：2026-12-15
- 代码基线：`2fdb88f chore: 初始化 Data2X 项目源码仓库`（分支 `main`，工作区起始干净）
- 计划状态：已落盘；按用户 `m00413`「按照文件改，改好测试后没有问题后同步到Github」的明确指示，计划落盘后继续进入阶段 B–E，不把阶段 A 的「停下等审阅」当作本次的终点。任何对任务书口径的偏离都在第 6 节显式列出。

## 1. 基线与仓库事实

| 项目 | 基线 |
|---|---|
| 仓库 | `data2x`（Rust workspace：`crates/data2x-server` v0.12.9 + `web/` Vue 3 + Python 工具/文档；无独立 `tests/` 目录，测试为各模块内 `#[cfg(test)]`） |
| 分支 / HEAD | `main` / `2fdb88f`；初始工作区干净 |
| `cargo fmt --all -- --check` | 通过（exit 0） |
| 单元测试 | `cargo test -p data2x-server --lib --locked`：**176 passed / 0 failed**（需把 `TMP/TEMP/TMPDIR` 指到工作区内可写目录，否则 `engine::backup` 等 10 个测试因沙箱 TEMP 权限失败，属环境问题） |
| doctest | 1 个既有失败：`api/mcp.rs` 文档围栏缺 `text`，报 `unknown start of token`（本次顺手修复） |
| Clippy 基线（`--workspace --all-targets --all-features -- -D warnings`） | **既有失败 8 处**：`api/dataapi.rs:822` dead field、`api/jobs.rs:889` contains→any、`api/mcp.rs:214` too_many_arguments、`api/mcp.rs:809`/`engine/source.rs:231` items_after_test_module、`authz.rs:18` doc list、`ddl.rs:114` manual char comparison、`engine/native.rs:405` doc list。本次只做与整改相邻的**小型**修复使该命令通过，不做无关大规模 lint 清理 |
| 前端 | `web/`：`npm run build` 为真实构建命令（`package.json` scripts 以文件为准） |
| 路由 | 源码 `\.route\(` 共 **133** 处，分布在 `api/*.rs`、`notify.rs` 的 `routes()` 与 `api/mod.rs` 的统一 Nest；无遗留未挂载 handler |

### 路由分组（授权矩阵的输入；逐路由矩阵见最终报告第 2 节）

| 组 | 代表前缀 | 目标策略（SEC-02） |
|---|---|---|
| 健康/引导/认证 | `/api/health*`、`/api/boot`、`/api/auth/{login,logout,me,password}` | 公开/仅自身；`/api/health/deps` 保持公开（仅报告） |
| 总览与只读目录 | `/api/overview`、`/api/meta/*`、`/api/version`、`/api/capabilities` | 任意已登录角色可读；非 admin 的 overview 不返回 `st_url` |
| 任务/连接/密钥/数据 API/用户/权限等管理面 | `/api/jobs*`、`/api/connections*`、`/api/keys*`、`/api/dataapis*`、`/api/users*`、`/api/perms*`、`/api/system*`、`/api/probe*`、`/api/metrics*`、`/api/mv*` | viewer 只读；editor 仅任务读/写等明确项；写连接/密钥/数据 API/用户/探测/指标写/物化视图写仅 admin |
| 执行器内部接口 | `/internal/*`（health 除外） | 仅 `x-d2x-token`/Bearer 内部令牌（SEC-01），不再匿名 |
| 开放数据面 / MCP | `/open/*`、`/open/openapi.json`、`/mcp` | 自身 API Key 的 scope 校验（SEC-05：OpenAPI 与 catalog 同鉴权；`_catalog` scope；不设匿名开关）；`/mcp` 的密钥只能由 admin 创建或扩大写权限 |
| 通知回调 | `/api/notify/*`（由 `notify.rs` 提供） | 按既有 token/签名路径自鉴权 + 路由策略登记（详见报告矩阵） |

## 2. 逐项方案

### SEC-01 内部令牌（P0）
- **问题**：`DATA2X_INTERNAL_TOKEN` 默认 `d2x-dev-token`（`Settings::from_env`），五个 `/internal/*` 操作端点仅 `guard!` 检查非空即放行；拆分部署共享固定默认值。
- **改动**：
  - 新 `src/internal_auth.rs`：`resolve_internal_token(raw, role, dev_mode, has_downstream)`；生产/拆分要求显式 ≥32 字节、可见 ASCII、非占位值、非重复模式、不同字符 ≥8 且熵 ≥3.0 bit/byte；仅本机单进程 `all` + 显式 `DATA2X_DEV_MODE=1` 且无下游时可生成一次性 CSPRNG 令牌（重启即换，启动 WARN）；错误/日志不回显令牌；`constant_time_eq` 常量时间比较。
  - `state.rs`：`Settings::from_env() -> anyhow::Result<Self>`，新增 `from_env_with_role(default_role)`；role 取 `DATA2X_ROLE`；`Settings` 字段不变；新增 `pub fn from_env_with_role` 供 `boot.rs` 使用，`boot.rs` 先解析配置再初始化 DB/迁移/监听。
  - `api/internal.rs`：新增 `InternalAuth` 提取器；`x-d2x-token` 与 `Authorization: Bearer` 两种形式常量时间校验；5 个操作端点在读取 body/DB 前 401；`/internal/health` 保持公开（只含 `ok`/`role`/`db`）。
  - 部署：`docker-compose.yml`、`docker-compose.split.yml`、`docker/quadlet/*.container`、`scripts/dev.ps1|env.ps1`、文档移除/拒绝固定默认令牌；拆分部署各服务注入同一份高熵 `DATA2X_INTERNAL_TOKEN`；本地开发用随机生成并写入进程环境。
- **验收**：缺失/空白/过短/占位/低熵在生产 fail-closed；拆分角色各自随机被拒；开发一次性令牌可用且不固定；错误信息不含令牌；5 个端点无/错令牌 401、正确令牌通过；health 仍公开且不泄露配置。

### SEC-02 路由级授权矩阵（P0）
- **问题**：`guard` 只验 session，没有角色授权；editor/viewer 可写管理资源；`/api/keys` 普通用户可签 `mcp:write`。
- **改动**：
  - 新 `src/api/policy.rs`：唯一 `RULES` 表（method + 路径模式 → `Access::{Public, SelfOnly, Member, Editor, Admin}`；`Member`=任意已登录角色，表级 `can_read/can_write` 由 handler 按行权限继续收窄），`authorize(role, method, path)`；后台 `guard` 用 `MatchedPath` 查表，未知 `/api/*` fail-closed 403，`OPTIONS` 放行给 CORS；`DATA2X_AUTH=off` 仅作显式旁路。
  - `auth.rs`/`authz.rs`/`api/auth.rs`：角色集合与策略一致；`user_of` 失败为 500 而非静默匿名。
  - 管理类 handler 就地 `require_admin` 兜底：`/api/keys*`、`/api/dataapis*`、`/api/probe*`、`/api/perms*`、`/api/users*` 写、`/api/system*`、`/api/metrics*` 写、`/api/mv*` 写、`/api/connections/*` 写。`guard` 作主门，handler 纵深。
  - `/api/keys*`：**非 admin 一律 403**（policy 与 handler `require_admin` 双层）；`*`、`mcp:write`（大小写不敏感）与空/空白/纯逗号 `apis` 视为高权限 scope，`ensure_scope_issuable` 仅允许 admin 签发（非 admin 拒绝），**admin 可以签发但需审计**；`/open` 对非空 `apis` 精确匹配，`*` 仅 `/mcp` 通配、不覆盖 `/open`；空 `apis` 是历史「全部允许」语义（不是非通配），仅 admin 可签发并写入文档。
  - 表级：`metrics` 的 `list` 按逐指标 `can_read` 过滤，`generate_sql`/`query_metric` 需 `can_read`，`masks_for` 出错→500 fail-closed 不执行 SQL；`mv` 写操作全 admin；`editor` 只能访问明确列出的读取与任务写能力。
  - `boot.rs` 改用 `into_make_service_with_connect_info::<SocketAddr>()` 以取得真实 peer（登录限流按 TCP 对端 IP 计数；Cookie `Secure` 仅由显式 `DATA2X_COOKIE_SECURE` 控制，不采信 `X-Forwarded-Proto`/`X-Real-IP`）。
- **验收**：Router 级 `无 session 401`、viewer/editor/admin 三角色矩阵、未知路径 403、`/api/health` 精确策略、表级 `can_read/can_write`、`keys` elevated 拒绝、`DATA2X_AUTH=off` 行为测试；133 条路由全部在 `RULES` 中有分类（源码扫描测试）。

### SEC-03 SQL 测试 / 预览绕过表级授权（P0）
- **问题**：`api/metrics.rs` 的 SQL 测试/预览/执行接口只检查登录或 admin，未按表 `can_read/can_write` 授权；`masks_for` 失败 fail-open。
- **改动**：`generate_sql`、`query_metric` 等对涉及表做 `can_read` 校验；`masks_for` 返回错误时不继续；写类/生成写 SQL 一律 admin；`api/perms.rs` 的权限矩阵/授权逻辑保持单一来源；补齐 viewer/editor 对表级读/写/无权限矩阵测试。
- **验收**：只读用户不能对未授权表跑 SQL/预览；`can_write` 不足不能生成写 SQL；权限查询失败→500 且不执行 SQL；admin 正常。

### DATA-01 Spool 断点身份与完整性（P1）
- **问题**：`spool_sig` 仅 FNV-1a 64，不含连接 id/host/port/db/版本；`spool_key` 可能碰撞；`open_for` 只按字符串相等；源或目标端点变化后旧 spill 仍可重放/误用。
- **改动**：`engine/spool.rs`/`native.rs`/`runner.rs`：规范 JSON + 长度前缀摘要 SHA-256；签名纳入 `src_conn_id/dst_conn_id`、原始源 schema/table、两端类型/主机/端口/库/用户/表、列映射、过滤与 SQL 等；spool 目录 `{clean}_{digest16}`；`.sig` 为 `v2:sha256:<64hex>`；`open_for` 返回 `SpoolOpen{dropped, reason∈MissingSignature/LegacySignature/SignatureChanged}`；不匹配/旧签名→清空重读，匹配→断点续传；密码不入签名/不落盘；定义不变（相同连接/同定义）保持续传。文档 `docs/native-engine.md`、`docs/spool-recovery.md` 说明升级会丢弃旧 spool 重读。
- **验收**：同连接同定义断点恢复；源/目标 host/port/db/用户/表/列映射任一变化→旧 spool 不复用；旧签名目录被清理；目录不碰撞；migration/兼容策略写清。

### DATA-02 任务保存事务原子性（P1）
- **问题**：`api/jobs.rs` 先 INSERT/UPDATE 主表再写子表；`save_tables` 先删后校验；`remove` 吞错；`create_group`/`assign_children` 分多次写；异常会留下半成品或孤儿。
- **改动**：`jobs.rs`（+ `db.rs` 如需）：`create/update/remove/create_group/set_children/set_enabled/run_now` 用单 SQLite 事务（`&mut SqliteConnection` 贯穿）；`save_tables`/`assign_children` 改为只在事务内调用的内部函数；`delete_before` 旧值读取错误不再 `unwrap_or_default`；`validate_tables` 纯内存前置校验（`check_extra_cols`、映射/派生列校验、三字段关联完整性、重复目标/重复列、非法标识符等），保存前调用并以约束兜底；错误映射保持既有 JSON 契约。
- **验收**：任一子步骤失败（含触发器/约束/非法映射）整单回滚，主表与子表前后完全一致；关联三字段缺一、link_table 不存在、自引用、重复目标、重复列、非法名等 400；SAP 源名规则保留；`remove` 幂等 200 兼容；`update` 未带 tables 保留既有契约；无吞错；回归全部既有 jobs 测试。

### SEC-04 Doris Stream Load HTTPS/TLS 与重定向约束（P1/P2）
- **问题**：裸 `TcpStream` 构造 HTTP；`parse_location` 仅剥 scheme、`https` 也明文；307 的 `Location`（可含 `root:@host`）可被用于向任意主机发 Basic Auth。
- **改动**：
  - `engine/doris.rs`：`DorisTls{ scheme（默认 https）, verify（默认 true）, allowed_be_hosts, extra_ca_pem }`；`DorisTarget` 携带 TLS；复用 `rustls 0.23.46`（ring/std/tls12）+ `webpki-roots 1.0.11` + 自定义 CA/开发用 NoCertificateVerification（仅 `verify=false`，醒目 WARN）；保留自写 HTTP/1.1 以保 `Expect: 100-continue`；HTTP 明文需显式 `scheme=http` 并 WARN。
  - `parse_location`：长度/控制字符/空白/反斜杠拒绝；仅 http/https；scheme 必须等于配置（https 禁降级）；`reqwest::Url::parse` 严格解析；只取 scheme/host/port 重建 PUT `/api/{db}/{table}/_stream_load`；允许 FE（配置 host + `doris_http_port`）或 `allowed_be_hosts` 精确 host:port（兼容裸 host 与 ipv6），否则 fail-closed；错误/日志不含 raw Location、userinfo、Authorization、密码。
  - `meta/mod.rs` `ConnCfg` + `db.rs` 迁移新增 4 列：`doris_scheme TEXT NOT NULL DEFAULT 'https'`、`doris_tls_verify INTEGER NOT NULL DEFAULT 1`、`doris_be_hosts TEXT`、`doris_ca_pem TEXT`；旧库由 `ensure_columns` 补齐（默认 HTTPS+verify）；`api/connections.rs` 输入/输出与 `api/probe.rs` 构造适配；`web/src/views/Connections.vue`/`api.ts` 增加协议/校验/CA/BE 许可配置与明文/关校验警告。
  - 文档 `docs/native-engine.md`、README 部署/升级说明。
- **验收**：Mock FE 307→允许 BE 成功，头/Expect/body/错误行 URL/DataQuality/label 重试正确；未允许主机零连接且无 Authorization；受信 HTTPS 成功，不可信/过期/主机名不匹配失败；默认 HTTPS 不会明文；`http` 仅显式可用；userinfo 例外见第 6 节。

### SEC-05 OpenAPI 与 catalog 统一鉴权（P2）
- **问题**：`/open` 前缀白名单使 `/open/openapi.json` 匿名返回全部内部接口结构。
- **改动**：`api/dataapi.rs`：`openapi()` 与 `catalog()` 使用相同 API Key 鉴权，并校验 `_catalog` scope；不提供匿名公开开关（默认拒绝匿名）；API Key 仍仅 admin 可签发/修改，`/open*` 访问按 Key 的 `apis` 与 `_catalog` scope 判断（owner 无额外特权）；补测无 Key→401、无 `_catalog`→403、合法 Key→200 且内容不含秘密；文档 `docs/mcp.md`、`docs/deploy-140.59.md` 写清 `/open`、`/open/{name}`、OpenAPI 的权限与只读 DB 账号建议。

### SEC-06 认证加固（P2）
- **改动**：
  - 登录限流：`api/auth.rs` 进程级 `OnceLock<Mutex<HashMap<..>>>`，键 `(TCP 对端 IP, lowercase(trim(username)))`（取 `ConnectInfo<SocketAddr>`，不采信 `X-Forwarded-For`/`X-Real-IP`）；15 分钟窗口连续失败 5 次 → 锁定 15 分钟，第 6 次起 429 + `Retry-After`；成功登录清零；锁定期间失败不延长；DB 错误不计失败；`DATA2X_AUTH=off` 旁路。**边界**：单进程内存限流，重启与多副本不共享，需网关限流补充（报告写明）。
  - 密码策略：新建/改密/管理员重置 ≥12 且 ≤256 字符，拒绝常见弱口令片段、纯重复/1–4 字符周期重复、4 位连续升/降序字母数字、含账号名（≥3 字符）；仅 create_user/update_user(password)/change_password 生效；**存量账号登录不校验**，不锁死。弱口令/短密码返回 400 且不回显口令。
  - Cookie：`HttpOnly`/`SameSite=Lax`/`Path=/` 保持；`Secure` 由 `DATA2X_COOKIE_SECURE=on|1|true` 显式开启（默认 off，`auto` 视为 off）；登录、续期 Cookie 与登出清 Cookie 全部带同一 `Secure` 口径；**不读取 `X-Forwarded-Proto`，不引入 `DATA2X_TRUST_PROXY`**（避免客户端伪造头绕过/误判；HTTPS 反代部署显式设 on）。
  - Session TTL：`clamp_session_hours(h)=clamp(1, 2160)` 同时用于 DB 过期与 Cookie `Max-Age`，消除溢出/不一致；停用/不存在/错误登录统一 401 同文案并做 dummy verify；不记录口令；`user_of` 的 DB 错误→500。
  - 设置文档：`README.md`、`docs/security-auth-hardening.md` 写 `DATA2X_AUTH=off` 风险与生产禁用建议。
- **验收**：连续失败触发 429 且 Retry-After；不同账号/IP 键隔离；成功登录清零；弱密码 400、12+ 通过、存量登录不受影响；Secure cookie 仅在显式 on 出现；极大 session_hours 被夹到 2160 两边一致；错误响应不枚举账号。

## 3. 文件清单（预计 / 实际写入）

- 新增：`crates/data2x-server/src/internal_auth.rs`、`crates/data2x-server/src/api/policy.rs`、`docs/audit/DATA2X_REMEDIATION_PLAN.md`、`docs/audit/DATA2X_REMEDIATION_REPORT.md`、`docs/security-rbac.md`、`docs/security-auth-hardening.md`（由 auth 负责人落盘）。
- 修改（按负责人）：
  - lead：`crates/data2x-server/src/{lib.rs,state.rs,boot.rs,api/internal.rs,api/health.rs,ddl.rs}`、`engine/source.rs`（仅 lint）、`README.md`、`docker-compose.yml`、`docker-compose.split.yml`、`docker/quadlet/*`、`scripts/dev.ps1|env.ps1`、审计计划/报告。
  - SEC-02/03/06：`api/{auth.rs,mod.rs,perms.rs,metrics.rs,mv.rs,probe.rs?,system.rs,overview.rs}`、`auth.rs`、`authz.rs`、`api/policy.rs`、`docs/security-*.md`。
  - SEC-05：`api/dataapi.rs`、`api/mcp.rs`、`docs/mcp.md`、`docs/deploy-140.59.md`。
  - DATA-02：`api/jobs.rs`（必要时 `db.rs`）。
  - DATA-01/SEC-04：`engine/{spool.rs,native.rs,runner.rs,doris.rs}`、`api/connections.rs`、`api/probe.rs`（3 处构造）、`meta/mod.rs`、`db.rs`、`crates/data2x-server/Cargo.toml`、`Cargo.lock`、`web/src/views/Connections.vue`、`web/src/api.ts`、`docs/native-engine.md`、`docs/spool-recovery.md`。
  - 并行约定：README 由 lead 统一合入；`api/probe.rs` 只由 engine 负责人做机械改动；`Cargo.lock` 只由 engine 负责人改。

## 4. 执行顺序与阶段门（本次实际节奏）

1. **Stage A**：复核 8 项问题、枚举 133 路由、查清 `ensure_columns` 幂等迁移/前端位置/测试基线；计划落盘（本文件）。
2. **Stage B（P0）**：SEC-01（lead，已完成代码+测试待汇总）→ SEC-02（auth 负责人）→ SEC-03（auth 负责人，与 SEC-02 同一策略表/权限来源）。
3. **Stage C（P1）**：DATA-01（engine 负责人）→ DATA-02（jobs 负责人）→ SEC-04（engine 负责人）；并列推进以缩短墙钟时间，文件互不重叠。
4. **Stage D（P2）**：SEC-05（dataapi 负责人）、SEC-06（auth 负责人）；全员完成后 lead 集成。
5. **Stage E**：全量 `fmt/check/test/clippy/diff --check`、前端 build、安全矩阵/数据一致性回归、残留 `d2x-dev-token`/日志凭据扫描、migration 升级/回滚核对、报告落盘、commit/push。

**依赖关系**：SEC-01 的 `Settings::from_env -> Result` 签名变化影响所有 `Settings::from_env()` 调用方（已确认仅 `boot.rs`；测试字面量不受影响）。SEC-02 的 `user_of -> ApiResult` 影响 `probe/system/perms/overview` 等调用方（auth 负责人统一适配）。`api/probe.rs` 由 engine 负责人先完成 3 处机械改动；auth 负责人不在其中改语义。`db.rs` 的 migration 列由 engine 负责人追加（24→28），其它人不得并发改该文件。`state.rs`、`boot.rs` 由 lead 独占修改（auth 获准 `boot.rs` 仅一行 `ConnectInfo`，需在 lead 改完后应用；实际以最终 diff 复核）。

## 5. 测试与回归计划

### 5.1 必跑命令（全部记录实际退出码/通过数）
```bash
cargo fmt --all -- --check
cargo check --workspace --locked
cargo test --workspace --locked          # TMP/TEMP/TMPDIR 指向工作区内可写目录
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
git diff --check
cd web && npm run build                  # 前端有改动时；同时记录 package.json 的 scripts
```
另：`node .logic-map/audit-runner.mjs verify --task-id <id>` 与最终 `git status`（确保无临时 db/log/密钥/私钥误提交）。

### 5.2 安全回归矩阵（测试必须覆盖身份 × 路由组）
| 身份 | 期望 |
|---|---|
| 无 session / 无 API Key | 需会话的 `/api/*` → 401；`/open*` → 401；`/mcp` → 401；`/internal/*`（除 health）→ 401 |
| viewer | 管理写接口 403；不能签发/修改 Key；不能试跑 SQL；不能触发同步；只能读有权限的表/指标 |
| editor | 仅明确列出的读取 + 任务写；不能访问 admin 专属（连接写、密钥、用户、探测、指标写、mv 写） |
| admin | 现有管理流程正常 |
| 无效/过期/禁用 API Key | `/open`、`/mcp` 正确拒绝 |
| 只读 MCP Key | 只允许读工具，写工具拒绝 |
| `mcp:write` Key | 允许既定写工具，但只能 admin 创建/授权 |
| 未知 `/api/*` 路径 | 401（未登录）或 403（已登录但未登记），fail-closed |

### 5.3 数据一致性回归
- Spool：同连接同定义断点续传；源/目标端点/库/用户/表/列映射变化旧 spool 失效重读；旧签名清理。
- 任务：保存各步失败完整回滚（主表+子表前后一致）；三字段校验/重复/非法名 400；既有 jobs 行为回归。
- Doris：HTTP mock 307→允许 BE 成功且头/body/Expect/label/错误行 URL 正确；未允许 host 零连接零 Authorization；HTTPS 受信成功、不可信/过期/主机名不匹配失败；默认 HTTPS 不降级；重试语义。
- 原有 HANA/MySQL 类型转换、CSV 编码、二进制 HEX、CESU-8、NULL、列映射测试继续通过。

## 6. 与任务书口径的差异 / 显式例外（须在最终报告重申）

1. **SEC-04 Location userinfo（兼容例外）**：任务书第 4 条要求「禁止 userinfo」。实测 Doris 真实 307 Location 形如 `http://root:@192.168.x.x:8040/api/{db}/{table}/_stream_load`（username 为配置用户、password 为空）。实现采用：**仅当 userinfo 的 username == 配置的 Doris 用户名且 password 为空**时，解析后**完全剥离并忽略**该 userinfo（绝不转发、绝不入日志）；其它任何 userinfo（不同用户名、非空密码、非法编码）一律 fail-closed。理由：严格拒绝所有 userinfo 会让真实 Doris 同步整体不可用；剥离后凭据仍只发往经 FE/BE 校验的 host:port，且 PUT URL 由本地按 scheme/host/port 重建，Location 的 path/query 不生效。测试覆盖「同用户空密码→成功且目标无 Authorization 之外无 userinfo」「不同用户/非空密码→拒绝且零连接」。
2. **SEC-04 旧 HTTP 连接升级**：新增列默认 `doris_scheme='https'`、`doris_tls_verify=1`；旧库连接升级后默认按 HTTPS 校验连接（不会继续明文发送凭据），若目标 Doris 尚未开 TLS，管理员需在连接配置显式改为 `http`（界面有醒目明文告警）或配置 Doris TLS/自定义 CA。这是有意的安全默认值，不保留默认明文兼容；升级说明写入 README 与部署文档。
3. **SEC-06 登录限流边界**：采用进程内 `OnceLock` 限流（满足「单机多进程部署需考虑/说明边界」的报告要求，但**多实例/多进程不共享状态**；生产多副本应在网关/WAF 加限流）。未引入 Redis 等新依赖；报告「尚存风险」明确列出。**Cookie 无自动/反代感知**：最终实现不引入 `DATA2X_TRUST_PROXY`，避免采信可伪造的 `X-Forwarded-Proto`；`DATA2X_COOKIE_SECURE` 仅显式开关，HTTPS 部署需运维设为 `on`（文档写明）。
4. **SEC-06 密码策略**：≥12 字符策略仅用于新建账号/改密；存量账号登录不强制改密、不锁死（符合「已有账号兼容策略」）。不接入外部泄露口令库（离线、无外部服务）；以常见弱口令表+模式检测替代。
5. **SEC-05 公开策略**：默认不公开 OpenAPI；不新增「显式公开」环境变量（任务书要求默认建议不公开；如需公开可后续评审加显式开关，本报告列为可选项）。`/open/{name}` 与 `/mcp` 保持原 API Key 语义，只修正 `/open/openapi.json` 与 `_catalog` scope 一致性；空 `apis` 的旧语义是「全部允许」而非通配/非通配，保持不变，并在文档中标注为高风险遗留配置、仅 admin 可签发、需审计；`*` 只对 `/mcp` 通配，不覆盖 `/open*`。
6. **范围外/不动项**：不更换密码哈希算法（保持既有 PBKDF2/哈希实现）；不把 `/mcp` 改成 session-only；不修改 `/metrics` 匿名抓取策略（仅报告）；不改变 `DATA2X_AUTH=off` 的显式开发旁路（仅文档警示）；不重构 reader/uploader 架构；不处理 `notify.rs` 的既有业务语义（仅纳入路由策略表并测试）；不触及生产环境（本任务默认禁止；仓库外的根目录 `data/` 本地运行库可能被测试临时使用，均在副本/临时目录）。
7. 任务书 Stage A「计划后停止等待审阅」：因用户 m00413 明确要求整改并测试后同步 GitHub，本次按用户直接指示继续执行，不单独停在阶段 A；计划仍先行落盘供审阅与追溯。

## 7. 风险与回滚

| 风险 | 缓解 / 回滚 |
|---|---|
| 生产升级后未设 `DATA2X_INTERNAL_TOKEN` 无法启动 | 预期 fail-closed；部署文档给出 `openssl rand -hex 32` 与 compose/quadlet 注入；本地开发设 `DATA2X_DEV_MODE=1` 或显式配置；回滚即回退版本并恢复旧环境变量（不推荐） |
| RBAC 过严导致既有 viewer/editor 工作流 403 | 报告附完整矩阵与旧行为对照；测试覆盖既有 admin 流程；回滚为 revert 本次提交（恢复旧 guard）；不提供临时 `DATA2X_AUTH=off` 作为修复手段 |
| 旧 HTTP Doris 连接升级后失败 | 升级说明 + UI 显式 HTTP（告警）或配 TLS/CA；回滚旧版；不默认降级明文 |
| userinfo 例外被质疑 | 见第 6.1 的安全论证与覆盖测试；如需绝对严格可改回 fail-closed（代价：真实 Doris 不可用） |
| Spool 签名升级导致首次重读/旧断点丢失 | 旧签名目录清理并重读是预期；文档说明；回滚旧版会重新使用旧目录（不推荐，旧目录已被清理） |
| SQLite 加列迁移失败/旧库 | `ensure_columns` 幂等 `ALTER TABLE ADD COLUMN`（只增不删、默认值回填）；升级前备份 `data2x.db`；回滚方案：旧版本忽略新列可直接启动（列可保留），或从备份恢复 |
| 事务改造改变错误语义 | 保持既有 HTTP 状态/文案与幂等契约；新增校验只在任务书点名项；测试覆盖回滚与 400 场景；回滚 revert jobs.rs |
| 登录限流拖慢/误锁 | 键粒度 TCP 对端 IP+规范化账号；窗口/锁定各 15min、5 次阈值；429 带 Retry-After；成功登录清零；生产多实例风险在报告明示 |
| 并行改动编译冲突 | 文件范围互斥；lead 集成时统一 fmt/check/test/clippy；冲突以最终 diff 复核 |
| 历史提交含敏感默认值（`d2x-dev-token`、admin/admin 文档） | 本次只清理当前代码/文档中的默认值；git 历史不改写（避免 force-push）；报告列为残留提醒 |

## 8. 完成定义核对（最终报告逐项给证据）

- [x] SEC-01 无固定默认令牌，缺失/弱配置 fail-closed（`internal_auth.rs` + 10 个启动测试 + 内部端点测试；见报告 §1）
- [x] SEC-02 全路由经核实授权；普通用户无管理能力；不能创建/扩大 MCP 写 Key（177 条策略 + 三角色矩阵 + dataapi 14 测试；见报告 §2）
- [x] SEC-03 `test_run`/`try_run` 仅 admin 且权限读取失败 fail-closed；表级授权/脱敏回归通过（metrics 9 条 + dataapi 14 条；见报告 §3）
- [x] DATA-01 源/目标连接身份变化使旧 Spool 失效（SHA-256 v2 签名/目录；9 条新测试 + 既有 spool 测试；见报告 §4）
- [x] DATA-02 任务主记录与表清单事务原子（jobs +1167/−45；12 条 jobs 事务/校验测试 + 全量 252 lib；见报告 §5）
- [x] SEC-04 Doris HTTPS 证书校验 + 重定向不泄露凭据（doris.rs 12 测试、rustls、migration 4 列、前端构建；见报告 §6）
- [x] SEC-05 OpenAPI 公开策略明确且有测试（无匿名；`_catalog` 或遗留空 apis；`*` 不覆盖 `/open*`；见报告 §7）
- [x] SEC-06 登录限流、密码策略、Cookie 加固完成/边界写明（limiter 15min/5 次、密码 12–256、Cookie Secure 显式；见报告 §8）
- [x] 相关测试通过；未执行项如实记录；无无关重构；报告与部署/migration 文档完成
- [x] `cargo fmt --check` exit 0；`cargo check --workspace --locked` exit 0；`cargo test --workspace --locked` exit 0（252+6×0+4=256 passed, 0 failed）；`cargo clippy --workspace --all-targets --all-features --locked -- -D warnings` exit 0；`git diff --check` exit 0（`.gitattributes` 放行既有 CRLF 后）；`web npm run build` exit 0

---

## 9. 第二轮复审整改记录（2026-12-15 晚，用户复审后追加）

> 用户复审首轮交付后提出 6 项问题（指标连接级脱敏 P1、Data API 只读边界 P1、初始管理员口令 P2、API Key 生命周期审计 P2、生产 Cookie Secure 默认 P2、任务分组子任务 ID 校验 P2），并明确「继续，改完后同步到 GitHub」。范围与证据以 `DATA2X_REMEDIATION_REPORT.md` §9 为准；下列为计划层面的记录与勾选。

### 9.1 方案与落点

1. **指标连接级脱敏**：`api/metrics.rs` 新增 `doris_conn_id()`（`SELECT id FROM conn WHERE kind='doris' ORDER BY id LIMIT 1`）；`list`/`query_metric`/`generate_sql`/`preview` 共用同一 `conn_id` 调 `ensure_table_read`/`masks_for_metric`；mask 读取失败 500 且不执行查询；admin 不查 mask；不新增 schema，多 Doris 连接仍是已知边界。
2. **Data API 只读边界**：首版只加 `data_readonly` 标记，内部复审判为 BLOCKER（`conn_for` 仍取主账号 → 自证式标记）；最终改为 **专属只读凭据**：`conn.data_ro_username`/`conn.data_ro_password`（加密、只写不回显、`has_data_ro_password`），`data_readonly` 为启用开关；`conn_for` 只返回只读账号配置，`load_cfg`/同步任务仍用主账号；每次执行前用只读账号执行 `SHOW GRANTS`，白名单 `SELECT`/`SELECT_PRIV`/`SHOW VIEW`/`SHOW DATABASES`/`USAGE`/`USAGE_PRIV`，任何写/管理/`WITH GRANT OPTION`/角色/未知授权/解析失败一律拒绝（fail-closed）；`sql_readonly` 前缀校验保留。非 SQL AST 沙箱，未连真实 MySQL/Doris 验证 `SHOW GRANTS` 输出。
3. **初始管理员口令**：`validate_initial_admin_password`（`ensure_admin`/`ensure_admin_with_password`）先 trim 再走 `validate_new_password`；弱值返回错误使启动失败且不写 `app_user`；`INSERT ... ON CONFLICT(username) DO NOTHING` 并发幂等，未入库的随机口令不打印。
4. **API Key 生命周期审计**：`db.rs` 新增 `api_key_audit` 表+3 索引；创建/更新（含启停、scope、配额、限速、有效期、名称）/删除在同一 SQLite 事务写审计；记录 actor_id/actor、operation、key_id/key_name、old/new_scope、old/new_enabled、`old_meta`/`new_meta`（name/apis/enabled/per_minute/qps/quota_per_day/expires_at）；不存明文 Key/prefix/hash；`GET /api/keys/audit?key_id=&limit=` 仅 admin，`key_id` 非整数 400；`policy.rs` 178 条（Admin 141）；DataApi.vue 审计入口。
5. **Cookie Secure**：生产 `docker-compose.yml`/`docker-compose.split.yml` 默认 `${DATA2X_COOKIE_SECURE:-on}`，quadlet control 显式 `on`；`boot::insecure_cookie_warning` 仅在 `all`/`control` 且 auth on、非 dev、未开 Secure 时 WARN；新增 `docker-compose.dev.yml`/`docker-compose.split.dev.yml`（仅 localhost + `DATA2X_DEV_MODE=1` + Cookie Secure off，禁止生产叠加）；裸二进制默认仍 off。
6. **任务分组 ID 校验**：`api/jobs.rs::assign_children` 预取全量任务/用户归属，校验 ID 正整数、存在、同作用域、去重、自引用、禁止子任务嵌套（含新建组的成员）；`create`/`update`/`create_group`/`set_children` 全路径校验；不改事务原子性。

### 9.2 第二轮完成定义核对

- [x] 第二轮①指标连接级脱敏/列掩码：`metrics` 8 条通过（连接级权限/掩码/跨连接隔离/兼容 conn 0）
- [x] 第二轮②Data API 只读边界：专属只读凭据 + `SHOW GRANTS` 白名单；`dataapi` 18 条通过（含 parser 正反例）；残余边界见报告 §7
- [x] 第二轮③初始管理员强口令：`auth::tests` 35 条通过（含弱值拒绝不落库、trim、并发幂等）
- [x] 第二轮④API Key 生命周期审计：`api_key_audit`+`old_meta`/`new_meta`+`GET /api/keys/audit`（Admin）；`dataapi` 审计用例通过；`policy` 5 条对账 178 条
- [x] 第二轮⑤生产 Cookie Secure：compose/split/quadlet/dev compose；`boot` 1 条（角色过滤）；README/部署/安全文档同步
- [x] 第二轮⑥任务分组全量 ID 校验：`jobs` 12 条（含自引用/不存在/重复/非法/嵌套/`create_group`）
- [x] 内部复审 BLOCKER / SHOULD-FIX / NIT 全部收口（见报告 §9 第 7 项）
- [x] 全量 `cargo test --workspace --locked`：lib **261 passed** + `tests/sec01_startup.rs` **4 passed** = **265 passed / 0 failed / 0 ignored**（第二轮收口后重新实测；`round2_final2_test.log`）
- [x] `cargo fmt --check`、`cargo check --workspace --locked`、`cargo clippy --workspace --all-targets --all-features --locked -- -D warnings`、`web npm run build`、`git diff --check` 全部 exit 0（第二轮收口后复跑；报告 §1）
- [x] 文档同步：README、`docs/security-rbac.md`、`docs/security-auth-hardening.md`、`docs/deploy-140.59.md`、本计划、整改报告
- [x] 提交并推送 GitHub `main`（用户明确要求；SHA 见交付消息）

### 9.3 变更文件（第二轮新增/修改，相对首轮提交 09987c2）

`api/metrics.rs`、`api/dataapi.rs`、`api/connections.rs`、`db.rs`、`auth.rs`、`boot.rs`、`api/jobs.rs`、`api/policy.rs`、`docker-compose.yml`、`docker-compose.split.yml`、`docker/quadlet/d2x-control.container`、`docker-compose.dev.yml`（新）、`docker-compose.split.dev.yml`（新）、`web/src/api.ts`、`web/src/views/Connections.vue`、`web/src/views/DataApi.vue`、`README.md`、`docs/security-rbac.md`、`docs/security-auth-hardening.md`、`docs/deploy-140.59.md`、`docs/audit/DATA2X_REMEDIATION_PLAN.md`、`docs/audit/DATA2X_REMEDIATION_REPORT.md`。

**边界重申**：未连接任何真实生产环境/真实 MySQL/Doris；`SHOW GRANTS` 解析仅以单元测试文本 fixture 验证；真实账号权限仍须按 `docs/deploy-140.59.md` 配置并核对。详见报告 §7。

---

## 10. 第三轮复审整改记录（2026-12-15 晚，用户复审后追加）

> 用户第三轮复审确认第二轮 6 项代码层面通过，新增 **1 项 P1：Data API 缓存数据串用与旧权限残留**，要求「继续修改再推送到 GitHub」，并建议下一轮不要继续扩大范围、集中修缓存身份/失效/权限撤销一致性。范围与证据以 `DATA2X_REMEDIATION_REPORT.md` §10 为准；下列为计划层面的记录与勾选。

### 10.1 方案与落点

1. **缓存身份结构化**：`cache_key` 不再手工拼接 `id|k=v;...`，改为 `v2:` + `SHA-256`（结构化 JSON）：接口 `id`/`name`/`updated_at`/SQL/参数 schema/`method`/`max_rows`/`timeout_secs`/`cache_secs`；显式 `conn_id`、实际解析出的只读连接 id、整行 `conn` 配置摘要（含 `data_readonly` 与只读凭据密文）；当前 `SHOW GRANTS` 行的规范化摘要；`BTreeMap<String, Vec<String>>` 形式的完整参数。参数中的 `= ; ,`、多值边界、空值/未传、键顺序差异均不再导致碰撞或误命中。
2. **权限变化失效（fail-closed）**：`resolve_conn_for` 每次返回 `ResolvedConn{id,cfg,fingerprint}`；`verified_conn_for` 在缓存查询前先解析当前连接并执行 `SHOW GRANTS` 白名单校验，成功返回 grants 摘要。`invoke` 用两个摘要参与 key；关闭 `data_readonly`/清空凭据 → 400，`SHOW GRANTS` 失败/库不可达 → 按原错误返回，均不会回退到旧缓存；外部 `GRANT`/`REVOKE` 改变摘要 → key 失配重新计算。执行链拆为 `run_api_with_conn`/`run_sql_with_conn`，避免命中/未命中重复校验；`test_run`/`try_run` 继续走同一校验。
3. **边界**：TTL 内**源数据本身**变化仍按 `cache_secs` 刷新（需即时改 `cache_secs=0` 或缩短 TTL）；缓存仍是进程内内存、不跨实例共享；淘汰仍是 4096 上限/过期惰性清理；`SHOW GRANTS` 仍为文本白名单解析，未连真实 MySQL/Doris 验证。未改 DB schema、未改路由/角色矩阵（仍 178 条、Admin 141）。
4. **测试**：`api::dataapi` 新增 4 条缓存回归（原 18 → 22）：分隔符/多值边界/空值/插入顺序碰撞；SQL、`updated_at`、参数 schema、`max_rows`、grants 摘要变化后旧 key 不命中；连接 id、连接配置指纹、显式 `conn_id` 变化后不命中；关闭 `data_readonly` 后旧缓存条目仍在内存但 HTTP 仍 400 且不含旧结果哨兵。

### 10.2 第三轮完成定义核对

- [x] P1 缓存身份结构化（定义 + 连接配置 + 权限摘要 + 结构化参数；`v2:` SHA-256）
- [x] 修改 SQL/定义/连接/只读状态/凭据/外部授权后不返回旧缓存；关闭只读后旧条目仍在内存也拒绝
- [x] 4 类缓存回归测试；`api::dataapi::tests` 22 passed / 0 failed（定向实测）
- [x] 全量 `cargo test --workspace --locked`（lib **265** + `sec01_startup` **4** = **269 passed / 0 failed**）、`fmt --check`、`check`、`clippy -D warnings`、`web npm run build`（vite 95 modules）、`git diff --check` 全部 exit 0（`data/_testtmp/r3/round3_gate.log`；见报告 §1 第三轮实测）
- [x] 文档同步：README（缓存/只读/三个缓存坑）、本计划、整改报告 §10、`docs/deploy-140.59.md` 第三轮上线检查
- [x] 逻辑关系网 `verify --task-id task-003a98` 已验证通过（exit 0，7.19s，已记入 `.logic-map/changelog.md`）；提交并推送 GitHub `main`（用户明确要求；SHA 见交付消息）

### 10.3 变更文件（第三轮，相对第二轮提交 c625747）

`crates/data2x-server/src/api/dataapi.rs`、`README.md`、`docs/audit/DATA2X_REMEDIATION_REPORT.md`、`docs/audit/DATA2X_REMEDIATION_PLAN.md`、`docs/deploy-140.59.md`（另含本轮生成的测试/构建日志在 `data/_testtmp/r3/`，被 `.gitignore` 忽略、未提交）。

**边界重申**：未连接任何真实生产环境/真实 MySQL/Doris；真实 `SHOW GRANTS` 输出与权限语义仍须按 `docs/deploy-140.59.md` 在预发验证；TTL 内数据变化不属于授权失效，需即时数据请关闭缓存。详见报告 §7、§10。

---

## 11. 第四轮一次性集中整改记录（2026-12-15 晚 — 2026-12-16 凌晨，用户新任务）

> 任务书：`DATA2X_一次性完整审计与集中整改任务书.md`（仓库外上级目录）。基线：第三轮提交 `417f20f`。范围：P1-01～P1-10、P2-01～P2-11、P3-01～P3-03。详细根因、实现与边界以 `DATA2X_REMEDIATION_REPORT.md` §11 为准。

### 11.1 方案与落点

1. **运行可靠性（P1-01/02/03/04/07）**：`run` 增 `owner/heartbeat_at/lease_until`，只有执行角色回收**过期租约**；cron 改镜像内 `data2x-scheduler` + entrypoint/Rust 双重 owner 门禁 + `flock`；`.d2xkey` `create_new`→0600→fsync→rename 原子创建；SQLite `schema_migration` + `BEGIN IMMEDIATE` 迁移；资源锁改 SQLite `resource_lease`（真实 `kind://host:port/database` 身份）并 fail-closed。
2. **Data API 边界（P1-05/06、P2-01/02/03）**：连接行一次查询构造 `ResolvedConn` 快照，`verified_conn_for_until` 单请求只解析/校验一次；结果列/字段/响应与缓存条数/单条/总字节上限 + 观测；`Deadline` 覆盖 SHOW GRANTS；invoke 先 `verify_key` 再 scope 再读定义，统一 403；可信代理列表决定是否采信转发头。
3. **认证/建模/health（P1-08/09、P2-04/07）**：`AUTH=off` 仅显式 dev+all+无下游+loopback；不建默认 admin，存量弱 admin 强制重置或拒启；session 仅存 `sha256:` 摘要，清旧明文；dbt 只用 `DATA2X_DBT_*` 或 `data_readonly` 的 `data_ro_*`；health 明细只给 admin/内部令牌。
4. **备份/镜像/部署（P1-10、P2-08/09/10/11）**：备份 manifest + `db_integrity`/`recovery_integrity`；下载 64 KiB 流式 + 字节/并发/超时/审计；Docker 多阶段、`.dockerignore` 排除 `tools/.env/data/web/dist`、runtime 仅 7 个白名单脚本；UID/GID 10001 + dbt/backups 卷分开；seed 目录锁/临时目录原子发布/缺 key fail-closed。
5. **MCP/TLS/发布门禁（P2-05/06、P3-01/02/03）**：MCP batch 条数/体积/并发/超时并逐项计配额；HANA/MySQL TLS 默认 `verify-full`，降级需显式开关并 WARN；CORS 默认同源、显式 allowlist；新增 `.github/workflows/ci.yml`（6 job）、`scripts/e2e/ci_selfcheck.py`、`docs/ci.md`；新增 `scripts/e2e/` 与 `docs/E2E.md`（offline selftest + dry-run）。

### 11.2 完成定义核对

- [x] P1-01 租约：`engine::lease` 5；非执行角色不回收，执行器只收过期；`boot` 7、`engine::scheduler` 2
- [x] P1-02 cron 单实例：entrypoint + Rust 门禁、`flock`、grace；`engine::scheduler` 2；镜像 selftest 124/124
- [x] P1-03 密钥：`crypto` 6（并发初始化、权限、跨进程解密）
- [x] P1-04 迁移：`db` 5（旧库升级、并发首启、busy、失败阻断）
- [x] P1-05 快照：`api::dataapi` 33（含 2 条 P1-05 快照测试）
- [x] P1-06 限额/观测：`api::dataapi` 33（列/字段/响应 + 缓存条数/字节/总字节 + 超限跳过统计）
- [x] P1-07 资源锁：`engine::resource` 3（查询失败不启动、两 executor 只有一个成功、owner 崩溃过期可恢复）
- [x] P1-08 认证开关/弱口令：`auth` 26、`state` 8、`api::auth` 12；auth off 不建号；弱 admin 强制重置或拒启
- [x] P1-09 dbt 专用凭据：`modeling` 9；profiles 仅 all/modeling 创建、0600；拒绝主账号
- [x] P1-10 镜像：clean-context build rc=0（1650s），secret scan 31 PASS/0 FAIL；无 `tools/`/`.env`/`web/dist` 上下文
- [x] P2-01 SHOW GRANTS 超时（Deadline 全链路）
- [x] P2-02 invoke 先鉴权/统一 403
- [x] P2-03 可信代理（`DATA2X_TRUSTED_PROXIES`）
- [x] P2-04 health 明细收敛：`api::health` 4
- [x] P2-05 MCP batch 限额/逐项配额：`api::mcp` 19
- [x] P2-06 TLS 默认 verify-full：`meta::tls` 12、`meta::hana` 7、`meta::mysql` 9
- [x] P2-07 session 摘要存储：`auth` 26（含旧明文清理）
- [x] P2-08 备份 manifest/恢复完整性：`engine::backup` 14（含 1 ignored 手工演练，已单独 exit 0）、`api::system` 9
- [x] P2-09 流式下载限额/并发/超时/审计：`api::system` 9
- [x] P2-10 非 root/卷分离：镜像 `uid=10001`；selftest/scan 验证；`/data` 共享仍为残余边界
- [x] P2-11 Seed 原子导入/锁恢复：selftest 124/124
- [x] P3-01 CORS 收敛：`boot` 7
- [x] P3-02 CI workflow + 离线自检 80/0/0；**GitHub Actions 未实际运行、main 分支保护未配置（平台侧待办，见报告 §11.4/§11.6）**
- [x] P3-03 E2E 脚本/文档 + offline selftest 10/10+10/10 + dry-run exit 0；**真实 DB/拆分部署未执行（不宣称通过）**
- [x] 最终全量 `cargo test --workspace --offline`：**exit 0；lib 381 passed / 0 failed / 1 ignored + `tests/sec01_startup.rs` 4 passed = 385 passed / 0 failed / 1 ignored**（`lead-round4-fulltest3.log`，约 513s）；修复本轮新增 15 条 clippy 后复跑
- [x] `cargo fmt --all -- --check`、`cargo check --workspace --all-targets --offline`、`cargo clippy --workspace --all-targets --all-features --offline -- -D warnings`、`web npm run build`、`git diff --check` 全部 exit 0（`lead-round4-gate2.log`，见报告 §11.5）
- [x] 文档同步：README（第四轮新增变量表）、本计划 §11、整改报告 §11、`docs/deploy-hardening.md`（部署/镜像/seed）、`docs/ci.md`、`docs/E2E.md`、`docs/deploy-140.59.md`、`docs/security-auth-hardening.md`、`docs/security-rbac.md`
- [ ] GitHub Actions 实跑通过、main 分支保护 required checks 生效（仓库平台设置/外部 runner，本地无法完成；不勾选为已完成）
- [ ] 真实 HANA/MySQL/Doris 与拆分 Compose E2E（需用户/运维在隔离环境执行；命令见 `docs/E2E.md`）

### 11.3 第四轮变更文件（相对基线 `417f20f`）

- **新增**：`engine/lease.rs`、`meta/tls.rs`、`.github/workflows/ci.yml`、`docker/cron-run.sh`、`docker/scheduler.py`、`docker/scan-image-secrets.sh`、`docker/selftest_seed.sh`、`scripts/e2e/`、`tools-runtime/`（7 个白名单脚本）、`docs/E2E.md`、`docs/ci.md`、`docs/deploy-hardening.md`。
- **修改**：`crates/data2x-server/src/{boot.rs,db.rs,crypto.rs,auth.rs,state.rs,modeling.rs}`、`crates/data2x-server/src/api/{auth,connections,dataapi,health,mcp,modeling,probe,system}.rs`、`crates/data2x-server/src/engine/{backup,mod,resource,runner,scheduler,source}.rs`、`crates/data2x-server/src/meta/{hana,mysql,mod}.rs`、`Dockerfile`、`.dockerignore`、`Cargo.lock`、`crates/data2x-server/Cargo.toml`、`docker/entrypoint.sh`、`docker/crontab`、`docker-compose*.yml`、`docker/quadlet/*`、`README.md`、`docs/audit/DATA2X_REMEDIATION_REPORT.md`、`docs/audit/DATA2X_REMEDIATION_PLAN.md`、`docs/deploy-140.59.md`、`docs/security-auth-hardening.md`、`docs/security-rbac.md`。
- **未提交产物**：`data/_testtmp/lead-round4-*.log`、`%TEMP%\data2x-build-hardened-3.log`（均被忽略/在系统临时目录）。

**边界重申**：第四轮未连接任何真实生产数据库/主机；未在 GitHub Actions 实跑、未配置分支保护、未跑真实 DB/拆分部署 E2E；最终镜像构建快照为 04:06:32，之后只有 clippy/文档/测试断言清理，未再重建镜像（详见报告 §11.6）。不把本地自检或单测视为真实环境验收。

*计划记录结束。*
