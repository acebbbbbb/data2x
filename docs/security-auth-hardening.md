# 认证加固说明（SEC-06：登录限流、口令策略、Cookie/TTL、错误语义）

> 状态：已实施（2026-12-15）。对应任务书 SEC-06 与 2.1–2.4。
> 授权模型与路由矩阵见 [`security-rbac.md`](./security-rbac.md)；本文只讲「证明你是谁」这一层。
> 相关代码：`crates/data2x-server/src/auth.rs`（口令哈希/校验/会话/策略）、
> `crates/data2x-server/src/api/auth.rs`（登录、登出、改密、守卫、用户管理）、
> `crates/data2x-server/src/authz.rs`（表级授权/列脱敏，见另一文档）、
> `crates/data2x-server/src/boot.rs`（`ConnectInfo` 注入与 `ensure_admin` 调用）。

> **第四轮增量（2026-12-16）**：本文件以下内容仍以「第二轮前」基线描述为主，第四轮新增/变更如下：
> - **P1-08**：关闭认证（`DATA2X_AUTH=off`）仅允许同时满足 `DATA2X_DEV_MODE=1`、单进程 `role=all` 且无下游 URL、监听 loopback；
>   否则启动拒绝。初始管理员/弱口令 admin 在开启认证时必须通过 `DATA2X_ADMIN_PASSWORD` 设强口令，否则拒启。
> - **P2-03**：`X-Forwarded-For`/`X-Real-IP` 仅在直连对端命中 `DATA2X_TRUSTED_PROXIES` 时才采信；默认不信任任何代理，
>   防止伪造 IP 绕过登录限流/污染审计。多级代理请用 CIDR 列表并确认最外层可信跳。
> - **P2-07**：会话落库只存 `sha256:<hex>` 摘要，不再存明文 token；升级清空旧会话、需重新登录。
> - **P1-03**：API Key/数据库密文主密钥 `.d2xkey` 首次生成用 `create_new(true)` + 原子发布，权限必须 `0600`（目录 `0700`）；
>   `sha256:` 指纹写入审计，不再接受组/其他可读密钥。
> 详细验收与残余边界见 [`audit/DATA2X_REMEDIATION_REPORT.md`](./audit/DATA2X_REMEDIATION_REPORT.md) §11。

## 1. 登录失败限流（防暴力破解）

实现位置：`api/auth.rs` 的 `login()` + 模块级 `login_limiter()`（`static OnceLock<Mutex<HashMap<String, LoginEntry>>>`）。

| 参数 | 值 | 行为 |
| --- | --- | --- |
| 失败阈值 | `LOGIN_MAX_FAILS = 5` | 同一 `(peer IP, 规范化账号)` 在窗口内第 5 次失败时触发锁定 |
| 计数窗口 | `LOGIN_WINDOW_SECS = 900`（15 分钟） | 距该键首次失败满 15 分钟，计数归零重新开始 |
| 锁定时长 | `LOGIN_LOCK_SECS = 900`（15 分钟） | 从触发时刻起锁定 15 分钟；**锁定期间失败不会顺延锁定**，避免攻击者把合法用户永久锁死 |
| 响应 | HTTP `429 Too Many Requests` | `{"error":"登录失败次数过多，请稍后再试"}`，带 `Retry-After` 响应头（秒，由 `retry_after_ms` 向上取整得到） |
| 成功登录 | — | 清除该键的失败记录（`limiter_clear`） |
| 生效条件 | `cfg.auth_on == true` | `DATA2X_AUTH=off` 本地模式不限流（与旧语义一致） |

细节：

- **限流键**：`format!("{peer}|{}", username.trim().to_lowercase())`
  （`limiter_key`）。账号名先 `trim` 再转小写，所以
  `Alice` / ` alice ` / `ALICE` 共享同一个桶，无法靠大小写或空白变体绕过；
  不同账号、不同来源 IP 互相隔离（一个账号被锁不影响同 IP 的其它账号）。
- **来源 IP**：`peer_ip(Option<Extension<ConnectInfo<SocketAddr>>>)` 取的是
  **TCP 连接对端地址**（`boot::serve` 用
  `into_make_service_with_connect_info::<SocketAddr>()` 注入）；**不读取、不信任**
  `X-Forwarded-For` / `X-Real-IP` / `Forwarded` 等任何客户端可伪造的转发头。
  单测直接调用 `oneshot` 时没有 `ConnectInfo`，`peer_ip` 回落到固定占位值
  （只影响测试，不影响真实服务）。
- **检查时机**：密码校验之前先查锁定（被锁的请求不再消耗 PBKDF2，避免用正确的
  账号名把 CPU 打满）；账号不存在时照样执行一次等价的 dummy PBKDF2 并计数（限流
  与查库前检查一致，不因「账号不存在」而跳过）。
- **失败计数覆盖**：账号不存在、口令错误都记一次失败；「账号停用但口令正确」
  返回 403 且**不计失败、也不清空已有失败**（不是登录成功）；成功登录清零。
- **存储形态与边界**：进程内 `HashMap`，随进程启动/重启清空；**多副本 / 多进程
  / 多次重启之间不共享**，不能当分布式限流使用。需要跨实例防护时在网关/WAF 或
  共享存储（如 Redis）层做全局限流；本层保证单实例部署能挡住针对单个
  `(IP, 账号)` 的在线暴力尝试。
- **内存边界**：每次 `limiter_wait_secs`/`limiter_record_failure` 都会
  `retain` 掉「已过锁定且窗口已过期」的条目；条目数上限仍随「窗口内不同
  (IP,账号) 对」增长，极端分布式撞库下可能被放大，因此生产应同时在入口限流。
- **反代后语义**：若部署在反向代理之后，所有请求的 peer 都是代理 IP，此时限流
  实际退化为「按账号」限制（每个账号 15 分钟最多 5 次失败），**跨账号撞库**
  不受本层保护；需由代理层按真实客户端 IP 限流。这一点是有意取舍：宁可信任
  TCP 对端，也不信任可伪造的 `X-Forwarded-For`（后者等于任何人都能换 IP 绕过）。
- **实现取舍**：未把限流表放进 `AppState` 或 SQLite。放 `AppState` 需改
  `state.rs`（不在本模块写入范围），放 SQLite 会让每次登录写一次事务、并给
  攻击者「用失败登录写满库」的新攻击面。进程内 `OnceLock` 零迁移、无持久化副作用。
- **测试隔离**：限流表与 `DATA2X_COOKIE_SECURE` 都是进程级全局状态；`api/auth.rs`
  测试用 `static TEST_LOCK: tokio::sync::Mutex<()>` 把涉及它们的用例串行化，并在每个
  用例前后调用 `reset_login_limiter()`（`#[cfg(test)]`）/恢复环境变量，避免并行单测
  互相污染。生产代码没有重置入口。

## 2. 新设口令策略（仅约束新密码）

实现：`auth.rs::validate_new_password(username, pw) -> Result<(), String>`，
在以下三处调用（`api/auth.rs`）：

| 入口 | 调用位置 |
| --- | --- |
| `POST /api/auth/password`（本人改密，需校验当前口令） | `change_password`（`api/auth.rs:516`） |
| `POST /api/users`（管理员创建账号） | `create_user`（`api/auth.rs:573`） |
| `PUT /api/users/{id}`（管理员重置口令 / 改角色等） | `update_user`（`api/auth.rs:615`） |

规则（按顺序，先命中先返回；返回中文原因作 400 的 `error`，**不回显口令**）：

1. **长度**：`chars().count()` 必须在 `12..=256` 之间（按 Unicode 字符计；
   `PASSWORD_MIN_CHARS = 12`、`PASSWORD_MAX_CHARS = 256`）。过短报
   `口令至少 12 个字符`，过长报 `口令不能超过 256 个字符`（上限用于防止超长口令
   放大 PBKDF2 的 CPU 消耗）。
2. **常见弱口令片段**：小写化后包含 `WEAK_FRAGMENTS` 任一即拒绝（`password`、
   `passw0rd`、`p@ssw0rd`、`123456`、`12345678`、`123456789`、`qwerty`、`abc123`、
   `111111`、`000000`、`letmein`、`welcome`、`iloveyou`、`changeme`、`654321`、
   `888888`、`666666`、`asdfgh`、`zxcvbn`、`1q2w3e4r`、`1qaz2wsx`、`dragon`、
   `monkey`、`football`、`sunshine`、`princess`、`master`、`shadow`、`superman`、
   `trustno1`、`whatever`、`freedom`、`baseball`、`starwars`、`admin123`、`data2x`）。
   即使长度 ≥ 12，`Password12345` 这类「常见词 + 年份/序号」也会被拒。
3. **纯重复 / 周期重复**：不是 `1..=4` 字符片段的周期重复。例如
   `aaaaaaaaaaaa`、`abcabcabcabc` 被拒；正常口令不会命中。
4. **连续数字/字母序列**：拒绝包含 4 位连续升序或降序的 ASCII 字母/数字
   （`1234`、`abcd`、`9876`、`zyxw`）；多字节字符不参与该检查。
5. **包含账号名**：账号名 `trim().to_lowercase()` 后长度 ≥ 3 时，口令（小写化后）
   不得包含它（大小写不敏感；账号名 `<3` 字符时跳过该条，避免误伤）。

兼容性与边界：

- **登录不套用新策略**（`login()` 不调用 `validate_new_password`）：老库里已有的
  短口令（例如历史 `admin/admin`）仍然能登录，随后可自行改密；策略上线不会把
  存量用户锁在门外。**只约束「新设」**：创建账号、本人改密、管理员重置口令。
- **管理员创建账号/重置口令**时同样执行校验（管理员不能把别人口令设成弱口令）；
  错误为 400 并带具体原因，属于管理员可接受的反馈，不泄露任何口令。
- **初始管理员口令（第二轮复审后已收口）**：`boot → ensure_admin` 在 `app_user` 为空时建号，
  优先级 `DATA2X_ADMIN_PASSWORD` > 开启认证时随机生成 20 位 hex（只在启动日志 **warn 打印一次**）
  > 认证关闭的本地兜底 `admin/admin`。**显式设置 `DATA2X_ADMIN_PASSWORD` 时必须先通过强口令校验**：
  值先 trim（首尾空白/换行忽略），再按 §2 同一规则校验（12–256 字符、非弱口令片段、非周期重复、
  非 4 位连续序列、不含账号名）；不合规时 `ensure_admin` 返回错误、进程拒绝启动，**不哈希、不落库、
  不创建弱口令 admin**。已初始化库不会用 env 重置 admin。未设 env 的随机口令仍只在首次成功入库时
  打印一次；并发首次启动用 `INSERT ... ON CONFLICT(username) DO NOTHING`，只有一个 admin 生效，
  未入库的随机口令不打印。生产请显式注入强 `DATA2X_ADMIN_PASSWORD` 或首启后立即改密。
- 哈希仍为 PBKDF2-HMAC-SHA256（`ITERS = 100_000`，每口令随机盐，存于
  `app_user.password_hash`）；校验时迭代次数从存储值读取。

## 3. Cookie、TTL 与 Secure 属性

会话令牌：`auth::token()`，32 随机字节 → 64 位 hex；存于 `app_session`
（含 `expires_at` 等）。浏览器 Cookie 名 `d2x_session`；同时响应体里回 `token`
（给脚本/无 Cookie 客户端用，`Authorization: Bearer <token>`）。

- **属性**（`api/auth.rs::session_cookie_value`）：
  `d2x_session=<token>; Path=/; HttpOnly; SameSite=Lax; Max-Age=<秒>[; Secure]`。
  登出/清 Cookie 用同名属性 + `Max-Age=0` 覆盖（`clear_session_cookie`）。
  `HttpOnly` 防 JS 读；`SameSite=Lax` 降低跨站请求携带风险。
- **Secure 显式配置**：`cookie_secure_enabled()` **只** 认环境变量
  `DATA2X_COOKIE_SECURE` 的值（trim 后小写）为 `on` / `1` / `true` 时开启；
  未设置或其它任何值（`off`/`0`/`false`/空）均关闭；**裸二进制默认关闭**，但仓库内生产
  `docker-compose.yml` / `docker-compose.split.yml` 与 quadlet `d2x-control` 显式默认 **`on`**，
  `docker-compose.dev.yml` 显式 `off` + `DATA2X_DEV_MODE=1`（仅本机 HTTP 开发）。
  **绝不根据 `X-Forwarded-Proto`、`Forwarded` 或请求 scheme 自动判断**——这些头
  客户端可伪造，自动信任会导致要么误把 HTTP 站点标成 Secure 而丢 Cookie、要么被
  用来探测/降级。反向代理终止 TLS 的部署，由运维显式设 `DATA2X_COOKIE_SECURE=on`；
  纯 HTTP 本地联调使用 dev compose 或裸二进制 `off`，否则浏览器不会回传 Secure Cookie
  （登录后像没登录上）。
- **启动告警（第二轮补充）**：`boot::insecure_cookie_warning` 只在会签发登录 Cookie 的角色
  `all` / `control` 且 `auth_on && !dev_mode && !cookie_secure` 时返回 WARN；`dataapi` / `executor` /
  `modeling` / `notify` 等不提供浏览器登录的进程不再误报。文案已说明仓库内生产 compose 与
  quadlet control 默认开启。
- **TTL 唯一收敛点**：`auth::clamp_session_hours(hours) = hours.clamp(1, 2160)`
  （`SESSION_HOURS_MIN = 1`，`SESSION_HOURS_MAX = 24 * 90 = 2160`）。
  `create_session` 的 `expires_at = now + clamp(hours)`；Cookie 的 `Max-Age`
  由 `session_cookie()` 调用**同一个** `clamp_session_hours` 计算
  （`MAX_AGE = clamp(hours) * 3600`）。两端永远一致：不会出现「服务端 1 小时过期、
  Cookie 一年有效」或 `session_hours=0` 时 Cookie 变成会话级而 DB 仍按旧值过期。
  `DATA2X_SESSION_HOURS` 环境变量解析后也走同一 clamp（默认 168 小时 = 7 天）。
- **登出**：`POST /api/auth/logout`（SelfOnly）删除服务端 `app_session` 行（若带
  token）并下发 `Max-Age=0` 清除 Cookie；`drop_session` 失败仅记日志、仍清 Cookie
  （不会让用户卡在登出失败）。

## 4. 登录错误语义：不区分「账号不存在 / 口令错」

`login()` 的判定顺序与返回：

| 场景 | HTTP | 响应 `error` |
| --- | --- | --- |
| 已被限流锁定 | 429 | `登录失败次数过多，请稍后再试`（+ `Retry-After`） |
| 账号不存在 | 401 | `账号或口令不对`（`LOGIN_FAIL_MESSAGE`） |
| 账号存在、口令错误 | 401 | `账号或口令不对`（同一字符串） |
| 账号停用、口令错误 | 401 | `账号或口令不对`（不暴露「已停用」） |
| 账号停用、口令正确 | 403 | `这个账号已被停用`（只有知道正确口令的人才能看到） |
| 查账号/建会话时 DB 故障 | 500 | `登录服务暂时不可用，请稍后再试`（不伪装成 401 账号不存在） |
| 成功 | 200 | `{"ok":true,"token":"…","user":{…}}` + `Set-Cookie` |

- **耗时抹平**：账号不存在时仍执行一次等价的 PBKDF2（`dummy_password_hash()`），
  避免用响应时间差枚举「哪些账号存在」。已知账号与未知账号在错误路径上都是
  「一次 PBKDF2 + 同一条 401 文案」。
- **DB 故障不吞**：`find_by_name` 从「`.ok().flatten()` 吞错」改为
  `anyhow::Result<Option<(User, String)>>`；登录路径把 `Err` 映射为 500 并记
  error 日志（不把 DB 不可用说成「账号不存在」）。`session_user` 同样是
  `anyhow::Result<Option<User>>`；`guard` 对 `Err` 返回 **500** 而非 401/403
  （失败关闭：不放行；也不误报未登录）。
- **日志不记口令**：登录/改密/建用户/重置口令路径的 `tracing` 只记录事件与
  `error = %e`（数据库错误文本），不打印 `input.password`、`new_password`、
  哈希或 token；`/api/auth/login` 成功响应里的 token 只出现在 HTTP 响应体与
  `Set-Cookie` 中，不写日志。`ensure_admin` 的随机初始口令是唯一会出现在日志
  的口令（仅首启一次，见 §2「初始管理员口令」），可用 `DATA2X_ADMIN_PASSWORD`
  避免。
- 403「账号已停用」与 401 的差异：攻击者需先知道正确口令才能把 403 与 401 区分
  开，因此不构成「枚举账号是否存在」的旁路；这是刻意保留的可诊断性。

## 5. 认证守卫的 DB 失败语义（与授权衔接）

`api/auth.rs::guard` 的完整判定见 [`security-rbac.md`](./security-rbac.md) §3.2；
此处只列与 SEC-06 相关的错误处理：

| 情况 | 结果 |
| --- | --- |
| `user_of` → `Ok(Some(user))`，角色允许 | 放行，handler 执行业务 |
| `Ok(Some(user))`，角色不允许 | 403 `当前账号无权访问该接口`（warn 日志含用户/角色/方法/路径） |
| `Ok(None)`（无 token / 过期 / 已登出 / 账号被删或停用） | 401 `未登录或会话已过期，请重新登录` |
| `Err(db_err)`（session/用户表查询失败） | 500 `会话校验失败，请稍后重试`，error 日志；**不放行** |
| `DATA2X_AUTH=off` | 守卫直接放行（本地旁路，风险见 §7） |
| 路径不是 `/api/` 开头 | 放行给各公开机制（API Key / 内部令牌 / 静态资源） |
| 路径是 `/api/*` 但未登记在策略表 | 403 `接口未在访问策略中登记，已拒绝`（admin 也一样） |

`require_admin(st, headers)` 同样区分：未带 token → 401；带 token 但无效/过期 →
401；有效但非 admin → 403 `只有管理员能执行该操作`；查询失败 → 500。各 Admin-only
handler 复用这一语义（users、system 备份自定义文案、metrics 写、mv）以确保不一致
的返回不会成为信息泄露渠道。`auth::session_user` 现在把 DB 错误向上抛，不再把
「查询失败」当作「未登录」；`authz::can_read` 的 `perm` 查询失败仍在内部记日志并
返回 false（拒绝），因为它是布尔判定。

## 6. 守卫之外的认证面（备忘）

- **API Key**：`/open*` 与 `/mcp` 不走 session 守卫，由 dataapi/mcp 模块按
  `api_key` 表校验 Bearer / `X-API-Key`（`/open` 与 `/open/openapi.json` 需
  `_catalog` scope）；密钥的 scope/限流由 dataapi 模块负责。
- **内部令牌**：`/internal/*` 用 `x-d2x-token` 或 `Authorization: Bearer
  <DATA2X_INTERNAL_TOKEN>`，常数时间比较；缺失/不匹配 401。未配置内部令牌时的
  行为由 internal.rs 自身决定（部署必须配置随机长令牌；不要与用户口令复用）。
- **匿名端点**：`/metrics`（Prometheus 抓取）与 `/api/health`、`/api/health/deps`
  不要求会话；只含监控计数/健康状态。若监控网段不可信，在网关限制来源。

## 7. `DATA2X_AUTH=off` 的风险（必须知晓）

- 关闭认证时 `guard` **整体直接放行**：策略表不生效，admin/editor/viewer 角色不再
  起作用，任何能访问端口的客户端等价于管理员（`require_admin` 在 off 下也放行）。
- 该开关仅用于**本机开发 / 完全隔离的内网联调**；生产及任何不可信网络可达的部署
  必须保持 `DATA2X_AUTH=on`（当前默认值就是 `on`，只有显式设为 `"off"` 才关闭）。
- 关闭认证时 `ensure_admin` 会写入本地默认账号 `admin/admin`（仅当 `app_user`
  为空）；重新开启认证前应先改密或清空该账号，否则默认凭据仍然有效。`README`
  与 `state.rs` 的配置说明均有标注。
- 单测 `api::auth::tests::auth_off_bypasses_guard_and_role_checks` 锁定了 off 的
  放行语义；不要为了「安全」把它改成按角色拦截而破坏本地联调——生产安全由默认
  `on` + 策略表保证。

## 8. 验证记录

本轮（2026-12-15）我实际跑过、针对当前文件的测试：

| 命令 | 结果 |
| --- | --- |
| `cargo test -p data2x-server --lib api::policy` | 5 passed / 0 failed（178 条矩阵） |
| `cargo test -p data2x-server --lib api::auth` | 10 passed / 0 failed（约 313 秒：含 PBKDF2 与串行 `TEST_LOCK` 用例） |
| `cargo test -p data2x-server --lib auth::tests`（第二轮） | **35 passed / 0 failed**（133.18s，log `round2_blocker_auth_tests.log`） |
| `cargo test -p data2x-server --lib boot::tests`（第二轮） | **1 passed / 0 failed**（log `round2_blocker_boot_tests.log`） |

覆盖点（见 `api/auth.rs::tests`、`auth.rs::tests`）：

- `login_errors_are_uniform_and_do_not_reveal_disabled_accounts`：不存在/口令错/
  停用+错口令三种 401 同一文案；停用+正确口令 403；
- `login_is_rate_limited_per_ip_and_account_and_resets_on_success`：5 次失败后
  429 + `Retry-After`（秒，1..=900）；大小写/空白变体共享桶；其它账号不受影响；
  成功登录清零；
- `limiter_locks_after_five_failures_within_window`：纯函数级窗口/锁定/解锁；
- `limiter_key_normalizes_username_and_keeps_peer_separate`：键规范化；
- `cookie_max_age_and_ttl_share_the_same_clamp`、`clamp_session_hours_bounds`、
  `cookie_secure_env_is_explicit_only`、`login_cookie_gets_secure_flag_when_configured`：
  TTL 两端一致（1..=2160）、Secure 只认显式开关、Cookie 含 HttpOnly/SameSite=Lax；
- `login_errors_are_uniform...`/`login_is_rate_limited...` 走真实 `login_router`，
  验证 `Set-Cookie`、`Retry-After` 与响应体；
- `real_routes_enforce_policy_and_hide_st_url_from_non_admin`（`api::auth::tests`）：
  真实路由上的角色矩阵（详见 `security-rbac.md` §8）；
- `auth.rs::tests`：`validate_new_password` 的正反例（短/长/弱词/重复/序列/含账号名/
  多字节/旧口令兼容）、PBKDF2 RFC 6070 向量、`ensure_admin` 初始口令来源、
  `clamp_session_hours`。
- **第二轮新增**：`ensure_admin_with_password` 对合规 `DATA2X_ADMIN_PASSWORD`（含首尾空白/换行）
  先 trim 后校验/哈希并可用去空白口令登录；显式弱口令被拒且不落库；并发首启
  `ensure_admin_concurrent_first_start_is_idempotent` 只保留一个 admin 且恰一个口令生效；
  `boot::insecure_cookie_warning` 仅对 `all`/`control` 告警。

> `api::metrics` 新增端到端测试与 `crate::auth`/`crate::authz` 的最终执行结果由
> lead 在整合后的全量 `cargo test` 日志中汇总；我按 lead 要求停止并发 cargo，
> 未在最后阶段独自重跑全量。日志位置：`data2x/data/_testtmp/`（lead 汇总）。

## 9. 残余风险与运维建议

1. **限流是进程内、按 `(TCP peer IP, 规范化账号)`**：单实例可挡住针对单账号的
   在线爆破；多副本/重启不共享；反代后退化为按账号。生产前置 WAF/网关按真实
   客户端 IP 限流，或需要时换成共享存储实现（不在本次范围）。
2. **`DATA2X_AUTH=off` = 匿名管理员**：见 §7，仅限本机/隔离内网。
3. **Cookie `Secure`**：裸二进制默认 off；仓库内生产 compose/quadlet 已默认 `on`；自建
   TLS 终止在反代时必须显式设 `DATA2X_COOKIE_SECURE=on`；纯 HTTP 本地调试用 dev compose
   保持 off。不要通过 `X-Forwarded-Proto` 自动判断。仅 `all`/`control` 会打印未开启告警。
4. **初始管理员口令**：显式 `DATA2X_ADMIN_PASSWORD` 现须通过强口令校验，弱值直接拒绝启动；
   未设时首启随机口令打印一次到日志，请立即改密并保护启动日志。生产建议显式注入强口令
   环境变量（不落日志）。
5. **PBKDF2 迭代 100k**：单次登录/改密约几十到几百毫秒，属可接受；配合登录限流
   可抵抗在线爆破。离线破解强度取决于迭代数与口令强度，新策略已提高最低门槛。
6. **`CORS = Any`**（`boot.rs` 既有）：任意 Origin 可发跨域请求并读响应；会话同时
   用 Cookie 与 Bearer token。生产建议按实际前端域名收紧 `allow_origin`（不在本轮
   写入范围，记录给 lead / 部署方）。
7. **`/metrics`、`/api/health/deps` 匿名**：仅监控/健康元数据；不可信网络下由网关
   限制来源。
8. **会话固定/撤销**：登录生成全新随机 token（非复用）；改密、停用、删除用户时
   旧会话是否立刻撤销由 `api/auth.rs` 相应 handler 的 `delete_sessions_for_user`
   决定（用户管理路径已接；如新增改密入口需保持同一行为）。会话过期由
   `session_user` 比对 `expires_at` 并在读时顺带清理过期/失效会话。
9. **`ensure_admin` 只在 `app_user` 为空时建号**：已有库不会重置 admin 口令；
   忘记口令需运维手工处理（重置口令走管理员账号或直接改库并通知用户改密）。

## 10. 变更文件索引（SEC-06 相关）

| 文件 | 改动 |
| --- | --- |
| `crates/data2x-server/src/auth.rs` | `find_by_name`/`session_user` 返回 `Result`（DB 错不吞）；`clamp_session_hours` 与 1..2160 常量；`validate_new_password` + 单测；`ensure_admin` 首启随机口令/环境变量/本地兜底；第二轮：`validate_initial_admin_password` 强校验、env trim、`ON CONFLICT(username) DO NOTHING` 幂等并发首启（未入库随机口令不打印） |
| `crates/data2x-server/src/api/auth.rs` | 登录限流（进程内 `OnceLock<Mutex<HashMap>>` + `ConnectInfo` 对端 IP + 规范化账号键）、统一失败文案 + 假哈希、停用先验口令、`DATA2X_COOKIE_SECURE` 显式开关、Cookie/TTL 同 clamp、`Retry-After`、DB 故障 500、守卫角色授权（见 `security-rbac.md`）、`change_password`/`create_user`/`update_user` 调 `validate_new_password`、测试模块 |
| `crates/data2x-server/src/authz.rs` | `masks_for` 返回 `Result`（fail-closed 由调用方处理）；模块文档补充集中授权语义 |
| `crates/data2x-server/src/boot.rs` | `into_make_service_with_connect_info::<SocketAddr>()`（限流取 TCP 对端）；第二轮 `insecure_cookie_warning` 仅对 `all`/`control` 告警 |
| `crates/data2x-server/src/error.rs` | （既有）`retry_after_ms` → `Retry-After` 头，本模块复用 |
| `crates/data2x-server/src/state.rs` / `README.md` | 由 lead 更新：`DATA2X_SESSION_HOURS` 默认 168、clamp 说明；`DATA2X_COOKIE_SECURE` 默认 off；`AUTH=off` 风险；初始 admin 行为 |

未改动（由其它队友负责，或保持原样）：`api/probe.rs`（已有 handler 级
`require_admin`，本次只登记策略表）、`api/dataapi.rs`/`api/mcp.rs`（API Key 体系）、
`engine/*`、`connections.rs`/`db.rs`（除共享调用方错误语义适配）。
