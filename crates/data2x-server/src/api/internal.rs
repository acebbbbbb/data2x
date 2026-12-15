//! 服务之间的内部接口。
//!
//! 这些端点**不对外**：只监听容器网络/回环，且每个请求都要带 `x-d2x-token`
//! （`DATA2X_INTERNAL_TOKEN`）。没有 token 的请求一律 401——否则任何能连到
//! 8787 的人都能直接触发同步任务，绕过界面上的所有约束。
//!
//! 为什么要走 HTTP 而不是共享内存：拆服务的意义就是「执行器挂了控制面还在」，
//! 两边必须能分别重启。HTTP 的代价是多一次序列化，但同步任务动辄几分钟，
//! 这点开销可以忽略。

use crate::state::AppState;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

fn token_ok(st: &AppState, h: &HeaderMap) -> bool {
    let want = st.cfg.internal_token.as_str();
    // 允许两种写法：专用头 x-d2x-token，或 Authorization: Bearer <token>。
    // 后者是为了让调用方能复用现成的 HTTP 客户端配置。
    let a = h.get("x-d2x-token").and_then(|v| v.to_str().ok());
    let b = h
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    a == Some(want) || b == Some(want)
}

macro_rules! guard {
    ($st:expr, $h:expr) => {
        if !token_ok(&$st, &$h) {
            return Err(crate::error::ApiError::new(
                axum::http::StatusCode::UNAUTHORIZED,
                "内部接口需要 x-d2x-token",
            ));
        }
    };
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/internal/health", get(health))
        .route("/internal/sync/start", post(sync_start))
        .route("/internal/sync/group", post(sync_group))
        .route("/internal/sync/status", get(sync_status))
        .route("/internal/notify/run", post(notify_run))
        .route("/internal/notify/chain", post(notify_chain))
}

async fn health(State(st): State<AppState>) -> Json<Value> {
    // 内部探活也带一次库查询：`ok: true` 只说明进程活着，说明不了它能干活。
    let db = match tokio::time::timeout(
        std::time::Duration::from_secs(2),
        sqlx::query_scalar::<_, i64>("SELECT 1").fetch_one(&st.db),
    )
    .await
    {
        Ok(Ok(_)) => "ok",
        Ok(Err(_)) => "error",
        Err(_) => "timeout",
    };
    Json(json!({"ok": db == "ok", "role": "internal", "db": db}))
}

#[derive(Debug, Deserialize)]
pub struct SyncStartIn {
    pub job_id: i64,
    #[serde(default)]
    pub trigger: Option<String>,
    /// 只跑这几张表（job_table.id）
    #[serde(default)]
    pub tables: Option<Vec<i64>>,
    /// WHERE 占位符取值，形如 {"docs": ["001", "002"]}
    #[serde(default)]
    pub params: Option<Value>,
}

async fn sync_start(
    State(st): State<AppState>,
    h: HeaderMap,
    Json(b): Json<SyncStartIn>,
) -> crate::error::ApiResult<Json<Value>> {
    guard!(st, h);
    let params = b.params.as_ref().map(crate::engine::params::from_json);
    let trigger = b.trigger.unwrap_or_else(|| "remote".into());
    let run_id = crate::engine::runner::start_with(st, b.job_id, &trigger, b.tables, params)
        .await
        .map_err(|e| crate::error::ApiError::bad_request(format!("{e:#}")))?;
    Ok(Json(json!({"ok": true, "run_id": run_id})))
}

#[derive(Debug, Deserialize)]
pub struct GroupIn {
    pub parent_id: i64,
    #[serde(default)]
    pub trigger: Option<String>,
}

async fn sync_group(
    State(st): State<AppState>,
    h: HeaderMap,
    Json(b): Json<GroupIn>,
) -> crate::error::ApiResult<Json<Value>> {
    guard!(st, h);
    let trigger = b.trigger.unwrap_or_else(|| "remote".into());
    let n = crate::engine::runner::start_group(st, b.parent_id, &trigger)
        .await
        .map_err(|e| crate::error::ApiError::bad_request(format!("{e:#}")))?;
    Ok(Json(json!({"ok": true, "children": n})))
}

#[derive(Debug, Deserialize)]
pub struct StatusQ {
    pub run_id: i64,
}

#[derive(Debug, Serialize)]
pub struct StatusOut {
    pub run_id: i64,
    pub status: String,
    pub ok_tables: i64,
    pub failed_tables: i64,
    pub total_tables: i64,
}

async fn sync_status(
    State(st): State<AppState>,
    h: HeaderMap,
    Query(q): Query<StatusQ>,
) -> crate::error::ApiResult<Json<StatusOut>> {
    guard!(st, h);
    let r: Option<(String, i64, i64, i64)> = sqlx::query_as(
        "SELECT status, ok_tables, failed_tables, total_tables FROM run WHERE id = ?",
    )
    .bind(q.run_id)
    .fetch_optional(&st.db)
    .await
    .map_err(crate::error::ApiError::internal)?;
    let (status, ok, failed, total) =
        r.ok_or_else(|| crate::error::ApiError::not_found(format!("运行 {} 不存在", q.run_id)))?;
    Ok(Json(StatusOut {
        run_id: q.run_id,
        status,
        ok_tables: ok,
        failed_tables: failed,
        total_tables: total,
    }))
}

#[derive(Debug, Deserialize)]
pub struct NotifyRunIn {
    pub run_id: i64,
}

async fn notify_run(
    State(st): State<AppState>,
    h: HeaderMap,
    Json(b): Json<NotifyRunIn>,
) -> crate::error::ApiResult<Json<Value>> {
    guard!(st, h);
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
    h: HeaderMap,
    Json(b): Json<NotifyChainIn>,
) -> crate::error::ApiResult<Json<Value>> {
    guard!(st, h);
    crate::notify::deliver_chain(&st, b.chain_run_id, b.docs)
        .await
        .map_err(crate::error::ApiError::internal)?;
    Ok(Json(json!({"ok": true})))
}
