//! 异常检测的 HTTP 层（v0.11.0）。
//!
//! 三条路由：
//! - `GET /api/anomalies`：列表（按时间倒序，可按级别/类型/小时过滤）
//! - `GET /api/anomalies/summary`：按级别、按算法聚合，给「数据健康」页顶部用
//! - `POST /api/anomalies/scan`：立即跑一轮扫描（运维怀疑有问题时手动触发）

use axum::extract::{Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::Row;

use crate::error::{ApiResult, ErrExt};
use crate::state::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/anomalies", get(list))
        .route("/api/anomalies/summary", get(summary))
        .route("/api/anomalies/scan", post(scan))
}

#[derive(Debug, Deserialize)]
pub struct ListQuery {
    #[serde(default = "d_hours")]
    hours: i64,
    #[serde(default)]
    level: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default = "d_limit")]
    limit: i64,
}

fn d_hours() -> i64 {
    24
}
fn d_limit() -> i64 {
    200
}

#[derive(Debug, Serialize)]
pub struct AnomalyOut {
    pub id: i64,
    pub at: String,
    pub at_ts: i64,
    pub kind: String,
    pub conn_id: i64,
    pub schema: String,
    pub tbl: String,
    pub object: String,
    pub metric: String,
    pub value: f64,
    pub baseline: f64,
    pub score: f64,
    pub method: String,
    pub level: String,
    pub detail: String,
    pub notified: bool,
}

fn fmt_ts(ts: i64) -> String {
    use chrono::{Local, TimeZone};
    Local
        .timestamp_opt(ts, 0)
        .single()
        .map(|t| t.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|| ts.to_string())
}

impl From<sqlx::sqlite::SqliteRow> for AnomalyOut {
    fn from(r: sqlx::sqlite::SqliteRow) -> Self {
        let kind: String = r.get("kind");
        let schema: String = r.get("schema");
        let tbl: String = r.get("tbl");
        let at_ts: i64 = r.get("at");
        let object = if kind == "mv" {
            format!("{schema}.{tbl}")
        } else {
            tbl.clone()
        };
        AnomalyOut {
            id: r.get("id"),
            at: fmt_ts(at_ts),
            at_ts,
            kind,
            conn_id: r.get("conn_id"),
            schema,
            tbl,
            object,
            metric: r.get("metric"),
            value: r.get("value"),
            baseline: r.get("baseline"),
            score: r.get("score"),
            method: r.get("method"),
            level: r.get("level"),
            detail: r.get("detail"),
            notified: r.get::<i64, _>("notified") != 0,
        }
    }
}

const COLS: &str = "id, at, kind, conn_id, schema, tbl, metric, value, baseline, \
                    score, method, level, detail, notified";

async fn list(
    State(st): State<AppState>,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    let hours = q.hours.clamp(1, 24 * 90);
    let limit = q.limit.clamp(1, 1000);
    let since = crate::engine::health::now_secs() - hours * 3_600;

    let mut sql = format!("SELECT {COLS} FROM data_anomaly WHERE at >= ?");
    if q.level.as_deref().is_some_and(|v| !v.is_empty()) {
        sql.push_str(" AND level = ?");
    }
    if q.kind.as_deref().is_some_and(|v| !v.is_empty()) {
        sql.push_str(" AND kind = ?");
    }
    sql.push_str(" ORDER BY at DESC, id DESC LIMIT ?");

    let mut req = sqlx::query(&sql).bind(since);
    if let Some(level) = q.level.as_deref().filter(|v| !v.is_empty()) {
        req = req.bind(level);
    }
    if let Some(kind) = q.kind.as_deref().filter(|v| !v.is_empty()) {
        req = req.bind(kind);
    }
    let rows = req.bind(limit).fetch_all(&st.db).await.api_err()?;
    let items: Vec<AnomalyOut> = rows.into_iter().map(AnomalyOut::from).collect();
    Ok(Json(
        serde_json::json!({ "items": items, "total": items.len() }),
    ))
}

async fn summary(
    State(st): State<AppState>,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    let hours = q.hours.clamp(1, 24 * 90);
    let since = crate::engine::health::now_secs() - hours * 3_600;

    let by_level =
        sqlx::query("SELECT level, COUNT(*) AS n FROM data_anomaly WHERE at >= ? GROUP BY level")
            .bind(since)
            .fetch_all(&st.db)
            .await
            .api_err()?;
    let by_method =
        sqlx::query("SELECT method, COUNT(*) AS n FROM data_anomaly WHERE at >= ? GROUP BY method")
            .bind(since)
            .fetch_all(&st.db)
            .await
            .api_err()?;
    let by_object = sqlx::query(
        "SELECT kind, schema, tbl, COUNT(*) AS n, MAX(at) AS last_at \
         FROM data_anomaly WHERE at >= ? GROUP BY kind, schema, tbl ORDER BY n DESC LIMIT 10",
    )
    .bind(since)
    .fetch_all(&st.db)
    .await
    .api_err()?;

    let mut levels = serde_json::Map::new();
    for r in &by_level {
        levels.insert(
            r.get::<String, _>("level"),
            serde_json::json!(r.get::<i64, _>("n")),
        );
    }
    let mut methods = serde_json::Map::new();
    for r in &by_method {
        methods.insert(
            r.get::<String, _>("method"),
            serde_json::json!(r.get::<i64, _>("n")),
        );
    }
    let objects: Vec<serde_json::Value> = by_object
        .iter()
        .map(|r| {
            let kind: String = r.get("kind");
            let schema: String = r.get("schema");
            let tbl: String = r.get("tbl");
            let object = if kind == "mv" {
                format!("{schema}.{tbl}")
            } else {
                tbl
            };
            serde_json::json!({
                "object": object,
                "kind": kind,
                "count": r.get::<i64, _>("n"),
                "last_at": fmt_ts(r.get::<i64, _>("last_at")),
            })
        })
        .collect();

    Ok(Json(serde_json::json!({
        "hours": hours,
        "by_level": levels,
        "by_method": methods,
        "top_objects": objects,
    })))
}

async fn scan(State(st): State<AppState>) -> ApiResult<Json<serde_json::Value>> {
    let found = crate::engine::anomaly::scan(&st).await.api_err()?;
    Ok(Json(serde_json::json!({ "ok": true, "found": found })))
}
