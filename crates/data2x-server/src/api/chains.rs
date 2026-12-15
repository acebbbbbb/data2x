//! 变更队列（chain）管理接口。
//!
//! 一个 chain = 「读变更表 → 按单号触发同步任务」。这里只做增删改查和手动跑一轮，
//! 定时由 engine::scheduler 负责。

use crate::db::now;
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::Row;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ChainIn {
    pub name: String,
    pub source_conn_id: i64,
    pub queue_sql: String,
    pub target_job_id: i64,
    #[serde(default = "d_param")]
    pub param_name: String,
    #[serde(default = "d_max")]
    pub max_docs: i64,
    #[serde(default = "d_batch")]
    pub batch_size: i64,
    #[serde(default = "d_overlap")]
    pub overlap_secs: i64,
    #[serde(default = "d_lookback")]
    pub lookback_secs: i64,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "d_interval")]
    pub interval_secs: i64,
}

fn d_param() -> String {
    "docs".into()
}
fn d_max() -> i64 {
    20_000
}
fn d_batch() -> i64 {
    800
}
fn d_overlap() -> i64 {
    300
}
fn d_lookback() -> i64 {
    86_400
}
fn d_interval() -> i64 {
    60
}

#[derive(Debug, Serialize)]
pub struct ChainOut {
    pub id: i64,
    pub name: String,
    pub source_conn_id: i64,
    pub queue_sql: String,
    pub target_job_id: i64,
    pub target_job_name: Option<String>,
    pub param_name: String,
    pub max_docs: i64,
    pub batch_size: i64,
    pub overlap_secs: i64,
    pub lookback_secs: i64,
    pub last_watermark: Option<String>,
    pub last_run_at: Option<String>,
    pub last_status: Option<String>,
    pub last_message: Option<String>,
    pub enabled: bool,
    pub interval_secs: i64,
    pub created_at: String,
}

fn to_out(r: &sqlx::sqlite::SqliteRow, job_name: Option<String>) -> ChainOut {
    ChainOut {
        id: r.get("id"),
        name: r.get("name"),
        source_conn_id: r.get("source_conn_id"),
        queue_sql: r.get("queue_sql"),
        target_job_id: r.get("target_job_id"),
        target_job_name: job_name,
        param_name: r.get("param_name"),
        max_docs: r.get("max_docs"),
        batch_size: r.get("batch_size"),
        overlap_secs: r.get("overlap_secs"),
        lookback_secs: r.get("lookback_secs"),
        last_watermark: r.get("last_watermark"),
        last_run_at: r.get("last_run_at"),
        last_status: r.get("last_status"),
        last_message: r.get("last_message"),
        enabled: r.get::<i64, _>("enabled") != 0,
        interval_secs: r.get("interval_secs"),
        created_at: r.get("created_at"),
    }
}

async fn job_name(db: &sqlx::SqlitePool, id: i64) -> Option<String> {
    sqlx::query_scalar::<_, String>("SELECT name FROM job WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
}

async fn load(db: &sqlx::SqlitePool, id: i64) -> ApiResult<ChainOut> {
    let r = sqlx::query("SELECT * FROM chain WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .api_err()?
        .ok_or_else(|| ApiError::not_found("变更队列不存在"))?;
    let jn = job_name(db, r.get("target_job_id")).await;
    Ok(to_out(&r, jn))
}

async fn list(State(st): State<AppState>) -> ApiResult<Json<Vec<ChainOut>>> {
    let rows = sqlx::query("SELECT * FROM chain ORDER BY id DESC")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    let mut out = Vec::new();
    for r in rows {
        let jn = job_name(&st.db, r.get("target_job_id")).await;
        out.push(to_out(&r, jn));
    }
    Ok(Json(out))
}

async fn get_one(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<ChainOut>> {
    Ok(Json(load(&st.db, id).await?))
}

async fn create(State(st): State<AppState>, Json(inp): Json<ChainIn>) -> ApiResult<Json<ChainOut>> {
    if inp.queue_sql.trim().is_empty() {
        return Err(ApiError::bad_request("队列 SQL 不能为空"));
    }
    let ts = now();
    let res = sqlx::query(
        "INSERT INTO chain (name, source_conn_id, queue_sql, target_job_id, param_name, max_docs, batch_size, \
         overlap_secs, lookback_secs, enabled, interval_secs, created_at, updated_at) \
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&inp.name)
    .bind(inp.source_conn_id)
    .bind(&inp.queue_sql)
    .bind(inp.target_job_id)
    .bind(&inp.param_name)
    .bind(inp.max_docs)
    .bind(inp.batch_size)
    .bind(inp.overlap_secs)
    .bind(inp.lookback_secs)
    .bind(inp.enabled as i64)
    .bind(inp.interval_secs)
    .bind(&ts)
    .bind(&ts)
    .execute(&st.db)
    .await
    .api_err()?;
    Ok(Json(load(&st.db, res.last_insert_rowid()).await?))
}

async fn update(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(inp): Json<ChainIn>,
) -> ApiResult<Json<ChainOut>> {
    sqlx::query(
        "UPDATE chain SET name=?, source_conn_id=?, queue_sql=?, target_job_id=?, param_name=?, \
         max_docs=?, batch_size=?, overlap_secs=?, lookback_secs=?, enabled=?, interval_secs=?, updated_at=? WHERE id=?",
    )
    .bind(&inp.name)
    .bind(inp.source_conn_id)
    .bind(&inp.queue_sql)
    .bind(inp.target_job_id)
    .bind(&inp.param_name)
    .bind(inp.max_docs)
    .bind(inp.batch_size)
    .bind(inp.overlap_secs)
    .bind(inp.lookback_secs)
    .bind(inp.enabled as i64)
    .bind(inp.interval_secs)
    .bind(now())
    .bind(id)
    .execute(&st.db)
    .await
    .api_err()?;
    Ok(Json(load(&st.db, id).await?))
}

async fn remove(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<serde_json::Value>> {
    sqlx::query("DELETE FROM chain WHERE id = ?")
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    Ok(Json(serde_json::json!({"ok": true})))
}

/// 立刻跑一轮（后台执行，接口马上返回；进度看 chain_run）
async fn run_once(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<serde_json::Value>> {
    let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chain WHERE id = ?")
        .bind(id)
        .fetch_one(&st.db)
        .await
        .api_err()?;
    if exists == 0 {
        return Err(ApiError::not_found("变更队列不存在"));
    }
    let st2 = st.clone();
    tokio::spawn(async move {
        match crate::engine::chain::run_once(&st2, id).await {
            Ok((run_id, msg)) => tracing::info!("chain {id}: {msg} (run {run_id:?})"),
            Err(e) => tracing::warn!("chain {id} 失败: {e:#}"),
        }
    });
    Ok(Json(serde_json::json!({"ok": true, "accepted": true})))
}

async fn runs(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<Vec<serde_json::Value>>> {
    let rows = sqlx::query(
        "SELECT id, ts, since_ts, until_ts, doc_cnt, doc_sample, run_id, status, message \
         FROM chain_run WHERE chain_id = ? ORDER BY id DESC LIMIT 50",
    )
    .bind(id)
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let out = rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "id": r.get::<i64, _>("id"),
                "ts": r.get::<Option<String>, _>("ts"),
                "since_ts": r.get::<Option<String>, _>("since_ts"),
                "until_ts": r.get::<Option<String>, _>("until_ts"),
                "doc_cnt": r.get::<Option<i64>, _>("doc_cnt"),
                "doc_sample": r.get::<Option<String>, _>("doc_sample"),
                "run_id": r.get::<Option<i64>, _>("run_id"),
                "status": r.get::<Option<String>, _>("status"),
                "message": r.get::<Option<String>, _>("message"),
            })
        })
        .collect();
    Ok(Json(out))
}

#[derive(serde::Deserialize)]
pub struct ChainEnabledIn {
    pub enabled: bool,
}

/// 变更队列启停（2026-11-17 加）。
///
/// 队列在页面上的「暂停」走这个端点，而不是 PUT 整条记录——整条 PUT 要带 queue_sql，
/// 前端为了停一下而回传 SQL 太容易改坏。
async fn set_enabled(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(inp): Json<ChainEnabledIn>,
) -> ApiResult<Json<serde_json::Value>> {
    let n = sqlx::query("UPDATE chain SET enabled = ?, updated_at = ? WHERE id = ?")
        .bind(inp.enabled as i64)
        .bind(now())
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    if n.rows_affected() == 0 {
        return Err(crate::error::ApiError::not_found("变更队列不存在"));
    }
    Ok(Json(
        serde_json::json!({ "ok": true, "enabled": inp.enabled }),
    ))
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/chains", get(list).post(create))
        .route("/api/chains/{id}", get(get_one).put(update).delete(remove))
        .route("/api/chains/{id}/enabled", axum::routing::put(set_enabled))
        .route("/api/chains/{id}/run", post(run_once))
        .route("/api/chains/{id}/runs", get(runs))
}
