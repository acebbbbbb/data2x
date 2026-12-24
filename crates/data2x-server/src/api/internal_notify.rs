//! notify 服务的内部端点。
//!
//! 这些 handler 只能在 `svc_notify` 编译；control/executor 通过 `notify_client`
//! 的 HTTP 契约调用，不再为了这 4 条内部路由把通知实现编译进来。

use crate::api::internal_http::InternalAuth;
use crate::state::AppState;
use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

pub fn routes() -> Router<AppState> {
    crate::api::internal_http::health_routes().merge(notify_routes())
}

/// 只含 `/internal/notify/*`，给单体 `routes()` 复用，避免和 shared internal health 重复。
pub(crate) fn notify_routes() -> Router<AppState> {
    Router::new()
        .route("/internal/notify/run", post(notify_run))
        .route("/internal/notify/chain", post(notify_chain))
        .route("/internal/notify/alert", post(notify_alert))
        .route("/internal/notify/stat", post(notify_stat))
}

#[derive(Debug, Deserialize)]
pub struct NotifyRunIn {
    pub run_id: i64,
}

async fn notify_run(
    State(st): State<AppState>,
    _auth: InternalAuth,
    Json(b): Json<NotifyRunIn>,
) -> crate::error::ApiResult<Json<Value>> {
    crate::notify::deliver_run(&st, b.run_id)
        .await
        .map_err(crate::error::ApiError::internal)?;
    Ok(Json(json!({"ok": true})))
}

#[derive(Debug, Deserialize)]
pub struct NotifyChainIn {
    pub chain_run_id: i64,
    #[serde(default)]
    pub docs: i64,
}

async fn notify_chain(
    State(st): State<AppState>,
    _auth: InternalAuth,
    Json(b): Json<NotifyChainIn>,
) -> crate::error::ApiResult<Json<Value>> {
    crate::notify::deliver_chain(&st, b.chain_run_id, b.docs)
        .await
        .map_err(crate::error::ApiError::internal)?;
    Ok(Json(json!({"ok": true})))
}

#[derive(Debug, Deserialize)]
pub struct NotifyAlertIn {
    pub event: String,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub run_id: i64,
}

async fn notify_alert(
    State(st): State<AppState>,
    _auth: InternalAuth,
    Json(b): Json<NotifyAlertIn>,
) -> crate::error::ApiResult<Json<Value>> {
    let sent = crate::notify::send_alert(&st, &b.event, &b.title, &b.body, b.run_id).await;
    Ok(Json(json!({"sent": sent})))
}

#[derive(Debug, Deserialize)]
pub struct NotifyStatIn {
    #[serde(default)]
    pub channels: String,
    #[serde(default)]
    pub rule_name: String,
    pub title: String,
    pub body: String,
}

async fn notify_stat(
    State(st): State<AppState>,
    _auth: InternalAuth,
    Json(b): Json<NotifyStatIn>,
) -> crate::error::ApiResult<Json<Value>> {
    let sent =
        crate::notify::send_stat_alert(&st, &b.channels, &b.rule_name, &b.title, &b.body).await;
    Ok(Json(json!({"sent": sent})))
}
