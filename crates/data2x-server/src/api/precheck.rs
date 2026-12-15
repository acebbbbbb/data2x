//! 预检测接口（P1）。
//!
//! GET  取最近一次结果（TTL 内走缓存，不重复查源库元数据）
//! POST 强制重跑，忽略缓存

use crate::engine::precheck::{self, Report};
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::routing::get;
use axum::{Json, Router};

pub fn routes() -> Router<AppState> {
    Router::new().route("/api/jobs/{id}/precheck", get(latest).post(rerun))
}

async fn ensure_job(st: &AppState, id: i64) -> ApiResult<()> {
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job WHERE id = ?")
        .bind(id)
        .fetch_one(&st.db)
        .await
        .api_err()?;
    if n == 0 {
        return Err(ApiError::not_found("任务不存在"));
    }
    Ok(())
}

async fn latest(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<Report>> {
    ensure_job(&st, id).await?;
    let r = precheck::run(&st, id, true).await.api_err()?;
    Ok(Json(r))
}

async fn rerun(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<Report>> {
    ensure_job(&st, id).await?;
    let r = precheck::run(&st, id, false).await.api_err()?;
    Ok(Json(r))
}
