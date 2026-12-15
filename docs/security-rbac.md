# 访问控制与授权（SEC-02 / 任务书 2.1–2.4）

> 状态：已实施（2026-12-15）。适用版本：`data2x-server 0.12.9` 工作树。
> 本文只描述**代码现在真实执行**的规则；所有路由与访问级别以
> `crates/data2x-server/src/api/policy.rs` 的 `ROUTES` 表为唯一事实来源，并由单测与源码
> 双向对账（见文末「回归与维护」）。

> **第四轮增量（2026-12-16）**：以下为第二轮前基线的路由矩阵/授权描述；第四轮变化：
> - **P2-02**：`POST /api/models/{id}/invoke` 等对象级接口统一「先鉴权、后查存在」，未授权与不存在返回相同的 403/404 语义，
>   不泄露对象存在性；`GET /api/system/health` 的详细组件/连接/队列信息仅 admin，匿名/非 admin 只得到最小 `{status}`。
> - **P2-05**：MCP 批量受 `DATA2X_MCP_MAX_BATCH`/`MAX_BODY_BYTES`/`BATCH_CONCURRENCY`/`BATCH_TIMEOUT_MS` 约束，batch 内每项仍独立消耗
>   API Key 配额/QPS，不能借批量绕过限流。
> - **P2-01**：`SHOW GRANTS` 权限不足/连接失败分类映射为 403/502（不再笼统 500）；Data API 只读校验失败 fail-closed。
> - **P3-01**：CORS 默认同源、仅精确匹配 `DATA2X_CORS_ORIGINS`；`DATA2X_CORS_ALLOW_ANY` 仅 DEV_MODE 可用。
> 第四轮未新增对外路由，路由总数仍为 **178** 条（`policy.rs` 单测与源码注册双向对账通过）。
> 详见 [`audit/DATA2X_REMEDIATION_REPORT.md`](./audit/DATA2X_REMEDIATION_REPORT.md) §11 与 [`security-auth-hardening.md`](./security-auth-hardening.md)。

## 1. 结论摘要

- 全局守卫 `api::auth::guard` 不再「只验登录」。它在确认会话后，按
  `(HTTP 方法, axum MatchedPath)` 查显式策略表并判定角色；**未登记的 `/api/*` 路由默认
  拒绝（fail-closed），匿名访问未登记路由也是 403，admin 也不例外**。
- 全仓源码共 **134 处路由注册调用**、展开为 **178 条 `(方法, 路径)`**；策略表 178 条
  一一对应：
  | 访问级别 | 条数 | 含义 |
  | --- | ---: | --- |
  | `Public` | 16 | 不要求会话；各自有公开用途或独立凭据（见 §2.3） |
  | `SelfOnly` | 4 | 任何已登记角色（admin/editor/viewer）都可访问，但 handler 只作用于会话本人 |
  | `Editor` | 14 | 仅 admin、editor；任务/运行元数据的只读 GET |
  | `Member` | 3 | admin/editor/viewer 均可进入 handler，由 handler 按**表级授权**再判定（指标） |
  | `Admin` | 141 | 仅 admin；其余全部写操作、凭据/配置/管理接口（第二轮新增 `GET /api/keys/audit`） |
- 角色**不在**前端或路由前缀里做判断：`editor` 只能走显式白名单；`viewer` 只有个人接口
  与指标入口（需 `perm` 命中）；数据库里出现任何未登记的角色值（如旧数据 `root`）只能
  访问 `Public`，其余一律 403。
- 纵深防御：`/api/metrics` 的写/试算、`/api/mv` 的 4 个变更动作、`/api/system/backup*`
  在 handler 内另有 `require_admin` / `ensure_admin` 第二道闸门；`/api/probe/*` 保持
  handler 内 `require_admin`（由 engine-hardening 维护，本次未改动）。即使将来漏登记
  策略表（会 403 而非放行），敏感 handler 也不会被非管理员调用。

## 2. 角色与能力矩阵

### 2.1 角色定义

| 角色 | 定位 | 通用能力 |
| --- | --- | --- |
| `admin` | 管理员 | 策略表内**全部 178 条**已登记路由；`admin` 不受表级 `perm` 与列脱敏约束 |
| `editor` | 内部可信操作者（只读元数据） | 14 条 Editor 只读元数据 + 3 条 Member 指标入口（表级 `can_read` 默认放行读）+ 4 条 SelfOnly |
| `viewer` | 只读/外部账号 | 4 条 SelfOnly + 3 条 Member 指标入口（**必须** `perm` 命中 read 才可读，写永远不可）+ Public |
| 其它/未登记角色 | 非法或旧数据 | 仅 Public；所有 `/api/*` 的 SelfOnly/Editor/Member/Admin 一律 403 |
| 匿名（无有效会话） | — | 仅 Public；其它已登记 `/api/*` 401；未登记 `/api/*` 403 |

补充：
- `admin` 也是**只能走已登记路由**：不存在「admin 全通绕过策略表」的捷径；未知路由对
  admin 仍是 403（`api::auth::tests::real_routes_enforce_policy_and_hide_st_url_from_non_admin`
  与 `router_role_matrix` 均断言了这一点）。
- 角色每次请求从 DB 的 `app_user.role` 读取（`session_user` 联表查），管理员改角色后
  无需等旧会话过期即生效；账号被停用（`enabled=0`）或会话过期后旧 token 立即失效（401）。
- `editor` 读 `GET /api/overview` 时 `st_url` 字段被抹为空串（内部引擎地址不外泄）；
  统计数字与最近运行保留。`AUTH=off` 时维持旧行为返回，会话查询失败时按最小披露返回空串。
- `/api/metrics` 的 `Member` 三条是本表唯一「进入 handler 后按数据授权再决定」的入口，
  详见 §4。

### 2.2 editor 只读白名单（14 条，精确列举）

| 方法 | 路由 | 说明 |
| --- | --- | --- |
| GET | `/api/jobs` | 任务列表（不含连接凭据） |
| GET | `/api/jobs/{id}` | 任务详情 |
| GET | `/api/jobs/{id}/deps` | 任务依赖 |
| GET | `/api/jobs/{id}/ddl` | 任务 DDL 预览（元数据） |
| GET | `/api/jobs/{id}/precheck` | 运行前预检（只读 GET；`POST` 同名路由仍是 Admin） |
| GET | `/api/job-graph` | 任务图 |
| GET | `/api/runs` | 运行列表 |
| GET | `/api/runs/all` | 全部运行（跨类型） |
| GET | `/api/runs/all/{kind}/{id}` | 某对象的全部运行 |
| GET | `/api/runs/{id}` | 单次运行详情 |
| GET | `/api/overview` | 概览（`st_url` 置空） |
| GET | `/api/chains` | 任务链列表 |
| GET | `/api/chains/{id}` | 任务链详情 |
| GET | `/api/chains/{id}/runs` | 任务链的运行 |

选择依据：只放「任务/运行元数据读取」，且是纯 GET、无副作用、响应里不含凭据/密钥/内部
配置。**特意保持 admin-only** 的相邻接口（不逐一列举全部 141 条，完整表见附录）：

- 凭据与密钥类：`/api/users*`、`/api/perms*`（除 `perms/me`）、`/api/connections*`、
  `/api/keys*`、`/api/dataapis*`（API Key 管理、试用）、`/api/notify/*`（通道配置含
  webhook/密钥、模板）、`/api/system/backup*`（备份下载/触发/删除）。
- 内部/诊断类：`/api/stats/*`、`/api/diag/*`、`/api/probe/*`、`/api/lineage`、
  `/api/catalog*`、`/api/datahealth/*`、`/api/audit*`、`/api/metrics*` 写与试算、
  `/api/mv*`、`/api/modeling/*`、`/api/quality/*`、`/api/reconcile*`、`/api/backfill*`、
  `/api/anomalies*`、`/api/advice/*` 等。
- 所有非 GET 的 `/api/*`（除 `auth/login|logout|password` 与指标查询/post 外）均不在
  editor 白名单内。

> 为什么连 schema / catalog 都不给 editor：它们可被用来枚举库表结构与连接（`catalog`
> 需 `conn_id`，连接信息属敏感配置），且 `catalog/refresh`、`catalog` PUT 有写语义；
> 任务里明确「不确定就保持 admin-only」，因此不开放。editor 若需要看某张表的数据，
> 走管理员为它建好的指标（`Member` + 表级 `can_read`），而不是直接读 catalog。

### 2.3 非 `/api` 路由与 `Public`（16 条）

`Public` 只表示「不要求 session 会话」；是否安全取决于各自机制，**不是**「任何人可读数据」：

| 路由 | 所属机制 |
| --- | --- |
| `POST /api/auth/login` | 登录入口；口令校验 + 统一错误 + 限流（见 `security-auth-hardening.md`） |
| `GET /api/health`、`GET /api/health/deps` | 探活/依赖健康状态（部署巡检用；只含状态与版本/耗时类信息，不含凭据） |
| `/open`、`/open/openapi.json`、`/open/{name}`（GET/POST） | **API Key** 鉴权（`Authorization: Bearer <key>` 或 `X-API-Key`），`/open` 与 `/open/openapi.json` 需含 `_catalog` scope；由 dataapi 模块自行校验，不走 session |
| `/mcp`（GET/POST） | **API Key**（`api_key` 表：Bearer / `X-API-Key`）；`AUTH=off` 时按本地模式放行 |
| `/internal/health`、`/internal/notify/{chain,run}`、`/internal/sync/{group,start,status}` | **内部令牌**：`x-d2x-token` 或 `Authorization: Bearer <DATA2X_INTERNAL_TOKEN>`，常数时间比较；缺失/错误 401 |
| `/metrics` | Prometheus 抓取端点，**匿名**（运维监控约定；只暴露计数/耗时类指标，不含凭据与 SQL 文本） |
| 静态资源（前端 `web/dist` fallback） | 匿名；`/api/*` 以外的未匹配路径回落到静态服务 |
| `GET /internal/*` 之外的非 `/api` 路由（如 `/internal/...` 未列出者） | 不经过 session 守卫；由各自 handler 处理（未登记不会进入策略表） |

说明：
- 当前源码**不存在** `/api/internal/*` 路由；若未来新增，必须登记进 `ROUTES` 并标
  `Public` 且 handler 自带内部令牌校验，否则守卫默认 403（fail-closed）。
- 非 `/api` 的未知路径不经过 `/api/*` 判定（静态 fallback 或 404）；策略表中仅登记实际
  存在的 13 条非 `/api` 路由（6 条 `/internal/*`、2 条 `/mcp`、`/metrics`、4 条 `/open*`），
  其余非 `/api` 行若出现在表里必须是 Public（单测强制）。
- 任何 `/api/*` 路由都不会命中静态 fallback；未登记即 403。

## 3. 集中授权实现（`api/policy.rs` + `api/auth.rs`）

### 3.1 判定纯函数

```rust
pub enum Access { Public, SelfOnly, Editor, Member, Admin }
pub fn classify(method: &Method, matched_path: &str) -> Option<Access>; // 表里没有 → None
pub fn allows(access: Access, role: &str) -> bool;
```

- `classify` 精确匹配 `ROUTES` 的 `(方法, MatchedPath)`，**不做前缀/通配推断**，不规范化
  大小写、尾斜杠或 `..`。axum 的 `MatchedPath` 是注册 pattern（如 `/api/jobs/{id}`），
  对 `/api/jobs/123` 给出 `/api/jobs/{id}`；`/api/jobs/123/`（尾斜杠）或
  `/api/jobs/%31%32%33` 若被 axum 匹配到同一 pattern，则仍以 pattern 判定（授权粒度与
  路由参数无关）；未能匹配任何路由的请求根本不会进入受保护的 handler，由 axum 404/405
  或（对 `/api/*`）守卫按「无 MatchedPath → 403」处理。
- `allows`：`Public` → true；`Admin` → `role == "admin"`；`Editor` → admin/editor；
  `Member`/`SelfOnly` → admin/editor/viewer；其它角色一律 false。
- 未知 `Access`/空角色不存在默认放行分支（测试 `role_matrix_is_closed`）。

### 3.2 全局守卫 `api::auth::guard`

`boot::serve` 在所有进程（单体 `api::routes()` 与拆分的 `routes_*_svc()`）统一挂载一次：

```rust
let app = app
    .layer(TraceLayer::new_for_http())
    .layer(cors)
    .layer(axum::middleware::from_fn_with_state(state.clone(), crate::api::auth::guard))
    .with_state(state);
```

`guard` 是 `Router::layer` 全局层，运行在路由匹配之后，因此 `MatchedPath` 可用（已由
`api::auth::tests::router_role_matrix` 与真实路由测试验证；不需要 `OriginalUri` 回退）。

按顺序执行（每一步失败都**不放行**）：

1. `cfg.auth_on == false` → 直接放行（本地/内网旁路，风险见 §7）。
2. 路径不以 `/api/` 开头 → 放行（交给各自的 API Key/内部令牌/静态服务）。
3. 取 `MatchedPath`；缺失 → **403** `{"error":"接口未在访问策略中登记，已拒绝"}`。
4. `classify(method, matched)`：`None` → 同上 **403**（先于认证判定，避免对未知路由做
   有副作用的会话查询，也不向匿名者泄露路由是否存在）。
5. `Public` → 放行（不查会话；登录/探活不需 token）。
6. `user_of(state, headers)`（Bearer 或 `d2x_session` Cookie）：
   - `Ok(Some(user))` → `allows(access, &user.role)`：true 继续；false **403**
     `{"error":"当前账号无权访问该接口"}`（记 warn 日志：用户、角色、方法、路径）。
   - `Ok(None)` → **401** `{"error":"未登录或会话已过期，请重新登录"}`。
   - `Err(db_err)` → 记 error 日志 → **500** `{"error":"会话校验失败，请稍后重试"}`；
     **不会**把 DB 故障当作「未登录」后的另一种放行路径，也不会误报成 403。

`AUTH=off` 时「未登记路由也放行」是既有本地语义（与旧守卫一致，测试
`auth_off_bypasses_guard_and_role_checks` 有断言）；`AUTH=on` 时未登记一律 403。

### 3.3 纵深防御清单

| 位置 | 机制 | 行为 |
| --- | --- | --- |
| `api/metrics.rs`：`POST /api/metrics`、`PUT/DELETE /api/metrics/{id}`、`POST /api/metrics/preview` | 策略表 Admin + handler 首行 `require_admin` | 非 admin 403；会话失败 500 |
| `api/metrics.rs`：`query_metric`、`generate_sql`、`list` | 策略表 Member + handler 内 `session_user_maybe` + `ensure_table_read` + 脱敏 | 见 §4 |
| `api/mv.rs`：`pause`、`refresh`、`resume`、`schedule` | 策略表 Admin + `check_writable`（已从「只拒 viewer」改为 `require_admin`） | editor 也不能改 Doris 侧对象；401/403/500 语义同 `require_admin` |
| `api/system.rs`：`POST /api/system/backup` 等 | 策略表 Admin + `ensure_admin` | 未登录 401「未登录或会话已过期」；非 admin 403「只有管理员能备份」；会话查询失败 500；`AUTH=off` 放行 |
| `api/perms.rs` | 策略表（`/api/perms` GET、`/api/perms/{user_id}` PUT 为 Admin；`/api/perms/me` 为 SelfOnly）+ `need_admin` | `current()` 现区分 DB 错（500）与未登录（401）；`/api/perms/me` 只返回本人权限（`perms/me` 先于 `{user_id}` 匹配） |
| `api/probe.rs` | 6 个 handler 的 `require_admin`（engine-hardening 范围，本次未改动）+ 策略表 6 条 Admin | 非 admin 403（纵深保持） |
| 其它 Admin 路由（jobs 写、users、connections、keys、dataapis、notify、stats、diag、catalog 写、modeling 写、quality 写、backfill、reconcile、anomalies/scan、advice 等） | 策略表 Admin；其中 dataapi 的 handler 首行另有 `require_admin`（dataapi-security 维护） | 统一策略层拦截；handler 级检查为额外保险 |

`api/mv.rs` 的 `check_writable` 之前只拒绝 `viewer`，意味着 `editor` 可变更物化视图；按
任务书 2.2/2.3「物化视图变更仅 admin」已收紧为 `require_admin`（AUTH=off 仍放行）。
`/api/mv` 的所有 GET 也只读且为 Admin（含内部调度/任务信息）。

## 4. 指标（`/api/metrics`）的表级授权、列脱敏与写权限（任务书 2.4）

现状入口与最终行为：

| 操作 | 路由 | 策略级别 | handler 内实际规则 |
| --- | --- | --- | --- |
| 列表 | `GET /api/metrics` | Member | `session_user_maybe`：匿名 401（AUTH=on）；admin/editor 返回全部指标；**viewer 逐条按 `can_read(user, model 的表)` 过滤**；未登记角色 403。AUTH=off 无会话时返回全部（本地语义） |
| 指标 SQL | `GET /api/metrics/{id}/sql` | Member | 先载入指标 → 校验 → 解析 `model` → `ensure_table_read` → 生成 SQL。**必须通过与该表查询相同的读权限**（admin 放行；editor 默认可读；viewer 需 `perm` 命中 read）；任何未授权 viewer 403，不能借「只生成不执行」探测表名/口径 |
| 查询 | `POST /api/metrics/{id}/query` | Member | 同上 `ensure_table_read` → **先取列脱敏配置** → 拼 SQL → `run_query` → `mask_rows`。授权失败 403；`column_mask` 读取失败 **500 且绝不执行 SQL**（fail-closed）；admin 不查 `perm`、不套 `column_mask` |
| 新建/更新/删除 | `POST /api/metrics`、`PUT/DELETE /api/metrics/{id}` | Admin | 策略层 403 + handler `require_admin` 第二道 |
| 试算（不落库执行 SQL） | `POST /api/metrics/preview` | Admin | 策略层 403 + handler `require_admin`；editor 不能再借试算接口读任意表/探 SQL |

判定细节（`authz.rs`）：
- `can_read`：admin 恒真；editor 默认真（内部可信角色，读不需要逐表授权）；viewer **只有**
  `perm` 中存在匹配的 `read` 授权才真；角色未知恒假。`perm` 查询 DB 失败 → 记日志并返回
  false（fail-closed）。
- `can_write`：当前 HTTP 层没有任何非 admin 写入口调用它（写操作已按任务书收紧为
  admin-only），保留为未来「显式授权写」的语义实现；不要因为「存在 can_write」就认为
  editor 可以写 Doris 表。
- 列脱敏 `masks_for` 由 `Result<HashMap<...>, anyhow::Error>` 返回（原实现
  `unwrap_or_default` 会在配置表读失败时返回空映射 = 静默不脱敏，属 fail-open，已修）。
  `query_metric` 对非 admin 先 `masks_for(...).await`，`Err` → 500
  「读取列脱敏配置失败，已拒绝本次查询」并记 error 日志；`column_mask` 为空是合法配置
  （表示该表未配置脱敏列），与「读不到配置」严格区分。
- 脱敏只作用于查询结果集（`mask_rows`）；`/sql` 只返回 SQL 文本，不含行数据；但 SQL
  文本本身可能暴露表名/列名/过滤条件，所以同样要求表级读权限。
- editor 在指标入口的读权限：`can_read` 对 editor 默认放行，故 editor 能查询/生成
  **已存在指标**对应的表（包括未被 `perm` 显式授予的表）。这是任务书 2.1 的显式选择
  （editor 默认只读、写必须显式授权）与 2.4 的一致口径；如未来要求 editor 也逐表授权，
  只需在 `authz::role_allows` 调整并补测试，不要在 metrics.rs 另写一份。
- viewer 对指标入口的访问：`GET /api/metrics` 即使无任何 `perm` 也返回 200 + 空列表
  （入口可进，数据被过滤）；对单个指标的 `sql`/`query` 在查库前 403。
- **第二轮复审补充（连接级）**：指标现在只绑定 **一条** Doris 连接：`doris_conn_id` 取
  `SELECT id FROM conn WHERE kind='doris' ORDER BY id LIMIT 1`（`api/metrics.rs:429-434`）；
  `list` / `query` / `generate_sql` / `preview` 共用同一解析结果。表级授权 `ensure_table_read`
  与列脱敏 `masks_for_metric` 都带 `conn_id` 查询（`authz.rs` 的全局 `conn_id=0 OR conn_id=?`
  语义保留）；`query_metric` 用同一 `conn_id` 再 `load_cfg` 执行，不再出现「鉴权用 id=0、
  执行用默认 Doris」的跨连接错配。admin 仍跳过表级校验与脱敏；多 Doris 连接时其他连接上的
  指标不会自动映射到对应连接，这是已知边界（见整改报告 §7）。

## 5. 关键行为变更清单（相对整改前）

1. `api/auth.rs::guard`：从「只验登录/白名单，仅 probe 提前挡 viewer」改为「认证 + 策略表角色
   授权 + 未登记默认 403 + DB 错误 500 不放行」；`AUTH=off` 保持全放行；`/open*`、`/mcp`、
   `/internal/*`、`/metrics` 不再走 session。
2. 新增 `api/policy.rs`（178 条显式表 + `classify`/`allows` + 5 个单测含源码对账；
   第二轮新增 `GET /api/keys/audit` 为 Admin）。
3. `api/auth.rs`：`user_of` 返回 `anyhow::Result<Option<User>>`；`require_admin` 改走统一
   `current_user`（401/403/500）；`/api/auth/*` 与 `/api/users*` 全部复用它。
4. `api/overview.rs`：非 admin 的 `st_url` 置空。
5. `api/metrics.rs`：list 对 viewer 过滤；`/sql` 与 query 共用表级授权；query 先取脱敏配置
   且 `masks_for` 失败即 500；create/update/delete/preview 加 `require_admin`；新增端到端测试。
6. `api/mv.rs::check_writable` → `require_admin`（editor 不再能改物化视图）。
7. `api/system.rs::ensure_admin`：DB 错 500，不再把 `user_of` 错误压成 401；保留备份专用文案。
8. `api/perms.rs::current`：DB 错 500，未登录 401。
9. `boot.rs::serve`：`into_make_service_with_connect_info::<SocketAddr>()`，供登录限流取
   TCP 对端 IP（不读 `X-Forwarded-For`）。
10. `auth.rs` / `authz.rs`：见 `security-auth-hardening.md`；`masks_for` 失败不再静默空映射。

## 6. 残余风险与边界（须知晓）

- **`DATA2X_AUTH=off` 等于匿名管理员**：守卫整体旁路，策略表不生效；`require_admin` 也按
  「认证关闭即管理员」放行。只可用于本机开发/隔离内网联调；生产、可被不可信网络或
  共享内网访问的部署必须保持 `on`。关闭时 `/api/users` 创建/改密等 handler 仍有自身逻辑，
  不能把「off 下能调通」当成权限验证。
- **CORS 为 `Any`**（`boot.rs` 既有配置，本次未改）：任意 Origin 可发起跨域请求并读响应。
  会话同时支持 `Authorization: Bearer`（登录响应体里有 token）与 `Cookie`（`SameSite=Lax`）。
  若 token 被前端存于可被 XSS 读取处，或站点同源策略被绕过，`Any` CORS 会放大风险；生产
  建议按实际前端域名收紧 `allow_origin`（范围外，记录在此）。
- **`/metrics` 匿名**：会暴露运行计数等监控元数据；如监控网络不可信，应在网关限制来源。
- **`/api/health/deps` 匿名**：暴露依赖组件健康状态；属任务书允许的健康检查。若部署方
  视其为敏感，需在网关层限制。
- **`/open*` 与 `/mcp` 的安全取决于 API Key**：session 守卫不覆盖它们；API Key 的
  scope/配额/限流由 dataapi / mcp 模块负责。
- **指标 `GET /api/metrics` 的 viewer 可见性**：只按 `model` 解析出的 `schema.tbl` 逐条
  `can_read` 过滤；跨库/多段表名若解析失败会保守跳过（不返回）。
- **编辑者只读白名单的业务敏感度**：job DDL、run 的错误信息可能包含业务表名/片段；这是
  「任务/运行元数据读取」的固有内容，editor 属内部可信角色；对外只读账号请用 viewer。
- **`/api/perms/me`**：返回本人有效表级授权与**全局** `column_mask` 配置（既有响应形状，
  不改）；其中 `column_mask` 是所有用户的全局策略，不包含其他用户身份或密钥。

## 7. 新增路由与维护规则

1. 在模块 `routes()` 里 `.route("/api/xxx", get(handler))` 后，**必须**在
   `api/policy.rs::ROUTES` 加一行 `(方法, "/api/xxx", Access)`，并按 `path` 字节序、同 path
   按方法 GET→POST→PUT→PATCH→DELETE 排序。
2. `cargo test -p data2x-server --lib api::policy` 会扫描 `src/**/*.rs`（`#[cfg(test)]`
   之前部分）中全部 `.route(...)` 调用，与 `ROUTES` 双向差集必须为空；新增/删除/改方法/
   改路径而未同步表会让测试失败（防漏登记导致线上 403，也防陈旧条目假装有权限）。
3. 选级别：默认 `Admin`。只有确属「任务/运行元数据只读」且无凭据/无内部配置的 GET 才考虑
   `Editor`；需按数据授权再判定的入口用 `Member` + handler 内表级校验 + 测试；仅公开入口
   （登录/探活/独立凭据）才 `Public`。
4. 任何新的敏感 handler 仍应在第一行做 `require_admin`（纵深）；任何新的取数入口必须
   `can_read` 或明确 admin-only；任何用到 `masks_for` 的地方必须把 `Err` 当拒绝（不可
   `unwrap_or_default`）。
5. `AUTH=off` 语义不得改变：本地/内网联调依赖它全放行；测试
   `auth_off_bypasses_guard_and_role_checks` 覆盖。

## 8. 回归与验证

本轮（2026-12-15，当前文件状态）已实测：
- `cargo test -p data2x-server --lib api::policy` → **5 passed / 0 failed**：
   `role_matrix_is_closed`、`table_shape_and_uniqueness`（178 条、无重复、字节序排序、非
  `/api` 必为 Public）、`editor_and_member_whitelists_are_exact`（14 / 3 / 4 条精确集合）、
  `sensitive_routes_stay_admin_only`（逐条敏感路由为 Admin 且编码/尾斜杠/未知路径
   `classify → None`）、`source_routes_match_policy_table`（134 调用 / 178 对，双向差集为空）。
- `cargo test -p data2x-server --lib api::auth` → **10 passed / 0 failed**：
  角色矩阵（admin/editor/viewer/未登记角色/匿名/伪造 token/Cookie 会话/未登记 403/错误
  JSON 形状）、AUTH=off 旁路、真实路由（admin 200、editor 元数据 200 且 `st_url=""`、
  敏感/写 403、viewer 仅个人接口且 metrics 空列表、匿名 health 200/overview 401、admin 未知
  路由 403，见 `real_routes_enforce_policy_and_hide_st_url_from_non_admin`）。
- `api::metrics` 新增端到端测试 `metrics_are_table_authorized_and_writes_are_admin_only`
  覆盖：viewer 列表按 perm 过滤、未授权的 viewer 看 SQL/查询 403、editor/viewer 写与
  preview 403、admin 通过策略到达 handler、`column_mask` 读失败 500 且不执行、admin 不受
  脱敏约束。
- 全量 lib 测试由 lead / dataapi-security 统一在整合后执行；日志见 `data/_testtmp/`。

> 备注：本轮实测数字来自 2026-12-15 17:20–17:28 的本机 `cargo test`；`api::metrics` 新测
> 与 `crate::auth`/`crate::authz` 模块的最终结果以 lead 汇总的整合日志为准。

## 附录 A：完整路由策略表（178 条，自动生成）

> 由 `api/policy.rs::ROUTES` 解析生成，按访问级别分组（同组内保持表内顺序）；代码表为准。


| 级别 | 条数 |
| --- | ---: |
| `Public` | 16 |
| `SelfOnly` | 4 |
| `Editor` | 14 |
| `Member` | 3 |
| `Admin` | 141 |

### Public（16 条）

| 方法 | 路由（MatchedPath pattern） |
| --- | --- |
| `POST` | `/api/auth/login` |
| `GET` | `/api/health` |
| `GET` | `/api/health/deps` |
| `GET` | `/internal/health` |
| `POST` | `/internal/notify/chain` |
| `POST` | `/internal/notify/run` |
| `POST` | `/internal/sync/group` |
| `POST` | `/internal/sync/start` |
| `GET` | `/internal/sync/status` |
| `GET` | `/mcp` |
| `POST` | `/mcp` |
| `GET` | `/metrics` |
| `GET` | `/open` |
| `GET` | `/open/openapi.json` |
| `GET` | `/open/{name}` |
| `POST` | `/open/{name}` |

### SelfOnly（4 条）

| 方法 | 路由（MatchedPath pattern） |
| --- | --- |
| `POST` | `/api/auth/logout` |
| `GET` | `/api/auth/me` |
| `POST` | `/api/auth/password` |
| `GET` | `/api/perms/me` |

### Editor（14 条）

| 方法 | 路由（MatchedPath pattern） |
| --- | --- |
| `GET` | `/api/chains` |
| `GET` | `/api/chains/{id}` |
| `GET` | `/api/chains/{id}/runs` |
| `GET` | `/api/job-graph` |
| `GET` | `/api/jobs` |
| `GET` | `/api/jobs/{id}` |
| `GET` | `/api/jobs/{id}/ddl` |
| `GET` | `/api/jobs/{id}/deps` |
| `GET` | `/api/jobs/{id}/precheck` |
| `GET` | `/api/overview` |
| `GET` | `/api/runs` |
| `GET` | `/api/runs/all` |
| `GET` | `/api/runs/all/{kind}/{id}` |
| `GET` | `/api/runs/{id}` |

### Member（3 条）

| 方法 | 路由（MatchedPath pattern） |
| --- | --- |
| `GET` | `/api/metrics` |
| `POST` | `/api/metrics/{id}/query` |
| `GET` | `/api/metrics/{id}/sql` |

### Admin（141 条）

| 方法 | 路由（MatchedPath pattern） |
| --- | --- |
| `GET` | `/api/advice/strategy` |
| `GET` | `/api/anomalies` |
| `POST` | `/api/anomalies/scan` |
| `GET` | `/api/anomalies/summary` |
| `GET` | `/api/backfill` |
| `POST` | `/api/backfill` |
| `GET` | `/api/backfill/{id}` |
| `DELETE` | `/api/backfill/{id}` |
| `GET` | `/api/catalog` |
| `POST` | `/api/catalog/refresh` |
| `GET` | `/api/catalog/tree` |
| `GET` | `/api/catalog/{conn_id}/{schema}/{tbl}` |
| `PUT` | `/api/catalog/{conn_id}/{schema}/{tbl}` |
| `POST` | `/api/chains` |
| `PUT` | `/api/chains/{id}` |
| `DELETE` | `/api/chains/{id}` |
| `PUT` | `/api/chains/{id}/enabled` |
| `POST` | `/api/chains/{id}/run` |
| `POST` | `/api/compare/job/{id}` |
| `POST` | `/api/compare/table` |
| `GET` | `/api/connections` |
| `POST` | `/api/connections` |
| `GET` | `/api/connections/{id}` |
| `PUT` | `/api/connections/{id}` |
| `DELETE` | `/api/connections/{id}` |
| `GET` | `/api/connections/{id}/objects` |
| `GET` | `/api/connections/{id}/objects/deps` |
| `GET` | `/api/connections/{id}/schemas` |
| `GET` | `/api/connections/{id}/schemas/{schema}/tables` |
| `GET` | `/api/connections/{id}/schemas/{schema}/tables/{table}/columns` |
| `POST` | `/api/connections/{id}/test` |
| `GET` | `/api/dataapis` |
| `POST` | `/api/dataapis` |
| `GET` | `/api/dataapis/calls` |
| `POST` | `/api/dataapis/test` |
| `GET` | `/api/dataapis/{id}` |
| `PUT` | `/api/dataapis/{id}` |
| `DELETE` | `/api/dataapis/{id}` |
| `POST` | `/api/dataapis/{id}/try` |
| `GET` | `/api/datahealth/contracts` |
| `POST` | `/api/datahealth/contracts` |
| `PUT` | `/api/datahealth/contracts/{id}` |
| `DELETE` | `/api/datahealth/contracts/{id}` |
| `GET` | `/api/datahealth/history` |
| `GET` | `/api/datahealth/objects` |
| `GET` | `/api/datahealth/overview` |
| `POST` | `/api/datahealth/sample` |
| `POST` | `/api/datahealth/seed` |
| `GET` | `/api/diag/jank` |
| `POST` | `/api/diag/jank` |
| `GET` | `/api/impact` |
| `POST` | `/api/jobs` |
| `POST` | `/api/jobs/column-map` |
| `POST` | `/api/jobs/ddl` |
| `POST` | `/api/jobs/groups` |
| `POST` | `/api/jobs/preview` |
| `PUT` | `/api/jobs/{id}` |
| `DELETE` | `/api/jobs/{id}` |
| `PUT` | `/api/jobs/{id}/children` |
| `PUT` | `/api/jobs/{id}/deps` |
| `PUT` | `/api/jobs/{id}/enabled` |
| `POST` | `/api/jobs/{id}/precheck` |
| `GET` | `/api/jobs/{id}/reconcile` |
| `POST` | `/api/jobs/{id}/reconcile` |
| `PUT` | `/api/jobs/{id}/reconcile` |
| `POST` | `/api/jobs/{id}/run` |
| `POST` | `/api/jobs/{id}/run-downstream` |
| `GET` | `/api/keys` |
| `POST` | `/api/keys` |
| `GET` | `/api/keys/audit` |
| `PUT` | `/api/keys/{id}` |
| `DELETE` | `/api/keys/{id}` |
| `GET` | `/api/keys/{id}/usage` |
| `GET` | `/api/lineage` |
| `POST` | `/api/metrics` |
| `POST` | `/api/metrics/preview` |
| `PUT` | `/api/metrics/{id}` |
| `DELETE` | `/api/metrics/{id}` |
| `GET` | `/api/modeling/builds` |
| `POST` | `/api/modeling/builds` |
| `GET` | `/api/modeling/builds/{id}` |
| `POST` | `/api/modeling/init` |
| `GET` | `/api/modeling/models` |
| `POST` | `/api/modeling/models` |
| `GET` | `/api/modeling/models/{name}` |
| `PUT` | `/api/modeling/models/{name}` |
| `DELETE` | `/api/modeling/models/{name}` |
| `POST` | `/api/modeling/scaffold` |
| `GET` | `/api/modeling/sources` |
| `PUT` | `/api/modeling/sources` |
| `GET` | `/api/modeling/status` |
| `GET` | `/api/mv` |
| `GET` | `/api/mv/base` |
| `POST` | `/api/mv/{name}/pause` |
| `POST` | `/api/mv/{name}/refresh` |
| `POST` | `/api/mv/{name}/resume` |
| `PUT` | `/api/mv/{name}/schedule` |
| `GET` | `/api/mv/{name}/tasks` |
| `GET` | `/api/notify/channels` |
| `POST` | `/api/notify/channels` |
| `GET` | `/api/notify/channels/{id}` |
| `PUT` | `/api/notify/channels/{id}` |
| `DELETE` | `/api/notify/channels/{id}` |
| `POST` | `/api/notify/channels/{id}/test` |
| `GET` | `/api/notify/logs` |
| `POST` | `/api/notify/preview` |
| `GET` | `/api/notify/template` |
| `POST` | `/api/notify/template` |
| `GET` | `/api/perms` |
| `PUT` | `/api/perms/{user_id}` |
| `GET` | `/api/probe/csv` |
| `POST` | `/api/probe/drop` |
| `GET` | `/api/probe/native` |
| `GET` | `/api/probe/native_run` |
| `GET` | `/api/probe/rows` |
| `GET` | `/api/probe/scalar` |
| `GET` | `/api/quality/checks` |
| `POST` | `/api/quality/checks` |
| `PUT` | `/api/quality/checks/{id}` |
| `DELETE` | `/api/quality/checks/{id}` |
| `POST` | `/api/quality/checks/{id}/run` |
| `GET` | `/api/quality/results` |
| `GET` | `/api/quality/summary` |
| `POST` | `/api/runs/tables/{rt_id}/retry` |
| `POST` | `/api/runs/{id}/retry` |
| `POST` | `/api/runs/{id}/stop` |
| `GET` | `/api/stats/overview` |
| `GET` | `/api/stats/rules` |
| `POST` | `/api/stats/rules` |
| `PUT` | `/api/stats/rules/{id}` |
| `DELETE` | `/api/stats/rules/{id}` |
| `GET` | `/api/stats/series` |
| `GET` | `/api/stats/top` |
| `POST` | `/api/system/backup` |
| `GET` | `/api/system/backup/{name}` |
| `DELETE` | `/api/system/backup/{name}` |
| `GET` | `/api/system/backups` |
| `GET` | `/api/users` |
| `POST` | `/api/users` |
| `PUT` | `/api/users/{id}` |
| `DELETE` | `/api/users/{id}` |
