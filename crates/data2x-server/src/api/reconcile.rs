//! 删除对账接口（P0 / P2）。
//!
//! GET  /api/jobs/{id}/reconcile        最近几轮结果 + 是否开了自动订正
//! POST /api/jobs/{id}/reconcile        跑一轮（body 里给 fix_extra / fix_missing / dry_run）
//! PUT  /api/jobs/{id}/reconcile        开关自动订正（reconcile_after）
//!
//! POST 的默认是 **演练**（dry_run=true，fix_* 全关）：先看清差多少，再决定动不动手。

use crate::engine::reconcile::{self, In, Out};
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::Row;

pub fn routes() -> Router<AppState> {
    Router::new().route(
        "/api/jobs/{id}/reconcile",
        get(list).post(run_now).put(set_auto),
    )
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
pub struct AutoIn {
    pub reconcile_after: bool,
}

#[derive(Debug, Serialize)]
pub struct LogRow {
    pub ts: i64,
    pub checked_at: String,
    pub target_table: String,
    pub status: String,
    pub src_rows: i64,
    pub dst_rows: i64,
    pub missing: i64,
    pub extra: i64,
    pub deleted: i64,
    pub resync_run: i64,
    pub note: String,
}

#[derive(Debug, Serialize)]
pub struct ListOut {
    pub job_id: i64,
    pub reconcile_after: bool,
    pub rows: Vec<LogRow>,
}

async fn ensure_job(st: &AppState, id: i64) -> ApiResult<bool> {
    let row = sqlx::query("SELECT reconcile_after FROM job WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .api_err()?;
    match row {
        Some(r) => Ok(r.get::<i64, _>("reconcile_after") != 0),
        None => Err(ApiError::not_found("任务不存在")),
    }
}

async fn list(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<ListOut>> {
    let auto = ensure_job(&st, id).await?;
    let rows = sqlx::query(
        "SELECT ts, checked_at, target_table, status, src_rows, dst_rows,
                missing, extra, deleted, resync_run, note
           FROM reconcile_log WHERE job_id = ? ORDER BY ts DESC, id DESC LIMIT 100",
    )
    .bind(id)
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let rows = rows
        .iter()
        .map(|r| LogRow {
            ts: r.get("ts"),
            checked_at: r.get("checked_at"),
            target_table: r.get("target_table"),
            status: r.get("status"),
            src_rows: r.get("src_rows"),
            dst_rows: r.get("dst_rows"),
            missing: r.get("missing"),
            extra: r.get("extra"),
            deleted: r.get("deleted"),
            resync_run: r.get("resync_run"),
            note: r.get("note"),
        })
        .collect();
    Ok(Json(ListOut {
        job_id: id,
        reconcile_after: auto,
        rows,
    }))
}

async fn run_now(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(inp): Json<In>,
) -> ApiResult<Json<Out>> {
    ensure_job(&st, id).await?;
    let out = reconcile::run(&st, id, &inp).await.api_err()?;
    Ok(Json(out))
}

async fn set_auto(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(inp): Json<AutoIn>,
) -> ApiResult<Json<AutoIn>> {
    ensure_job(&st, id).await?;
    // 打开之前必须先跑过一轮演练：没看清差多少就开自动删行，等于蒙着眼改生产数据。
    if inp.reconcile_after {
        let seen: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM reconcile_log WHERE job_id = ?")
            .bind(id)
            .fetch_one(&st.db)
            .await
            .api_err()?;
        if seen == 0 {
            return Err(ApiError::bad_request(
                "先 POST 一次演练（dry_run=true）看清差多少，再打开自动订正",
            ));
        }
    }
    sqlx::query("UPDATE job SET reconcile_after = ? WHERE id = ?")
        .bind(inp.reconcile_after as i64)
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    Ok(Json(inp))
}
