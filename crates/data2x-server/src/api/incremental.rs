//! 增量语义的 HTTP 面：策略建议 + 历史回填。
//!
//! 策略建议是只读的（查源库元数据后给规则结论）；回填是写操作，
//! 会真的按天调度任务，所以入口要显式、进度要能停下来。

use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use sqlx::Row;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/advice/strategy", get(strategy))
        .route("/api/backfill", get(list).post(create))
        .route("/api/backfill/{id}", get(one).delete(cancel))
}

#[derive(Deserialize)]
struct StrategyQ {
    conn_id: i64,
    #[serde(default)]
    schema: Option<String>,
    #[serde(default)]
    table: Option<String>,
}

/// GET /api/advice/strategy?conn_id=1&schema=SAPHANADB&table=VBAK
///
/// 直接返回 `Advice`（mode/readers/where_condition/reasons），前端拿它预填任务表单。
async fn strategy(
    State(st): State<AppState>,
    Query(q): Query<StrategyQ>,
) -> ApiResult<Json<serde_json::Value>> {
    let schema = q
        .schema
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| ApiError::bad_request("缺少 schema"))?;
    let table = q
        .table
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| ApiError::bad_request("缺少 table"))?;
    let advice = crate::engine::incremental::analyze(&st, q.conn_id, &schema, &table)
        .await
        .map_err(|e| ApiError::internal(format!("分析源表失败：{e:#}")))?;
    Ok(Json(serde_json::json!({
        "schema": schema,
        "table": table,
        "advice": advice,
    })))
}

#[derive(Deserialize)]
struct ListQ {
    #[serde(default)]
    job_id: Option<i64>,
    #[serde(default)]
    limit: Option<i64>,
}

async fn list(
    State(st): State<AppState>,
    Query(q): Query<ListQ>,
) -> ApiResult<Json<serde_json::Value>> {
    let limit = q.limit.unwrap_or(50).clamp(1, 500);
    let rows = sqlx::query(
        "SELECT b.*, j.name AS job_name FROM backfill b LEFT JOIN job j ON j.id = b.job_id \
         WHERE (?1 IS NULL OR b.job_id = ?1) ORDER BY b.id DESC LIMIT ?2",
    )
    .bind(q.job_id)
    .bind(limit)
    .fetch_all(&st.db)
    .await
    .map_err(ApiError::internal)?;
    let items: Vec<serde_json::Value> = rows
        .into_iter()
        .map(|r| {
            serde_json::json!({
                "id": r.get::<i64, _>("id"),
                "job_id": r.get::<i64, _>("job_id"),
                "job_name": r.get::<Option<String>, _>("job_name"),
                "from_date": r.get::<String, _>("from_date"),
                "to_date": r.get::<String, _>("to_date"),
                "step_days": r.get::<i64, _>("step_days"),
                "status": r.get::<String, _>("status"),
                "cursor": r.get::<Option<String>, _>("cursor"),
                "total": r.get::<i64, _>("total"),
                "done": r.get::<i64, _>("done"),
                "message": r.get::<Option<String>, _>("message"),
                "created_at": r.get::<String, _>("created_at"),
                "updated_at": r.get::<String, _>("updated_at"),
            })
        })
        .collect();
    Ok(Json(serde_json::json!({ "items": items })))
}

#[derive(Deserialize)]
struct CreateIn {
    job_id: i64,
    from_date: String,
    to_date: String,
    #[serde(default)]
    step_days: Option<i64>,
}

/// POST /api/backfill
async fn create(
    State(st): State<AppState>,
    Json(b): Json<CreateIn>,
) -> ApiResult<Json<serde_json::Value>> {
    let id = crate::engine::backfill::start(
        st,
        b.job_id,
        &b.from_date,
        &b.to_date,
        b.step_days.unwrap_or(1),
    )
    .await
    .map_err(|e| ApiError::internal(format!("创建回填失败：{e:#}")))?;
    Ok(Json(serde_json::json!({ "id": id, "ok": true })))
}

async fn one(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<serde_json::Value>> {
    let r = sqlx::query("SELECT * FROM backfill WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("回填单不存在"))?;
    Ok(Json(serde_json::json!({
        "id": r.get::<i64, _>("id"),
        "job_id": r.get::<i64, _>("job_id"),
        "from_date": r.get::<String, _>("from_date"),
        "to_date": r.get::<String, _>("to_date"),
        "step_days": r.get::<i64, _>("step_days"),
        "status": r.get::<String, _>("status"),
        "cursor": r.get::<Option<String>, _>("cursor"),
        "total": r.get::<i64, _>("total"),
        "done": r.get::<i64, _>("done"),
        "message": r.get::<Option<String>, _>("message"),
    })))
}

/// DELETE /api/backfill/{id} —— 只是打标记，驱动循环下一次轮询就会收手。
async fn cancel(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<serde_json::Value>> {
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let n = sqlx::query(
        "UPDATE backfill SET status='canceled', updated_at=? WHERE id=? AND status IN ('pending','running')",
    )
    .bind(&now)
    .bind(id)
    .execute(&st.db)
    .await
    .map_err(ApiError::internal)?
    .rows_affected();
    if n == 0 {
        return Err(ApiError::bad_request("回填单不在进行中，无法取消"));
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}
