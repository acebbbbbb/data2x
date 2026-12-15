use crate::api::runs::{list_runs, RunOut};
use crate::error::{ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::State;
use axum::routing::get;
use axum::{Json, Router};
use serde::Serialize;

#[derive(Serialize)]
pub struct Overview {
    pub connections: i64,
    pub jobs: i64,
    pub jobs_enabled: i64,
    pub runs_today: i64,
    pub ok_today: i64,
    pub failed_today: i64,
    pub st_ok: bool,
    pub st_url: String,
    /// native | seatunnel
    pub engine: String,
    pub recent: Vec<RunOut>,
}

async fn overview(State(st): State<AppState>) -> ApiResult<Json<Overview>> {
    let connections: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM conn")
        .fetch_one(&st.db)
        .await
        .api_err()?;
    let jobs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job")
        .fetch_one(&st.db)
        .await
        .api_err()?;
    let jobs_enabled: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job WHERE enabled = 1")
        .fetch_one(&st.db)
        .await
        .api_err()?;
    let runs_today: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM run WHERE date(started_at,'localtime') = date('now','localtime')",
    )
    .fetch_one(&st.db)
    .await
    .api_err()?;
    let ok_today: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM run WHERE status='SUCCEEDED' AND date(started_at,'localtime') = date('now','localtime')",
    )
    .fetch_one(&st.db)
    .await
    .api_err()?;
    let failed_today: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM run WHERE status='FAILED' AND date(started_at,'localtime') = date('now','localtime')",
    )
    .fetch_one(&st.db)
    .await
    .api_err()?;
    let recent = list_runs(&st.db, 8).await.api_err()?;
    let engine = st.cfg.engine.clone();
    // 原生引擎不依赖 SeaTunnel：直接算健康，避免界面上一直报红
    let st_ok = if engine == "native" {
        true
    } else {
        st.st.alive().await
    };
    Ok(Json(Overview {
        connections,
        jobs,
        jobs_enabled,
        runs_today,
        ok_today,
        failed_today,
        st_ok,
        st_url: st.cfg.st_url.clone(),
        engine,
        recent,
    }))
}

pub fn routes() -> Router<AppState> {
    Router::new().route("/api/overview", get(overview))
}
