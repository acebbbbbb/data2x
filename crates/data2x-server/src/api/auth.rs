//! 登录 / 会话 / 账号管理，以及全局访问守卫（SEC-02 / SEC-06）。
//!
//! ## 守卫怎么工作
//!
//! `guard` 是挂在最外层的全局中间件（见 `boot::serve`）。它在 axum 路由匹配之后
//! 运行，所以能拿到 [`axum::extract::MatchedPath`]（路由表里登记的那条 pattern，
//! 如 `/api/jobs/{id}`），拿它去 [`crate::api::policy`] 的显式策略表里查：
//!
//! 1. `DATA2X_AUTH=off`：整条链路旁路（本地开发用；生产禁用，见 docs）；
//! 2. 非 `/api/*`：静态资源、`/open/*`（API Key 自己鉴权）、`/mcp`、`/internal/*`
//!    （内部令牌自己鉴权）、`/metrics` 不经过 session 守卫；
//! 3. `/api/*`：必须有 `MatchedPath`，且 `(方法, MatchedPath)` 在策略表里；不在表里
//!    的默认 403（fail-closed）——不会因为「忘了登记」而放行；
//! 4. 公开策略（登录 / 健康检查）直接放行；其余先验会话，再按角色判：
//!    - `Public`：任意人；
//!    - `SelfOnly`：任一有效会话（me / logout / password / perms/me）；
//!    - `Editor`：admin / editor（任务与运行只读元数据）；
//!    - `Member`：admin / editor / viewer，到 handler 里再按表做 `can_read` 与列脱敏
//!      （指标读取）；
//!    - `Admin`：仅 admin（写操作、凭据、备份、探针、用户/权限……）。
//!
//! 未知角色（不是 admin/editor/viewer 的脏值）对任何非 Public 策略都拒绝。
//! 认证关闭时角色授权也不生效（没有会话可查），这是 `DATA2X_AUTH=off` 的已知语义。
//!
//! 为什么把角色收紧写成集中策略而不是每个 handler 各自检查：handler 里可以漏，
//! 新接口默认继承「已登录就放行」；集中表 + 源码扫描测试让漏登记在 CI 就失败，
//! 线上未登记的 `/api/*` 一律 403。个别 handler 仍保留 `require_admin` 作为第二道
//! 闸门（指标写/预览、物化视图写、备份、探针等），纵深防御。
//!
//! ## 会话与 Cookie
//!
//! 会话是随机 32 字节 token（Cookie 与响应体里是原始值），**库里只存它的 SHA-256
//! 摘要**（`sha256:<hex>`，见 `auth::session_token_hash`）；旧版明文行启动时清空。
//! 登录成功同时下发 Cookie 和响应体里的 token（给脚本用）。Cookie 固定
//! `HttpOnly; SameSite=Lax`；`Secure`
//! 由显式配置 `DATA2X_COOKIE_SECURE=on|off` 控制，默认 off —— 反向代理终止 TLS 时
//! 服务端看到的 scheme 恒为 http、`X-Forwarded-Proto` 可被客户端伪造，所以这里
//! **不自动猜**，部署在 HTTPS 上必须显式打开（见 docs/security-auth-hardening.md）。
//! Cookie 的 `Max-Age` 与服务端 `expires_at` 共用 `auth::clamp_session_hours`。
//!
//! ## 口令
//!
//! 登录只验哈希，不套用新口令策略（老账号的短口令仍能登录、再自行改掉）。
//! 创建账号、管理员重置口令、本人改密走 `auth::validate_new_password`（≥12 字符、
//! 拒绝常见弱口令/重复/连续/含账号名）。登录失败统一提示「账号或口令不对」，
//! 不再先暴露「账号已停用」；账号不存在时也做一次等价 PBKDF2 计算，避免靠响应
//! 耗时枚举账号。登录失败按「来源 IP + 规范化账号名」限流（5 次失败锁 15 分钟，
//! 窗口 15 分钟），见下方进程内限流器。

use crate::api::policy::{self, Access};
use crate::auth::{self, User};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::{ConnectInfo, MatchedPath, Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Mutex, OnceLock};

pub const COOKIE: &str = "d2x_session";

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/me", get(me))
        .route("/api/auth/password", post(change_password))
        .route("/api/users", get(list_users).post(create_user))
        .route("/api/users/{id}", put(update_user).delete(delete_user))
}

/// 从 Cookie 或 `Authorization: Bearer` 里取 token。
pub fn token_of(h: &HeaderMap) -> Option<String> {
    if let Some(v) = h.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        if let Some(t) = v.strip_prefix("Bearer ") {
            let t = t.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    let raw = h.get(header::COOKIE).and_then(|v| v.to_str().ok())?;
    for part in raw.split(';') {
        let part = part.trim();
        if let Some(v) = part.strip_prefix(&format!("{COOKIE}=")) {
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

/// 会话 → 当前用户。
///
/// 返回 `Ok(None)` 只表示「没有有效会话」（没带 token / token 无效 / 过期 / 账号停用）；
/// 数据库故障是 `Err`，由调用方 fail-closed（守卫 500、handler 500/401），不能被
/// 当成「已登录」或静默吞掉。以前这里把 DB 错误折成 `None`，调用方无从区分。
pub async fn user_of(st: &AppState, h: &HeaderMap) -> anyhow::Result<Option<User>> {
    let Some(t) = token_of(h) else {
        return Ok(None);
    };
    auth::session_user(&st.db, &t).await
}

fn unauthenticated() -> ApiError {
    ApiError::new(StatusCode::UNAUTHORIZED, "未登录或会话已过期，请重新登录")
}

/// 会话查询失败：记日志（含底层错误），对客户端只回固定文案，不泄露 SQL/表结构。
fn session_lookup_failed(e: anyhow::Error) -> ApiError {
    tracing::error!(error = %e, "查询会话失败，拒绝请求");
    ApiError::new(
        StatusCode::INTERNAL_SERVER_ERROR,
        "会话校验失败，请稍后重试",
    )
}

/// 必须已登录：`Ok(None)` → 401，DB 错 → 500。
async fn current_user(st: &AppState, h: &HeaderMap) -> ApiResult<User> {
    match user_of(st, h).await {
        Ok(Some(u)) => Ok(u),
        Ok(None) => Err(unauthenticated()),
        Err(e) => Err(session_lookup_failed(e)),
    }
}

fn need_admin(u: &User) -> ApiResult<()> {
    if u.role == "admin" {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "只有管理员能做这个操作",
        ))
    }
}

/// 给「仅管理员」handler 用的入口检查：认证关闭时放行，未登录 401，非 `admin` 403，
/// 会话查询失败 500。全局 `guard` 已经按策略表挡过一次，这里是纵深第二道闸门
/// （指标写/预览、物化视图写、备份、探针、对外接口管理等敏感 handler 都走它）。
pub async fn require_admin(st: &AppState, h: &HeaderMap) -> ApiResult<()> {
    require_admin_actor(st, h).await.map(|_| ())
}

/// 与 `require_admin` 同一道闸门；额外返回操作者，供管理操作审计记录「谁改的」。
/// 本地开发关闭认证时没有操作者，返回 `None`（由审计写入方记为 `local`）。
pub async fn require_admin_actor(st: &AppState, h: &HeaderMap) -> ApiResult<Option<User>> {
    if !st.cfg.auth_on {
        return Ok(None);
    }
    let u = current_user(st, h).await?;
    need_admin(&u)?;
    Ok(Some(u))
}

fn deny(status: StatusCode, message: &'static str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

/// 全局守卫：认证 → 集中策略查表 → 角色判定。默认拒绝（fail-closed）。
///
/// 运行在路由匹配之后（`Router::layer`），`MatchedPath` 是 axum 路由表登记的
/// pattern，而不是原始 URI，所以 `//api/jobs`、尾斜杠、`%2e%2e` 之类变体不会
/// 拼出另一条「看起来像白名单」的路径：匹配不上任何路由就根本到不了这里；
/// 匹配上哪条路由就按哪一行的策略判。
pub async fn guard(State(st): State<AppState>, req: Request, next: Next) -> Response {
    // 没启认证（本地开发 / 内网可信）直接过。生产禁用 DATA2X_AUTH=off，见文档。
    if !st.cfg.auth_on {
        return next.run(req).await;
    }
    let path = req.uri().path().to_string();
    // 非 /api：静态资源与前端路由（登录页必须能打开）、/open/*（API Key）、/mcp
    // （API Key）、/internal/*（内部令牌）、/metrics 各有自己的机制，不走 session。
    if !path.starts_with("/api/") {
        return next.run(req).await;
    }
    let Some(matched) = req
        .extensions()
        .get::<MatchedPath>()
        .map(|m| m.as_str().to_string())
    else {
        // 有 /api/ 前缀但没有路由 pattern（例如落到 fallback）。默认拒绝。
        return deny(StatusCode::FORBIDDEN, "接口未在访问策略中登记，已拒绝");
    };
    let Some(access) = policy::classify(req.method(), &matched) else {
        // 路由存在但策略表没有登记：宁可 403 也不默认放行。
        return deny(StatusCode::FORBIDDEN, "接口未在访问策略中登记，已拒绝");
    };
    if access == Access::Public {
        return next.run(req).await;
    }
    let user = match user_of(&st, req.headers()).await {
        Ok(Some(u)) => u,
        Ok(None) => return deny(StatusCode::UNAUTHORIZED, "未登录或会话已过期，请重新登录"),
        Err(e) => {
            tracing::error!(error = %e, "查询会话失败，拒绝请求");
            return deny(
                StatusCode::INTERNAL_SERVER_ERROR,
                "会话校验失败，请稍后重试",
            );
        }
    };
    if !policy::allows(access, &user.role) {
        // 不告诉调用方「需要什么角色」，避免给探测者额外信息；日志里记一条。
        tracing::warn!(
            user = %user.username,
            role = %user.role,
            method = %req.method(),
            path = %matched,
            "角色无权访问该接口，已拒绝"
        );
        return deny(StatusCode::FORBIDDEN, "当前账号无权访问该接口");
    }
    next.run(req).await
}

// ---- 登录失败限流（SEC-06，进程内） ----

/// 连续失败达到这个次数就锁定。
const LOGIN_MAX_FAILS: u32 = 5;
/// 计数窗口：距首次失败超过 15 分钟则重新计数。
const LOGIN_WINDOW_SECS: i64 = 15 * 60;
/// 触发阈值后锁定的时长（秒）。
const LOGIN_LOCK_SECS: i64 = 15 * 60;

/// 统一登录失败文案：账号不存在、口令错误、账号停用（口令错误时）都返回同一句，
/// 不给枚举账号留口子。账号已停用但**口令正确**时会另外回 403（见 `login`）。
pub const LOGIN_FAIL_MESSAGE: &str = "账号或口令不对";

#[derive(Debug, Clone, Copy)]
struct LoginEntry {
    fails: u32,
    window_start: i64,
    locked_until: i64,
}

/// 进程内登录限流表。键是 `来源 IP + "|" + 规范化账号名`。
///
/// 为什么是进程内而不是放 AppState / SQLite：
/// - 放 AppState 要改 `state.rs`（不在本次安全整改的写入范围里），且各服务进程
///   本来就是独立的；登录入口只在控制面（以及单体）上，其他拆分服务没有 `/api/auth/login`。
/// - 放 SQLite 会给每次登录加写事务，还让攻击者能用登录失败把库写满。
///
/// 边界（必须在运维文档里写明）：只在**本进程内**生效，单实例部署能挡住暴力破解；
/// 多副本 / 多进程 / 重启后计数清零，不能当分布式限流用——那需要网关/WAF 或共享
/// 存储（Redis）层做全局限流。来源 IP 默认取 TCP 对端地址（`ConnectInfo`），**不采信**
/// `X-Forwarded-For` / `X-Real-IP`（可被客户端伪造，按它计数等于没限流）。只有对端
/// 落在显式配置的 `DATA2X_TRUSTED_PROXIES` CIDR 内时才按从右往左的可信代理链解析
/// 转发头（见 `state::resolve_client_ip`）；反向代理部署必须把代理地址写进该变量，
/// 否则所有请求的 peer 都是代理 IP，只能按「代理 IP+账号」限制单账号。
fn login_limiter() -> &'static Mutex<HashMap<String, LoginEntry>> {
    static LIMITER: OnceLock<Mutex<HashMap<String, LoginEntry>>> = OnceLock::new();
    LIMITER.get_or_init(|| Mutex::new(HashMap::new()))
}

fn limiter_key(peer: &str, username: &str) -> String {
    format!("{peer}|{}", username.trim().to_lowercase())
}

/// 当前是否被锁：`Some(秒)` 表示还要等这么久，`None` 表示可以尝试。
/// 顺手清理过期条目，避免长期运行时 map 随尝试过的账号无限增长。
fn limiter_wait_secs(key: &str, now: i64) -> Option<u64> {
    let mut map = login_limiter().lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, e| e.locked_until > now || now - e.window_start < LOGIN_WINDOW_SECS);
    let e = map.get(key)?;
    if e.locked_until > now {
        Some((e.locked_until - now).max(1) as u64)
    } else {
        None
    }
}

/// 记一次失败：窗口内累计到 `LOGIN_MAX_FAILS` 就锁定 `LOGIN_LOCK_SECS` 秒。
/// 已锁定期间的失败不延长锁定（否则攻击者可以让合法用户永远解不开）。
fn limiter_record_failure(key: &str, now: i64) {
    let mut map = login_limiter().lock().unwrap_or_else(|e| e.into_inner());
    let e = map.entry(key.to_string()).or_insert(LoginEntry {
        fails: 0,
        window_start: now,
        locked_until: 0,
    });
    if now - e.window_start >= LOGIN_WINDOW_SECS {
        *e = LoginEntry {
            fails: 0,
            window_start: now,
            locked_until: 0,
        };
    }
    if e.locked_until > now {
        return;
    }
    e.fails = e.fails.saturating_add(1);
    if e.fails >= LOGIN_MAX_FAILS {
        e.locked_until = now + LOGIN_LOCK_SECS;
        e.fails = 0;
    }
}

/// 登录成功：清掉这个 (IP, 账号) 的失败记录。
fn limiter_clear(key: &str) {
    let mut map = login_limiter().lock().unwrap_or_else(|e| e.into_inner());
    map.remove(key);
}

/// 单测用：清空整张限流表，避免用例之间互相影响。
#[cfg(test)]
pub(crate) fn reset_login_limiter() {
    login_limiter()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

/// 一次性的「假口令哈希」：账号不存在时也跑一遍同样代价的 PBKDF2，抹平
/// 「账号不存在」与「口令错误」的响应时间差（计时枚举账号）。只在首次需要时计算。
fn dummy_password_hash() -> &'static str {
    static DUMMY: OnceLock<String> = OnceLock::new();
    DUMMY.get_or_init(|| auth::hash_password("data2x-dummy-password-never-used"))
}

/// 登录请求的 TCP 对端地址。没有 `ConnectInfo` 时返回 `None`（解析为 `"unknown"`）。
fn peer_addr(ci: Option<Extension<ConnectInfo<SocketAddr>>>) -> Option<std::net::IpAddr> {
    ci.map(|Extension(ConnectInfo(addr))| addr.ip())
}

// ---- Cookie ----

/// `Secure` 是否开启：只认显式配置 `DATA2X_COOKIE_SECURE=on|1|true`，默认关。
///
/// 不支持 `auto`：反向代理终止 TLS 时 axum 看到的 scheme 恒为 http，想「自动」
/// 只能信 `X-Forwarded-Proto`，而它可被客户端伪造；猜错的代价（Cookie 明文走
/// HTTP）比显式配置漏配更大。HTTPS 部署必须配 `on`，文档已写明。
pub fn cookie_secure_enabled() -> bool {
    match std::env::var("DATA2X_COOKIE_SECURE") {
        Ok(v) => matches!(v.trim().to_ascii_lowercase().as_str(), "on" | "1" | "true"),
        Err(_) => false,
    }
}

/// 构造登录会话 Cookie。`Max-Age` 与 `create_session` 的 `expires_at` 用同一个
/// `clamp_session_hours`，不会再出现「库里 1 小时、浏览器 90 天」。
pub fn session_cookie_value(token: &str, hours: i64, secure: bool) -> String {
    let max_age = auth::clamp_session_hours(hours) * 3600;
    let base = format!("{COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}");
    if secure {
        format!("{base}; Secure")
    } else {
        base
    }
}

fn session_cookie(token: &str, hours: i64) -> String {
    session_cookie_value(token, hours, cookie_secure_enabled())
}

/// 退出登录时把 Cookie 清掉（`Max-Age=0`），属性与下发时保持一致（含 `Secure`）。
pub fn clear_session_cookie(secure: bool) -> String {
    let base = format!("{COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
    if secure {
        format!("{base}; Secure")
    } else {
        base
    }
}

#[derive(Deserialize)]
struct LoginIn {
    username: String,
    password: String,
}

async fn login(
    State(st): State<AppState>,
    ci: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(input): Json<LoginIn>,
) -> ApiResult<Response> {
    let raw_username = input.username.trim();
    let normalized = raw_username.to_lowercase();
    // P2-03：限流 key 与会话 ip 用同一个解析结果。默认只认 socket 对端；仅当对端是
    // DATA2X_TRUSTED_PROXIES 里的可信代理时才按多级代理链解析 XFF / X-Real-IP。
    let client = crate::state::resolve_client_ip(peer_addr(ci), &headers);
    let key = limiter_key(&client, &normalized);
    let now = chrono::Utc::now().timestamp();

    // 1) 先看是否已被锁定（在查库、验密之前，避免被锁的请求继续消耗 PBKDF2）。
    if st.cfg.auth_on {
        if let Some(wait) = limiter_wait_secs(&key, now) {
            let mut err = ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "登录失败次数过多，请稍后再试",
            );
            err.retry_after_ms = Some(wait.saturating_mul(1000));
            return Err(err);
        }
    }

    // 2) 查账号。DB 故障是 500，不是「账号不存在」。
    let found = auth::find_by_name(&st.db, raw_username)
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "登录时查询账号失败");
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "登录服务暂时不可用，请稍后再试",
            )
        })?;
    let Some((user, hash)) = found else {
        // 账号不存在也做一次等价 PBKDF2，避免用响应时间枚举账号。
        // 假口令哈希的首次计算 + 校验都放到 blocking 池，不占 tokio worker。
        let pw = input.password.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _ = auth::verify_password(&pw, dummy_password_hash());
        })
        .await;
        if st.cfg.auth_on {
            limiter_record_failure(&key, now);
        }
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, LOGIN_FAIL_MESSAGE));
    };

    // 3) 先验口令、再判停用：停用状态只对「口令正确的人」可见，避免用 403/401
    //    的差异枚举出哪些账号存在且被停用。
    //    PBKDF2 在 blocking 池里跑；JoinError 必须报 500，不能伪装成口令错误。
    let pw_ok = auth::verify_password_async(input.password.clone(), hash)
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "登录口令校验任务异常");
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "登录服务暂时不可用，请稍后再试",
            )
        })?;
    if !pw_ok {
        if st.cfg.auth_on {
            limiter_record_failure(&key, now);
        }
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, LOGIN_FAIL_MESSAGE));
    }
    if !user.enabled {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "这个账号已被停用"));
    }
    if st.cfg.auth_on {
        limiter_clear(&key);
    }

    // 4) 建会话。TTL 在 create_session 里 clamp，Cookie 用同一个 clamp 后的值。
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .chars()
        .take(200)
        .collect::<String>();
    let token = auth::create_session(&st.db, user.id, st.cfg.session_hours, &ua, &client)
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "创建会话失败");
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "登录服务暂时不可用，请稍后再试",
            )
        })?;
    auth::touch_login(&st.db, user.id).await;
    let cookie = session_cookie(&token, st.cfg.session_hours);
    let mut resp = Json(json!({ "ok": true, "token": token, "user": user })).into_response();
    if let Ok(v) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().append(header::SET_COOKIE, v);
    }
    Ok(resp)
}

async fn logout(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    if let Some(t) = token_of(&headers) {
        auth::drop_session(&st.db, &t).await;
    }
    let clear = clear_session_cookie(cookie_secure_enabled());
    let mut resp = Json(json!({ "ok": true })).into_response();
    match HeaderValue::from_str(&clear) {
        Ok(v) => {
            resp.headers_mut().append(header::SET_COOKIE, v);
        }
        Err(e) => {
            tracing::warn!(error = %e, "清 Cookie 头构造失败");
        }
    }
    Ok(resp)
}

async fn me(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let u = current_user(&st, &headers).await?;
    Ok(Json(json!({ "user": u, "auth": st.cfg.auth_on })))
}

#[derive(Deserialize)]
struct PwIn {
    old_password: String,
    new_password: String,
}

async fn change_password(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<PwIn>,
) -> ApiResult<Json<Value>> {
    let me = current_user(&st, &headers).await?;
    let found = auth::find_by_name(&st.db, &me.username)
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "改密时查询账号失败");
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "服务暂时不可用，请稍后再试",
            )
        })?;
    let Some((_, hash)) = found else {
        return Err(ApiError::not_found("账号不存在"));
    };
    let old_ok = auth::verify_password_async(input.old_password.clone(), hash)
        .await
        .map_err(ApiError::internal)?;
    if !old_ok {
        return Err(ApiError::bad_request("原口令不对"));
    }
    // 新口令策略只在「新设」时生效；改密成功会踢掉该账号所有旧会话（含当前），
    // 需要用新口令重新登录——保持原有安全语义。
    auth::validate_new_password(&me.username, &input.new_password)
        .map_err(ApiError::bad_request)?;
    auth::set_password(&st.db, me.id, &input.new_password)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(json!({ "ok": true })))
}

async fn list_users(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = current_user(&st, &headers).await?;
    need_admin(&me)?;
    let rows: Vec<(i64, String, String, i64, Option<String>)> = sqlx::query_as(
        "SELECT id, username, role, enabled, last_login_at FROM app_user ORDER BY id",
    )
    .fetch_all(&st.db)
    .await
    .map_err(ApiError::internal)?;
    let items: Vec<Value> = rows
        .into_iter()
        .map(|(id, username, role, enabled, last)| {
            json!({ "id": id, "username": username, "role": role,
                    "enabled": enabled != 0, "last_login_at": last })
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
struct UserIn {
    username: Option<String>,
    password: Option<String>,
    role: Option<String>,
    enabled: Option<bool>,
}

fn norm_role(r: &str) -> ApiResult<String> {
    let r = r.trim().to_ascii_lowercase();
    if matches!(r.as_str(), "admin" | "editor" | "viewer") {
        Ok(r)
    } else {
        Err(ApiError::bad_request("角色只能是 admin / editor / viewer"))
    }
}

async fn create_user(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<UserIn>,
) -> ApiResult<Json<Value>> {
    let me = current_user(&st, &headers).await?;
    need_admin(&me)?;
    let username = input.username.unwrap_or_default().trim().to_string();
    if username.is_empty() {
        return Err(ApiError::bad_request("账号不能为空"));
    }
    let pw = input.password.unwrap_or_default();
    // 新设口令走统一策略（≥12 字符、弱口令/重复/连续/含账号名），错误文案直接回给管理员。
    auth::validate_new_password(&username, &pw).map_err(ApiError::bad_request)?;
    let role = norm_role(input.role.as_deref().unwrap_or("editor"))?;
    // PBKDF2 哈希放到 blocking 池执行，避免建用户时阻塞 tokio worker。
    let hash = auth::hash_password_async(pw)
        .await
        .map_err(ApiError::internal)?;
    let now = crate::db::now();
    let res = sqlx::query(
        "INSERT INTO app_user (username, password_hash, role, enabled, created_at, updated_at) \
         VALUES (?,?,?,?,?,?)",
    )
    .bind(&username)
    .bind(&hash)
    .bind(&role)
    .bind(if input.enabled.unwrap_or(true) { 1 } else { 0 })
    .bind(&now)
    .bind(&now)
    .execute(&st.db)
    .await;
    match res {
        Ok(_) => Ok(Json(json!({ "ok": true }))),
        Err(e) => Err(ApiError::bad_request(format!(
            "创建失败（账号可能已存在）：{e}"
        ))),
    }
}

async fn update_user(
    State(st): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Json(input): Json<UserIn>,
) -> ApiResult<Json<Value>> {
    let me = current_user(&st, &headers).await?;
    need_admin(&me)?;
    if let Some(pw) = input.password.as_deref() {
        // 需要目标账号名来校验「口令不能包含账号名」；同时把「改一个不存在的
        // 用户」从静默成功变成 404。
        let target: Option<String> =
            sqlx::query_scalar("SELECT username FROM app_user WHERE id = ?")
                .bind(id)
                .fetch_optional(&st.db)
                .await
                .map_err(ApiError::internal)?;
        let Some(target) = target else {
            return Err(ApiError::not_found("账号不存在"));
        };
        auth::validate_new_password(&target, pw).map_err(ApiError::bad_request)?;
        auth::set_password(&st.db, id, pw)
            .await
            .map_err(ApiError::internal)?;
    }
    if let Some(r) = input.role.as_deref() {
        let role = norm_role(r)?;
        sqlx::query("UPDATE app_user SET role = ?, updated_at = ? WHERE id = ?")
            .bind(&role)
            .bind(crate::db::now())
            .bind(id)
            .execute(&st.db)
            .await
            .map_err(ApiError::internal)?;
    }
    if let Some(en) = input.enabled {
        // 不允许停用自己，避免把自己锁在外面
        if id == me.id && !en {
            return Err(ApiError::bad_request("不能停用当前登录的账号"));
        }
        sqlx::query("UPDATE app_user SET enabled = ?, updated_at = ? WHERE id = ?")
            .bind(if en { 1 } else { 0 })
            .bind(crate::db::now())
            .bind(id)
            .execute(&st.db)
            .await
            .map_err(ApiError::internal)?;
    }
    Ok(Json(json!({ "ok": true })))
}

async fn delete_user(
    State(st): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> ApiResult<Json<Value>> {
    let me = current_user(&st, &headers).await?;
    need_admin(&me)?;
    if id == me.id {
        return Err(ApiError::bad_request("不能删除当前登录的账号"));
    }
    // 只有删的是管理员时才需要「至少留一个」；删 viewer/editor 不该被这条挡住。
    // （线上踩过：库里只有一个 admin，于是任何用户都删不掉。）
    let target_role: Option<String> = sqlx::query_scalar("SELECT role FROM app_user WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .map_err(ApiError::internal)?;
    if target_role.as_deref() == Some("admin") {
        let admins: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM app_user WHERE role='admin' AND enabled=1")
                .fetch_one(&st.db)
                .await
                .map_err(ApiError::internal)?;
        if admins <= 1 {
            return Err(ApiError::bad_request("至少要保留一个启用的管理员"));
        }
    }
    sqlx::query("DELETE FROM app_user WHERE id = ?")
        .bind(id)
        .execute(&st.db)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Method, Request};
    use axum::middleware::from_fn_with_state;
    use std::sync::Arc;
    use tower::ServiceExt;

    // PT-10：进程内限流表、`DATA2X_COOKIE_SECURE`/`DATA2X_TRUSTED_PROXIES` 与
    // `DATA2X_DBT_DIR`/`DATA2X_DB` 都是进程级全局状态；统一使用 crate 级
    // `paths::TEST_ENV_LOCK` 串行化，避免本模块与 `api::system::tests`、`paths::tests`
    // 并行时互相污染（此前各模块用私有锁，彼此不互斥）。

    fn settings(auth_on: bool, session_hours: i64) -> Arc<crate::state::Settings> {
        Arc::new(crate::state::Settings {
            engine: "native".into(),
            st_url: "http://127.0.0.1:1".into(),
            work_dir: std::env::temp_dir()
                .join("d2x-auth-tests")
                .to_string_lossy()
                .to_string(),
            retries: 0,
            poll_ms: 1000,
            webhook: None,
            webhook_kind: "dingtalk".into(),
            webhook_on: "fail".into(),
            max_runs: 1,
            role: "all".into(),
            internal_token: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                .into(),
            executor_url: None,
            notify_url: None,
            deps: vec![],
            auth_on,
            session_hours,
        })
    }

    async fn test_state(auth_on: bool, session_hours: i64) -> (AppState, std::path::PathBuf) {
        let path = std::env::temp_dir().join(format!(
            "d2x-auth-test-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let db = crate::db::open(path.to_str().unwrap()).await.unwrap();
        let st = AppState {
            db,
            st: crate::engine::seatunnel::StClient::new("http://127.0.0.1:1".to_string()),
            native: Arc::new(crate::engine::native::Hub::new()),
            running: Default::default(),
            sem: Arc::new(tokio::sync::Semaphore::new(1)),
            gate: Arc::new(crate::engine::resource::Gate::new()),
            limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
            cfg: settings(auth_on, session_hours),
        };
        (st, path)
    }

    fn cleanup(path: &std::path::Path) {
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
    }

    /// 直接插一个账号（不走 API，便于造老口令/停用账号/任意角色）。
    async fn add_user(
        st: &AppState,
        username: &str,
        password: &str,
        role: &str,
        enabled: bool,
    ) -> i64 {
        let now = crate::db::now();
        sqlx::query(
            "INSERT INTO app_user (username, password_hash, role, enabled, created_at, updated_at) \
             VALUES (?,?,?,?,?,?)",
        )
        .bind(username)
        .bind(auth::hash_password(password))
        .bind(role)
        .bind(if enabled { 1 } else { 0 })
        .bind(&now)
        .bind(&now)
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid()
    }

    async fn token_for(st: &AppState, user_id: i64) -> String {
        auth::create_session(&st.db, user_id, st.cfg.session_hours, "test", "127.0.0.1")
            .await
            .unwrap()
    }

    async fn call(
        app: &Router,
        method: Method,
        uri: &str,
        token: Option<&str>,
        body: Option<&str>,
    ) -> (StatusCode, HeaderMap, String) {
        let mut req = Request::builder().method(method).uri(uri);
        if let Some(t) = token {
            req = req.header("authorization", format!("Bearer {t}"));
        }
        let req = if let Some(b) = body {
            req.header("content-type", "application/json")
                .body(Body::from(b.to_string()))
                .unwrap()
        } else {
            req.body(Body::empty()).unwrap()
        };
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let headers = resp.headers().clone();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        (status, headers, String::from_utf8_lossy(&bytes).to_string())
    }

    // ---- Cookie / TTL ----

    #[test]
    fn cookie_max_age_and_ttl_share_the_same_clamp() {
        // 0 / 负数 → 1 小时
        let c = session_cookie_value("tok", 0, false);
        assert!(c.contains("Max-Age=3600"), "{c}");
        assert!(c.contains("HttpOnly"));
        assert!(c.contains("SameSite=Lax"));
        assert!(c.contains("Path=/"));
        assert!(!c.contains("Secure"), "默认不应擅自加 Secure：{c}");
        // 超上限 → 2160 小时
        let c = session_cookie_value("tok", i64::MAX, false);
        assert!(c.contains(&format!("Max-Age={}", 2160 * 3600)), "{c}");
        // 正常值原样
        assert!(session_cookie_value("tok", 24, false).contains("Max-Age=86400"));
        // Secure 只在显式参数为 true 时出现
        let c = session_cookie_value("tok", 24, true);
        assert!(c.contains("; Secure"), "{c}");
        // 清理 Cookie 与下发属性一致
        let c = clear_session_cookie(false);
        assert!(c.starts_with("d2x_session=;"), "{c}");
        assert!(c.contains("Max-Age=0"));
        assert!(!c.contains("Secure"));
        let c = clear_session_cookie(true);
        assert!(c.contains("Max-Age=0") && c.contains("; Secure"));
    }

    #[tokio::test]
    async fn cookie_secure_env_is_explicit_only() {
        let _serial = crate::paths::TEST_ENV_LOCK.lock().await;
        let saved = std::env::var("DATA2X_COOKIE_SECURE").ok();
        std::env::remove_var("DATA2X_COOKIE_SECURE");
        assert!(!cookie_secure_enabled(), "未设置时默认关");
        for on in ["on", "ON", " on ", "1", "true", "TRUE"] {
            std::env::set_var("DATA2X_COOKIE_SECURE", on);
            assert!(cookie_secure_enabled(), "{on:?} 应开启 Secure");
        }
        for off in ["off", "0", "false", "auto", "auto-on", "yes", ""] {
            std::env::set_var("DATA2X_COOKIE_SECURE", off);
            assert!(!cookie_secure_enabled(), "{off:?} 不应开启 Secure");
        }
        // 恢复现场
        match saved {
            Some(v) => std::env::set_var("DATA2X_COOKIE_SECURE", v),
            None => std::env::remove_var("DATA2X_COOKIE_SECURE"),
        }
    }

    // ---- 限流器纯逻辑 ----

    #[tokio::test]
    async fn limiter_locks_after_five_failures_within_window() {
        let _serial = crate::paths::TEST_ENV_LOCK.lock().await;
        let key = format!("unit-limiter-{}", std::process::id());
        let t0 = 1_800_000_000i64;
        limiter_clear(&key);
        for i in 0..4 {
            limiter_record_failure(&key, t0 + i);
            assert!(
                limiter_wait_secs(&key, t0 + i).is_none(),
                "第 {} 次失败后不应提前锁定",
                i + 1
            );
        }
        limiter_record_failure(&key, t0 + 4);
        let wait = limiter_wait_secs(&key, t0 + 4).expect("第 5 次失败后应锁定");
        assert!(
            wait <= LOGIN_LOCK_SECS as u64 && wait > LOGIN_LOCK_SECS as u64 - 2,
            "wait={wait}"
        );
        // 锁定期间的再次失败不延长锁定
        limiter_record_failure(&key, t0 + 100);
        let wait2 = limiter_wait_secs(&key, t0 + 100).unwrap();
        // 锁定在 t0+4 生效、到 t0+904 结束；t0+100 时还剩 804 秒。
        assert_eq!(
            wait2,
            wait - 96,
            "lock must not be extended by failures while locked"
        );
        // 锁定过期后恢复；再失败从 1 重新计数（窗口已过）
        let t_after = t0 + 4 + LOGIN_LOCK_SECS + 1;
        assert!(limiter_wait_secs(&key, t_after).is_none());
        limiter_record_failure(&key, t_after);
        assert!(limiter_wait_secs(&key, t_after).is_none());
        limiter_clear(&key);
        limiter_clear(&key);
        assert!(limiter_wait_secs(&key, t_after).is_none());
    }

    #[test]
    fn limiter_key_normalizes_username_and_keeps_peer_separate() {
        assert_eq!(limiter_key("1.2.3.4", " Alice "), "1.2.3.4|alice");
        assert_ne!(
            limiter_key("1.2.3.4", "alice"),
            limiter_key("5.6.7.8", "alice")
        );
        assert_eq!(
            limiter_key("1.2.3.4", "ALICE"),
            limiter_key("1.2.3.4", "alice")
        );
    }

    // ---- 守卫 + 策略表：Router 级角色矩阵（dummy handler，覆盖 5 种访问级别） ----

    async fn ok() -> &'static str {
        "ok"
    }

    fn matrix_router(st: &AppState) -> Router {
        Router::new()
            .route("/api/jobs", get(ok).post(ok))
            .route("/api/jobs/{id}", get(ok))
            .route("/api/overview", get(ok))
            .route("/api/users", get(ok).post(ok))
            .route("/api/connections/{id}", get(ok))
            .route("/api/mv/{name}/refresh", post(ok))
            .route("/api/metrics", get(ok).post(ok))
            .route("/api/metrics/{id}/query", post(ok))
            .route("/api/metrics/preview", post(ok))
            .route("/api/auth/me", get(ok))
            .route("/api/auth/login", post(ok))
            .route("/api/auth/logout", post(ok))
            .route("/api/perms/me", get(ok))
            .route("/api/health", get(ok))
            .route("/api/secret", get(ok))
            .layer(from_fn_with_state(st.clone(), guard))
            .with_state(st.clone())
    }

    #[tokio::test]
    async fn router_role_matrix() {
        let _serial = crate::paths::TEST_ENV_LOCK.lock().await;
        reset_login_limiter();
        let (st, path) = test_state(true, 24).await;
        let admin = add_user(&st, "matrix_admin", "Tiger-Rain-2026!", "admin", true).await;
        let editor = add_user(&st, "matrix_editor", "Tiger-Rain-2026!", "editor", true).await;
        let viewer = add_user(&st, "matrix_viewer", "Tiger-Rain-2026!", "viewer", true).await;
        let weird = add_user(&st, "matrix_root", "Tiger-Rain-2026!", "root", true).await;
        let t_admin = token_for(&st, admin).await;
        let t_editor = token_for(&st, editor).await;
        let t_viewer = token_for(&st, viewer).await;
        let t_weird = token_for(&st, weird).await;
        let app = matrix_router(&st);

        let get = |uri: &'static str| (Method::GET, uri);
        let post = |uri: &'static str| (Method::POST, uri);

        // (方法, 路径, admin, editor, viewer, 未登记角色)
        let cases: &[(Method, &str, u16, u16, u16, u16)] = &[
            // Editor（任务/运行元数据只读）
            (get("/api/jobs").0, "/api/jobs", 200, 200, 403, 403),
            (get("/api/jobs/1").0, "/api/jobs/1", 200, 200, 403, 403),
            (get("/api/overview").0, "/api/overview", 200, 200, 403, 403),
            // Admin（敏感）
            (get("/api/users").0, "/api/users", 200, 403, 403, 403),
            (post("/api/users").0, "/api/users", 200, 403, 403, 403),
            (
                get("/api/connections/1").0,
                "/api/connections/1",
                200,
                403,
                403,
                403,
            ),
            (
                post("/api/mv/m1/refresh").0,
                "/api/mv/m1/refresh",
                200,
                403,
                403,
                403,
            ),
            (post("/api/metrics").0, "/api/metrics", 200, 403, 403, 403),
            (
                post("/api/metrics/preview").0,
                "/api/metrics/preview",
                200,
                403,
                403,
                403,
            ),
            // Member（进 handler 再按表鉴权）
            (get("/api/metrics").0, "/api/metrics", 200, 200, 200, 403),
            (
                post("/api/metrics/1/query").0,
                "/api/metrics/1/query",
                200,
                200,
                200,
                403,
            ),
            // SelfOnly
            (get("/api/auth/me").0, "/api/auth/me", 200, 200, 200, 403),
            (get("/api/perms/me").0, "/api/perms/me", 200, 200, 200, 403),
            (
                post("/api/auth/logout").0,
                "/api/auth/logout",
                200,
                200,
                200,
                403,
            ),
            // Public
            (get("/api/health").0, "/api/health", 200, 200, 200, 200),
            (
                post("/api/auth/login").0,
                "/api/auth/login",
                200,
                200,
                200,
                200,
            ),
            // 路由存在但策略表未登记：admin 也 403（fail-closed）
            (get("/api/secret").0, "/api/secret", 403, 403, 403, 403),
            // 同路径的未登记方法：不能被「GET 已登记」带过
            (Method::DELETE, "/api/jobs", 403, 403, 403, 403),
        ];
        for (method, uri, a, e, v, w) in cases {
            for (label, token, want) in [
                ("admin", Some(t_admin.as_str()), *a),
                ("editor", Some(t_editor.as_str()), *e),
                ("viewer", Some(t_viewer.as_str()), *v),
                ("unregistered-role", Some(t_weird.as_str()), *w),
            ] {
                let (status, _, body) = call(&app, method.clone(), uri, token, None).await;
                assert_eq!(
                    status.as_u16(),
                    want,
                    "{label} {method} {uri} -> {status} body={body}"
                );
            }
        }

        // 匿名：公开路由放行；其余 401；未登记路由 403（策略先于认证判定）。
        let anon_cases: &[(Method, &str, u16)] = &[
            (Method::GET, "/api/health", 200),
            (Method::POST, "/api/auth/login", 200),
            (Method::GET, "/api/jobs", 401),
            (Method::GET, "/api/overview", 401),
            (Method::GET, "/api/users", 401),
            (Method::GET, "/api/metrics", 401),
            (Method::POST, "/api/metrics/1/query", 401),
            (Method::GET, "/api/auth/me", 401),
            (Method::GET, "/api/perms/me", 401),
            (Method::POST, "/api/mv/m1/refresh", 401),
            (Method::GET, "/api/secret", 403),
        ];
        for (method, uri, want) in anon_cases {
            let (status, _, body) = call(&app, method.clone(), uri, None, None).await;
            assert_eq!(status.as_u16(), *want, "anon {method} {uri} body={body}");
        }
        // 伪造/失效 token → 401；伪造的 admin 角色 token 不存在 → 401。
        let (status, _, _) = call(
            &app,
            Method::GET,
            "/api/users",
            Some("forged-token-0123456789abcdef"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        // Cookie 也能带会话。
        let req = Request::builder()
            .method(Method::GET)
            .uri("/api/overview")
            .header("cookie", format!("d2x_session={t_editor}"))
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::OK,
            "editor cookie 会话应通过 Editor 策略"
        );

        // 错误 JSON 形状统一：{"error": "..."}
        let (_, _, body) = call(
            &app,
            Method::GET,
            "/api/users",
            Some(t_editor.as_str()),
            None,
        )
        .await;
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["error"].as_str().unwrap().contains("无权"), "body={body}");
        let (_, _, body) = call(&app, Method::GET, "/api/jobs", None, None).await;
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(
            v["error"].as_str().unwrap().contains("未登录"),
            "body={body}"
        );

        cleanup(&path);
        reset_login_limiter();
    }

    #[tokio::test]
    async fn auth_off_bypasses_guard_and_role_checks() {
        let (st, path) = test_state(false, 24).await;
        let app = matrix_router(&st);
        // auth off：没有会话也放行（本地开发旁路），包括 Admin 路由与未登记路由。
        for (m, uri) in [
            (Method::GET, "/api/jobs"),
            (Method::GET, "/api/users"),
            (Method::POST, "/api/users"),
            (Method::POST, "/api/mv/m1/refresh"),
            (Method::GET, "/api/secret"),
        ] {
            let (status, _, body) = call(&app, m.clone(), uri, None, None).await;
            assert_eq!(status, StatusCode::OK, "auth-off {m} {uri} body={body}");
        }
        cleanup(&path);
    }

    // ---- login handler：统一错误、限流、Cookie、老口令兼容、停用账号 ----

    fn login_router(st: &AppState) -> Router {
        Router::new()
            .route("/api/auth/login", post(login))
            .route("/api/auth/logout", post(logout))
            .layer(from_fn_with_state(st.clone(), guard))
            .with_state(st.clone())
    }

    fn login_body(username: &str, password: &str) -> String {
        json!({ "username": username, "password": password }).to_string()
    }

    async fn login_call(
        app: &Router,
        username: &str,
        password: &str,
    ) -> (StatusCode, HeaderMap, Value) {
        let (status, headers, body) = call(
            app,
            Method::POST,
            "/api/auth/login",
            None,
            Some(&login_body(username, password)),
        )
        .await;
        let v: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        (status, headers, v)
    }

    #[tokio::test]
    async fn login_errors_are_uniform_and_do_not_reveal_disabled_accounts() {
        let _serial = crate::paths::TEST_ENV_LOCK.lock().await;
        reset_login_limiter();
        let (st, path) = test_state(true, 24).await;
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let u_ok = format!("login_err_ok_{suffix}");
        let u_off = format!("login_err_off_{suffix}");
        let u_missing = format!("login_err_missing_{suffix}");
        let good = "Tiger-Rain-2026!";
        add_user(&st, &u_ok, good, "editor", true).await;
        add_user(&st, &u_off, good, "editor", false).await;
        let app = login_router(&st);

        // 不存在的账号 与 存在的账号+错误口令：状态码/文案完全一致
        let (s1, _, b1) = login_call(&app, &u_missing, "Wrong-Pass-2026!").await;
        let (s2, _, b2) = login_call(&app, &u_ok, "Wrong-Pass-2026!").await;
        assert_eq!(s1, StatusCode::UNAUTHORIZED, "missing: {b1}");
        assert_eq!(s2, StatusCode::UNAUTHORIZED, "wrong pw: {b2}");
        assert_eq!(b1["error"], b2["error"]);
        assert_eq!(b1["error"], LOGIN_FAIL_MESSAGE);
        assert!(
            !b1.to_string().contains("不存在"),
            "不能暴露账号是否存在: {b1}"
        );

        // 停用账号 + 错误口令：仍然 401 统一文案，不暴露「停用」
        let (s3, _, b3) = login_call(&app, &u_off, "Wrong-Pass-2026!").await;
        assert_eq!(s3, StatusCode::UNAUTHORIZED);
        assert_eq!(b3["error"], LOGIN_FAIL_MESSAGE);

        // 停用账号 + 正确口令：口令正确后才告知 403 已停用
        let (s4, _, b4) = login_call(&app, &u_off, good).await;
        assert_eq!(s4, StatusCode::FORBIDDEN, "disabled: {b4}");
        assert!(b4["error"].as_str().unwrap().contains("停用"), "{b4}");

        // 老账号的短口令仍可登录（策略只约束新设）
        let suffix2 = format!("{suffix}_legacy");
        let u_legacy = format!("login_legacy_{suffix2}");
        add_user(&st, &u_legacy, "old1", "viewer", true).await;
        let (s5, h5, b5) = login_call(&app, &u_legacy, "old1").await;
        assert_eq!(
            s5,
            StatusCode::OK,
            "legacy short password should still log in: {b5}"
        );
        assert!(b5["token"].as_str().unwrap().len() >= 32);
        let cookie = h5.get("set-cookie").unwrap().to_str().unwrap();
        assert!(cookie.contains("d2x_session="), "{cookie}");
        assert!(cookie.contains("HttpOnly"), "{cookie}");
        assert!(
            cookie.contains("Max-Age=86400"),
            "session_hours=24: {cookie}"
        );
        // 登录响应里的 token 可用于后续会话
        let real = crate::api::routes()
            .layer(from_fn_with_state(st.clone(), guard))
            .with_state(st.clone());
        let (_, _, me_body) = call(
            &real,
            Method::GET,
            "/api/auth/me",
            Some(b5["token"].as_str().unwrap()),
            None,
        )
        .await;
        let me_v: Value = serde_json::from_str(&me_body).unwrap();
        assert_eq!(me_v["user"]["username"], u_legacy.as_str());

        cleanup(&path);
        reset_login_limiter();
    }

    #[tokio::test]
    async fn login_is_rate_limited_by_account_then_cleared_on_success() {
        let _serial = crate::paths::TEST_ENV_LOCK.lock().await;
        reset_login_limiter();
        let (st, path) = test_state(true, 24).await;
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let u = format!("login_limit_{suffix}");
        let good = "Tiger-Rain-2026!";
        add_user(&st, &u, good, "viewer", true).await;
        let app = login_router(&st);

        // 4 次错误：仍 401（未锁）
        for i in 0..4 {
            let (s, _, _) = login_call(&app, &u, "Wrong-Pass-2026!").await;
            assert_eq!(s, StatusCode::UNAUTHORIZED, "attempt {i}");
        }
        // 第 5 次错误 → 401 并触发锁定
        let (s5, _, _) = login_call(&app, &u, "Wrong-Pass-2026!").await;
        assert_eq!(s5, StatusCode::UNAUTHORIZED);
        // 锁定期间即使口令正确也 429 + Retry-After
        let (s6, h6, b6) = login_call(&app, &u, good).await;
        assert_eq!(s6, StatusCode::TOO_MANY_REQUESTS, "should be locked: {b6}");
        assert!(b6["error"].as_str().unwrap().contains("次数过多"), "{b6}");
        let retry: u64 = h6
            .get("retry-after")
            .expect("429 必须带 Retry-After")
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!(
            retry >= 1 && retry <= LOGIN_LOCK_SECS as u64,
            "retry-after={retry}"
        );

        // 账号名大小写/空白变体共享同一个限流桶（规范化后同 key）
        let (s7, _, _) = login_call(&app, &u.to_uppercase(), good).await;
        assert_eq!(s7, StatusCode::TOO_MANY_REQUESTS, "大小写变体不应绕过限流");

        // 不同账号不受影响（按 IP+账号隔离）
        let u2 = format!("login_limit_other_{suffix}");
        add_user(&st, &u2, good, "viewer", true).await;
        let (s8, h8, b8) = login_call(&app, &u2, good).await;
        assert_eq!(
            s8,
            StatusCode::OK,
            "other account should not be locked: {b8}"
        );
        assert!(h8.get("set-cookie").is_some());
        // 成功登录后该账号计数清零：再试一次仍成功
        let (s9, _, _) = login_call(&app, &u2, good).await;
        assert_eq!(s9, StatusCode::OK);

        cleanup(&path);
        reset_login_limiter();
    }

    #[tokio::test]
    async fn login_cookie_gets_secure_flag_when_configured() {
        let _serial = crate::paths::TEST_ENV_LOCK.lock().await;
        reset_login_limiter();
        let saved = std::env::var("DATA2X_COOKIE_SECURE").ok();
        std::env::set_var("DATA2X_COOKIE_SECURE", "on");
        let (st, path) = test_state(true, 1).await;
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let u = format!("login_secure_{suffix}");
        let good = "Tiger-Rain-2026!";
        add_user(&st, &u, good, "viewer", true).await;
        let app = login_router(&st);
        let (s, h, b) = login_call(&app, &u, good).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        let cookie = h.get("set-cookie").unwrap().to_str().unwrap().to_string();
        assert!(
            cookie.contains("; Secure"),
            "DATA2X_COOKIE_SECURE=on 时应带 Secure: {cookie}"
        );
        assert!(cookie.contains("Max-Age=3600"), "{cookie}");
        // 退出登录的清理 Cookie 也带 Secure
        let (s, h, _) = call(
            &app,
            Method::POST,
            "/api/auth/logout",
            Some(b["token"].as_str().unwrap()),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        let cookie = h.get("set-cookie").unwrap().to_str().unwrap().to_string();
        assert!(
            cookie.contains("Max-Age=0") && cookie.contains("; Secure"),
            "{cookie}"
        );
        match saved {
            Some(v) => std::env::set_var("DATA2X_COOKIE_SECURE", v),
            None => std::env::remove_var("DATA2X_COOKIE_SECURE"),
        }
        cleanup(&path);
        reset_login_limiter();
    }

    // ---- 真实路由：admin 专属 / editor 只读元数据 / viewer 仅个人接口；overview 不泄露 st_url ----

    #[tokio::test]
    async fn real_routes_enforce_policy_and_hide_st_url_from_non_admin() {
        let _serial = crate::paths::TEST_ENV_LOCK.lock().await;
        reset_login_limiter();
        let (st, path) = test_state(true, 24).await;
        let admin = add_user(&st, "real_admin", "Tiger-Rain-2026!", "admin", true).await;
        let editor = add_user(&st, "real_editor", "Tiger-Rain-2026!", "editor", true).await;
        let viewer = add_user(&st, "real_viewer", "Tiger-Rain-2026!", "viewer", true).await;
        let t_admin = token_for(&st, admin).await;
        let t_editor = token_for(&st, editor).await;
        let t_viewer = token_for(&st, viewer).await;
        let app = crate::api::routes()
            .layer(from_fn_with_state(st.clone(), guard))
            .with_state(st.clone());

        // --- admin 全通：真实 handler 返回 200 ---
        let (s, _, b) = call(&app, Method::GET, "/api/users", Some(&t_admin), None).await;
        assert_eq!(s, StatusCode::OK, "admin list users: {b}");
        let (s, _, b) = call(&app, Method::GET, "/api/overview", Some(&t_admin), None).await;
        assert_eq!(s, StatusCode::OK, "admin overview: {b}");
        let ov: Value = serde_json::from_str(&b).unwrap();
        assert_eq!(ov["st_url"], "http://127.0.0.1:1", "admin 应看到 ST 地址");

        // --- editor：只读元数据 200；敏感/写 403 ---
        let (s, _, b) = call(&app, Method::GET, "/api/overview", Some(&t_editor), None).await;
        assert_eq!(s, StatusCode::OK, "editor overview: {b}");
        let ov: Value = serde_json::from_str(&b).unwrap();
        assert_eq!(
            ov["st_url"], "",
            "非 admin 的 /api/overview 不应带出内部 ST 地址: {b}"
        );
        assert_eq!(ov["jobs"], 0, "统计字段保留，仅去掉内部地址");
        let (s, _, b) = call(&app, Method::GET, "/api/jobs", Some(&t_editor), None).await;
        assert_eq!(s, StatusCode::OK, "editor list jobs: {b}");
        let (s, _, b) = call(&app, Method::GET, "/api/metrics", Some(&t_editor), None).await;
        assert_eq!(s, StatusCode::OK, "editor list metrics (Member): {b}");
        for (m, uri) in [
            (Method::GET, "/api/users"),
            (Method::GET, "/api/perms"),
            (Method::GET, "/api/connections"),
            (Method::GET, "/api/keys"),
            (Method::GET, "/api/dataapis"),
            (Method::GET, "/api/notify/channels"),
            (Method::GET, "/api/notify/template"),
            (Method::GET, "/api/system/backups"),
            (Method::GET, "/api/probe/native"),
            (Method::GET, "/api/probe/native_run"),
            (Method::GET, "/api/diag/jank"),
            (Method::GET, "/api/stats/overview"),
            (Method::GET, "/api/lineage"),
            (Method::POST, "/api/jobs"),
            (Method::POST, "/api/metrics"),
            (Method::POST, "/api/metrics/preview"),
            (Method::POST, "/api/mv/missing/refresh"),
            (Method::POST, "/api/mv/missing/pause"),
            (Method::POST, "/api/mv/missing/resume"),
            (Method::PUT, "/api/mv/missing/schedule"),
            (Method::POST, "/api/auth/login"),
        ] {
            let (s, _, b) = if m == Method::POST && uri == "/api/auth/login" {
                (StatusCode::IM_A_TEAPOT, HeaderMap::new(), String::new())
            } else {
                call(&app, m.clone(), uri, Some(&t_editor), None).await
            };
            if uri == "/api/auth/login" {
                continue;
            }
            assert_eq!(
                s,
                StatusCode::FORBIDDEN,
                "editor {m} {uri} should be 403, body={b}"
            );
        }

        // --- viewer：仅个人接口 + metrics 的 Member 入口（handler 内按 perm 过滤）---
        let (s, _, b) = call(&app, Method::GET, "/api/perms/me", Some(&t_viewer), None).await;
        assert_eq!(s, StatusCode::OK, "viewer perms/me: {b}");
        let (s, _, b) = call(&app, Method::GET, "/api/auth/me", Some(&t_viewer), None).await;
        assert_eq!(s, StatusCode::OK, "viewer auth/me: {b}");
        let (s, _, b) = call(&app, Method::GET, "/api/metrics", Some(&t_viewer), None).await;
        assert_eq!(
            s,
            StatusCode::OK,
            "viewer list metrics (Entry via Member): {b}"
        );
        let v: Value = serde_json::from_str(&b).unwrap();
        assert_eq!(
            v["items"].as_array().unwrap().len(),
            0,
            "viewer 无 perm 时不应看到任何指标: {b}"
        );
        for (m, uri) in [
            (Method::GET, "/api/jobs"),
            (Method::GET, "/api/overview"),
            (Method::GET, "/api/users"),
            (Method::GET, "/api/chains"),
            (Method::GET, "/api/runs"),
            (Method::GET, "/api/connections"),
            (Method::GET, "/api/probe/native"),
            (Method::POST, "/api/jobs"),
            (Method::POST, "/api/mv/missing/refresh"),
        ] {
            let (s, _, b) = call(&app, m.clone(), uri, Some(&t_viewer), None).await;
            assert_eq!(
                s,
                StatusCode::FORBIDDEN,
                "viewer {m} {uri} should be 403, body={b}"
            );
        }

        // --- 匿名：公开健康检查 200，其余 401，未登记 403 ---
        let (s, _, b) = call(&app, Method::GET, "/api/health", None, None).await;
        assert_eq!(s, StatusCode::OK, "anon health: {b}");
        let (s, _, b) = call(&app, Method::GET, "/api/overview", None, None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "anon overview: {b}");
        let (s, _, b) = call(&app, Method::GET, "/api/users", None, None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "anon users: {b}");
        let (s, _, b) = call(
            &app,
            Method::GET,
            "/api/definitely-not-a-route",
            Some(&t_admin),
            None,
        )
        .await;
        assert_eq!(
            s,
            StatusCode::FORBIDDEN,
            "admin unknown route must still be denied: {b}"
        );

        cleanup(&path);
        reset_login_limiter();
    }

    // ---- P2-03：客户端 IP 解析（可信代理才采信转发头；登录限流与会话 ip 共用） ----

    /// 带 TCP 对端地址的登录请求（生产由 `into_make_service_with_connect_info` 注入
    /// `ConnectInfo`；裸 `oneshot` 不带，所以这里手动塞进 extensions）。
    async fn login_as(
        app: &Router,
        peer: SocketAddr,
        xff: Option<&str>,
        real_ip: Option<&str>,
        username: &str,
        password: &str,
    ) -> (StatusCode, HeaderMap, Value) {
        let mut req = Request::builder()
            .method(Method::POST)
            .uri("/api/auth/login")
            .header("content-type", "application/json");
        if let Some(x) = xff {
            req = req.header("x-forwarded-for", x);
        }
        if let Some(x) = real_ip {
            req = req.header("x-real-ip", x);
        }
        let mut req = req
            .body(Body::from(login_body(username, password)))
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(peer));
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let headers = resp.headers().clone();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, headers, v)
    }

    struct ProxyEnvGuard(Option<String>);
    impl ProxyEnvGuard {
        fn set(v: Option<&str>) -> Self {
            let old = std::env::var("DATA2X_TRUSTED_PROXIES").ok();
            match v {
                Some(x) => std::env::set_var("DATA2X_TRUSTED_PROXIES", x),
                None => std::env::remove_var("DATA2X_TRUSTED_PROXIES"),
            }
            ProxyEnvGuard(old)
        }
    }
    impl Drop for ProxyEnvGuard {
        fn drop(&mut self) {
            match &self.0 {
                Some(x) => std::env::set_var("DATA2X_TRUSTED_PROXIES", x),
                None => std::env::remove_var("DATA2X_TRUSTED_PROXIES"),
            }
        }
    }

    fn peer(s: &str) -> SocketAddr {
        s.parse().unwrap()
    }

    #[tokio::test]
    async fn untrusted_forwarded_headers_cannot_escape_login_rate_limit() {
        let _serial = crate::paths::TEST_ENV_LOCK.lock().await;
        let _env = ProxyEnvGuard::set(None); // 默认：不信任任何代理
        reset_login_limiter();
        let (st, path) = test_state(true, 24).await;
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let u = format!("p203_{suffix}");
        let u2 = format!("p203_other_{suffix}");
        let good = "Tiger-Rain-2026!";
        let uid = add_user(&st, &u, good, "viewer", true).await;
        let uid2 = add_user(&st, &u2, good, "viewer", true).await;
        let app = login_router(&st);
        let a = peer("198.51.100.10:40000");
        let b = peer("198.51.100.11:40001");

        // 同一对端，每次伪造不同的 XFF/X-Real-IP：仍然 5 次后锁定（说明头不参与限流键）。
        for i in 0..5 {
            let xff = format!("203.0.113.{i}, 10.0.0.{i}");
            let sip = format!("192.0.2.{i}");
            let (s, _, body) =
                login_as(&app, a, Some(&xff), Some(&sip), &u, "Wrong-Pass-2026!").await;
            assert_eq!(s, StatusCode::UNAUTHORIZED, "attempt {i}: {body}");
        }
        // 即使换一组全新的伪造头、带正确口令，依然 429。
        let (s, _, body) = login_as(
            &app,
            a,
            Some("203.0.113.200"),
            Some("192.0.2.200"),
            &u,
            good,
        )
        .await;
        assert_eq!(
            s,
            StatusCode::TOO_MANY_REQUESTS,
            "未配置可信代理时 XFF 不得改变限流桶: {body}"
        );
        // 换对端（同一伪造 XFF）则是另一个桶：可以正常登录。
        let (s, _, body) =
            login_as(&app, b, Some("203.0.113.0"), Some("192.0.2.0"), &u, good).await;
        assert_eq!(s, StatusCode::OK, "不同对端应是独立限流桶: {body}");
        // 会话审计 ip = socket 对端，不是伪造头。
        let ip: String = sqlx::query_scalar("SELECT ip FROM app_session WHERE user_id = ?")
            .bind(uid)
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!(
            ip, "198.51.100.11",
            "未信任代理时会话 ip 必须记录 socket 对端"
        );
        // 库里的 token 是摘要，不是响应里的原始 token。
        let raw = body["token"].as_str().unwrap().to_string();
        let stored: String = sqlx::query_scalar("SELECT token FROM app_session WHERE user_id = ?")
            .bind(uid)
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_ne!(stored, raw);
        assert_eq!(stored, auth::session_token_hash(&raw));
        // 另一个账号用另一对端成功登录（确保上面的锁定不是全局的）。
        let (s, _, body) = login_as(&app, b, Some("203.0.113.9"), None, &u2, good).await;
        assert_eq!(s, StatusCode::OK, "{body}");
        let _ = uid2;
        cleanup(&path);
        reset_login_limiter();
    }

    #[tokio::test]
    async fn trusted_proxy_chain_resolves_real_client_for_limit_and_session_ip() {
        let _serial = crate::paths::TEST_ENV_LOCK.lock().await;
        // 可信代理：直接对端 198.51.100.10，以及内层代理网段 10.9.9.0/24。
        let _env = ProxyEnvGuard::set(Some("198.51.100.10/32, 10.9.9.0/24"));
        reset_login_limiter();
        let (st, path) = test_state(true, 24).await;
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let u = format!("p203t_{suffix}");
        let good = "Tiger-Rain-2026!";
        let uid = add_user(&st, &u, good, "viewer", true).await;
        let app = login_router(&st);
        let proxy = peer("198.51.100.10:50000");

        // 真实客户端 203.0.113.1，经两级可信代理（10.9.9.9 → 198.51.100.10）。
        for _ in 0..5 {
            let (s, _, _) = login_as(
                &app,
                proxy,
                Some("203.0.113.1, 10.9.9.9"),
                None,
                &u,
                "Wrong-Pass-2026!",
            )
            .await;
            assert_eq!(s, StatusCode::UNAUTHORIZED);
        }
        // 同一真实客户端换了「更左边的伪造值」（客户端自己写进 XFF 的 1.1.1.1）：
        // 从右往左跳过可信 hop 后仍是 203.0.113.1 → 同一个桶 → 429。
        let (s, _, body) = login_as(
            &app,
            proxy,
            Some("1.1.1.1, 203.0.113.1, 10.9.9.9"),
            None,
            &u,
            good,
        )
        .await;
        assert_eq!(
            s,
            StatusCode::TOO_MANY_REQUESTS,
            "同一真实客户端（即使左侧被伪造）必须共享限流桶: {body}"
        );
        // 另一个真实客户端 203.0.113.2 经同一代理：独立桶，正确口令可登录。
        let (s, _, body) =
            login_as(&app, proxy, Some("203.0.113.2, 10.9.9.9"), None, &u, good).await;
        assert_eq!(s, StatusCode::OK, "不同真实客户端应独立限流: {body}");
        let ip: String = sqlx::query_scalar("SELECT ip FROM app_session WHERE user_id = ?")
            .bind(uid)
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!(
            ip, "203.0.113.2",
            "会话 ip 应是跳过可信代理后从右往左第一个不可信 hop"
        );
        // 直接对端不是可信代理时，即使带合法样式的 XFF 也不采信（回到 peer IP）。
        let direct = peer("198.51.100.99:50001");
        let u2 = format!("p203d_{suffix}");
        let uid2 = add_user(&st, &u2, good, "viewer", true).await;
        let (s, _, body) = login_as(&app, direct, Some("203.0.113.2"), None, &u2, good).await;
        assert_eq!(s, StatusCode::OK, "{body}");
        let ip2: String = sqlx::query_scalar("SELECT ip FROM app_session WHERE user_id = ?")
            .bind(uid2)
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!(ip2, "198.51.100.99");
        cleanup(&path);
        reset_login_limiter();
    }
}
