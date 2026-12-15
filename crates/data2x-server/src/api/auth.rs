//! 登录 / 会话 / 账号管理。
//!
//! 守卫是一个**全局中间件**（见 `boot::serve`）：只看路径前缀决定放不放行，
//! 白名单只有三处——登录、健康检查、服务间内部端点；`/open/*` 对外接口用它自己
//! 的 api_key 鉴权，静态资源不需要登录（否则连登录页都打不开）。
//!
//! 为什么要中间件而不是每个 handler 自己查：新增一个接口时最容易忘的就是鉴权，
//! 默认拒绝比默认放行安全。

use crate::auth::{self, User};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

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

pub async fn user_of(st: &AppState, h: &HeaderMap) -> Option<User> {
    let t = token_of(h)?;
    auth::session_user(&st.db, &t).await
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

/// 给「仅管理员」handler 用的入口检查：认证关闭时放行，未登录 401，非 `admin` 403。
///
/// 诊断探针这类等价「全库读」的接口统一走这里，避免每个 handler 自己写一份、
/// 以后新增接口时漏掉。全局 `guard` 仍负责挡未登录和 viewer，这里是角色第二道闸门。
pub async fn require_admin(st: &AppState, h: &HeaderMap) -> ApiResult<()> {
    if !st.cfg.auth_on {
        return Ok(());
    }
    let Some(u) = user_of(st, h).await else {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "未登录或会话已过期，请重新登录",
        ));
    };
    need_admin(&u)
}

/// 全局守卫：默认拒绝，白名单放行。
pub async fn guard(State(st): State<AppState>, req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    // 没启认证（本地开发 / 内网可信）直接过
    if !st.cfg.auth_on {
        return next.run(req).await;
    }
    // 静态资源与前端路由：登录页本身必须能打开
    if !path.starts_with("/api/") {
        return next.run(req).await;
    }
    let public = path == "/api/auth/login"
        || path.starts_with("/api/health")
        || path.starts_with("/api/internal/")
        || path.starts_with("/open/");
    if public {
        return next.run(req).await;
    }
    let Some(user) = user_of(&st, req.headers()).await else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "未登录或会话已过期，请重新登录" })),
        )
            .into_response();
    };
    // 诊断探针能跑任意只读 SQL、看到任意表的内容，等价于「全库读」。
    // 真正的角色收紧在 api/probe.rs 每个 handler 的 require_admin（仅 admin）；
    // 这里提前挡掉 viewer，减少无效请求进到业务层。
    if path.starts_with("/api/probe/") && user.role == "viewer" {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "只读账号不能使用诊断探针" })),
        )
            .into_response();
    }
    next.run(req).await
}

#[derive(Deserialize)]
struct LoginIn {
    username: String,
    password: String,
}

fn client_ip(h: &HeaderMap) -> String {
    h.get("x-forwarded-for")
        .or_else(|| h.get("x-real-ip"))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').next().unwrap_or("").trim().to_string())
        .unwrap_or_default()
}

async fn login(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<LoginIn>,
) -> ApiResult<Response> {
    let username = input.username.trim();
    let (user, hash) = match auth::find_by_name(&st.db, username).await {
        Some(v) => v,
        None => return Err(ApiError::new(StatusCode::UNAUTHORIZED, "账号或口令不对")),
    };
    if !user.enabled {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "这个账号已被停用"));
    }
    if !auth::verify_password(&input.password, &hash) {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "账号或口令不对"));
    }
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .chars()
        .take(200)
        .collect::<String>();
    let token = auth::create_session(
        &st.db,
        user.id,
        st.cfg.session_hours,
        &ua,
        &client_ip(&headers),
    )
    .await
    .map_err(ApiError::internal)?;
    auth::touch_login(&st.db, user.id).await;
    let cookie = format!(
        "{COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}",
        st.cfg.session_hours.max(1) * 3600
    );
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
    let mut resp = Json(json!({ "ok": true })).into_response();
    resp.headers_mut().append(
        header::SET_COOKIE,
        HeaderValue::from_static("d2x_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"),
    );
    Ok(resp)
}

async fn me(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    match user_of(&st, &headers).await {
        Some(u) => Ok(Json(json!({ "user": u, "auth": st.cfg.auth_on }))),
        None => Err(ApiError::new(StatusCode::UNAUTHORIZED, "未登录")),
    }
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
    let me = user_of(&st, &headers)
        .await
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "未登录"))?;
    let Some((_, hash)) = auth::find_by_name(&st.db, &me.username).await else {
        return Err(ApiError::not_found("账号不存在"));
    };
    if !auth::verify_password(&input.old_password, &hash) {
        return Err(ApiError::bad_request("原口令不对"));
    }
    if input.new_password.chars().count() < 4 {
        return Err(ApiError::bad_request("新口令至少 4 个字符"));
    }
    auth::set_password(&st.db, me.id, &input.new_password)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(json!({ "ok": true })))
}

async fn list_users(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = user_of(&st, &headers)
        .await
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "未登录"))?;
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
    let me = user_of(&st, &headers)
        .await
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "未登录"))?;
    need_admin(&me)?;
    let username = input.username.unwrap_or_default().trim().to_string();
    if username.is_empty() {
        return Err(ApiError::bad_request("账号不能为空"));
    }
    let pw = input.password.unwrap_or_default();
    if pw.chars().count() < 4 {
        return Err(ApiError::bad_request("口令至少 4 个字符"));
    }
    let role = norm_role(input.role.as_deref().unwrap_or("editor"))?;
    let now = crate::db::now();
    let res = sqlx::query(
        "INSERT INTO app_user (username, password_hash, role, enabled, created_at, updated_at) \
         VALUES (?,?,?,?,?,?)",
    )
    .bind(&username)
    .bind(auth::hash_password(&pw))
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
    let me = user_of(&st, &headers)
        .await
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "未登录"))?;
    need_admin(&me)?;
    if let Some(pw) = input.password.as_deref() {
        if pw.chars().count() < 4 {
            return Err(ApiError::bad_request("口令至少 4 个字符"));
        }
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
    let me = user_of(&st, &headers)
        .await
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "未登录"))?;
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
