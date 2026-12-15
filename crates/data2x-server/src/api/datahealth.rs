//! 数据健康的 HTTP 面：巡检概览、对象列表、历史曲线、数据契约 CRUD、手动巡检、
//! 以及「改表前先问一句」的变更影响分析（`GET /api/impact`）。
//!
//! 为什么不复用 `/api/stats/*`：那套是「系统指标」（CPU/内存/行数速率），
//! 这套是「数据指标」（滞后、行数、去重数、MV 状态），判定规则和告警冷却都不同；
//! 混在一起会让两边的语义都变糊。
//!
//! 契约见 `docs/CHANGES_V090.md` 与 `engine/health.rs` 的模块注释。

use crate::engine::health::{self, Contract, Impact};
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;

/// 数据健康相关路由。`api/mod.rs` 已经把 Router merge 进控制面，不要重复挂。
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/datahealth/overview", get(overview))
        .route("/api/datahealth/objects", get(objects))
        .route("/api/datahealth/history", get(history))
        .route(
            "/api/datahealth/contracts",
            get(contracts).post(create_contract),
        )
        .route(
            "/api/datahealth/contracts/{id}",
            axum::routing::put(update_contract).delete(delete_contract),
        )
        .route("/api/datahealth/sample", post(sample_now))
        .route("/api/datahealth/seed", post(seed))
        .route("/api/impact", get(impact))
}

#[derive(Debug, Deserialize, Default)]
struct ObjectsQuery {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    q: String,
    #[serde(default)]
    limit: Option<i64>,
}

#[derive(Debug, Deserialize, Default)]
struct HistoryQuery {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    conn_id: i64,
    #[serde(default)]
    schema: String,
    #[serde(default)]
    tbl: String,
    #[serde(default)]
    hours: Option<i64>,
}

/// 每条对象的最新样本（流水表按对象取最后一行）。
const LATEST_SQL: &str = "
    SELECT h.kind, h.conn_id, h.schema, h.tbl, h.rows, h.key_rows, h.freshness_secs,
           h.state, h.last_ok_ts, h.fails_1h, h.src_rows, h.status, h.detail, h.ts
    FROM data_health h
    WHERE h.ts = (SELECT MAX(d.ts) FROM data_health d
                  WHERE d.kind = h.kind AND d.conn_id = h.conn_id
                    AND d.schema = h.schema AND d.tbl = h.tbl)
      -- state=GONE 是「对象已消失」的终态样本（见 engine::health::gone_mv_sample），只用于关告警，不在列表里展示
      AND h.state <> 'GONE'";

fn row_to_json(r: &sqlx::sqlite::SqliteRow) -> Value {
    json!({
        "kind": r.get::<String, _>("kind"),
        "conn_id": r.get::<i64, _>("conn_id"),
        "schema": r.get::<String, _>("schema"),
        "tbl": r.get::<String, _>("tbl"),
        "rows": r.get::<i64, _>("rows"),
        "key_rows": r.get::<i64, _>("key_rows"),
        "freshness_secs": r.get::<i64, _>("freshness_secs"),
        "state": r.get::<String, _>("state"),
        "last_ok_ts": r.get::<i64, _>("last_ok_ts"),
        "fails_1h": r.get::<i64, _>("fails_1h"),
        "src_rows": r.get::<i64, _>("src_rows"),
        "status": r.get::<String, _>("status"),
        "detail": r.get::<String, _>("detail"),
        "ts": r.get::<i64, _>("ts"),
    })
}

/// `GET /api/datahealth/overview` — 红黄绿计数 + 最差对象 + 最近采样时间。
async fn overview(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let sql = format!("SELECT * FROM ({LATEST_SQL}) ORDER BY CASE status WHEN 'red' THEN 0 WHEN 'yellow' THEN 1 ELSE 2 END, rows DESC");
    let rows = sqlx::query(&sql).fetch_all(&st.db).await.api_err()?;
    let mut red = 0i64;
    let mut yellow = 0i64;
    let mut green = 0i64;
    let mut mvs = 0i64;
    let mut tables = 0i64;
    let mut mine = Vec::new();
    let mut last_ts = 0i64;
    for r in &rows {
        match r.get::<String, _>("status").as_str() {
            "red" => red += 1,
            "yellow" => yellow += 1,
            _ => green += 1,
        }
        if r.get::<String, _>("kind") == "mv" {
            mvs += 1;
        } else {
            tables += 1;
        }
        let ts: i64 = r.get("ts");
        last_ts = last_ts.max(ts);
        if mine.len() < 10 && r.get::<String, _>("status") != "green" {
            mine.push(row_to_json(r));
        }
    }
    Ok(Json(json!({
        "ok": true,
        "sampled_at": last_ts,
        "sampled_ago_secs": if last_ts > 0 { health::now_secs() - last_ts } else { -1 },
        "counts": { "red": red, "yellow": yellow, "green": green, "mvs": mvs, "tables": tables },
        "issues": mine,
    })))
}

/// `GET /api/datahealth/objects` — 最新样本列表（支持 kind/status/关键词过滤）。
async fn objects(
    State(st): State<AppState>,
    Query(q): Query<ObjectsQuery>,
) -> ApiResult<Json<Value>> {
    let sql = format!("SELECT * FROM ({LATEST_SQL}) WHERE 1=1 ORDER BY ts DESC");
    let mut rows: Vec<sqlx::sqlite::SqliteRow> =
        sqlx::query(&sql).fetch_all(&st.db).await.api_err()?;
    let kind = q.kind.trim().to_string();
    let status = q.status.trim().to_string();
    let kw = q.q.trim().to_lowercase();
    rows.retain(|r| {
        let k: String = r.get("kind");
        let s: String = r.get("status");
        let name = format!(
            "{}.{}",
            r.get::<String, _>("schema"),
            r.get::<String, _>("tbl")
        )
        .to_lowercase();
        (kind.is_empty() || k == kind)
            && (status.is_empty() || s == status)
            && (kw.is_empty() || name.contains(&kw))
    });
    let total = rows.len();
    let limit = q.limit.unwrap_or(500).clamp(1, 2_000) as usize;
    let items: Vec<Value> = rows.iter().take(limit).map(row_to_json).collect();
    Ok(Json(json!({ "ok": true, "total": total, "items": items })))
}

/// `GET /api/datahealth/history` — 某个对象的时间序列（默认 24 小时）。
async fn history(
    State(st): State<AppState>,
    Query(q): Query<HistoryQuery>,
) -> ApiResult<Json<Value>> {
    if q.tbl.trim().is_empty() {
        return Err(ApiError::bad_request("tbl 不能为空"));
    }
    let hours = q.hours.unwrap_or(24).clamp(1, 24 * 90);
    let since = health::now_secs() - hours * 3_600;
    let kind = if q.kind.trim().is_empty() {
        "table"
    } else {
        q.kind.trim()
    };
    let rows = sqlx::query(
        "SELECT ts, rows, key_rows, freshness_secs, status, detail
         FROM data_health
         WHERE kind = ? AND conn_id = ? AND schema = ? AND tbl = ? AND ts >= ?
         ORDER BY ts ASC",
    )
    .bind(kind)
    .bind(q.conn_id)
    .bind(q.schema.trim())
    .bind(q.tbl.trim())
    .bind(since)
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "ts": r.get::<i64, _>("ts"),
                "rows": r.get::<i64, _>("rows"),
                "key_rows": r.get::<i64, _>("key_rows"),
                "freshness_secs": r.get::<i64, _>("freshness_secs"),
                "status": r.get::<String, _>("status"),
                "detail": r.get::<String, _>("detail"),
            })
        })
        .collect();
    Ok(Json(json!({ "ok": true, "items": items })))
}

/// 契约的入参。
#[derive(Debug, Deserialize)]
struct ContractIn {
    #[serde(default = "default_kind")]
    kind: String,
    #[serde(default)]
    conn_id: i64,
    #[serde(default)]
    schema: String,
    #[serde(default)]
    tbl: String,
    #[serde(default)]
    date_col: String,
    #[serde(default)]
    key_cols: String,
    #[serde(default)]
    max_lag_secs: i64,
    #[serde(default)]
    row_delta_pct: f64,
    #[serde(default)]
    src_conn_id: i64,
    #[serde(default)]
    src_schema: String,
    #[serde(default)]
    src_tbl: String,
    #[serde(default = "default_enabled")]
    enabled: bool,
    #[serde(default)]
    note: String,
}

fn default_kind() -> String {
    "table".to_string()
}
fn default_enabled() -> bool {
    true
}

/// `GET /api/datahealth/contracts` — 列出全部契约。
async fn contracts(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query(
        "SELECT id, kind, conn_id, schema, tbl, date_col, key_cols, max_lag_secs,
                row_delta_pct, src_conn_id, src_schema, src_tbl, enabled, note, created_at, updated_at
         FROM data_contract ORDER BY kind, schema, tbl",
    )
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<i64, _>("id"),
                "kind": r.get::<String, _>("kind"),
                "conn_id": r.get::<i64, _>("conn_id"),
                "schema": r.get::<String, _>("schema"),
                "tbl": r.get::<String, _>("tbl"),
                "date_col": r.get::<String, _>("date_col"),
                "key_cols": r.get::<String, _>("key_cols"),
                "max_lag_secs": r.get::<i64, _>("max_lag_secs"),
                "row_delta_pct": r.get::<f64, _>("row_delta_pct"),
                "src_conn_id": r.get::<i64, _>("src_conn_id"),
                "src_schema": r.get::<String, _>("src_schema"),
                "src_tbl": r.get::<String, _>("src_tbl"),
                "enabled": r.get::<i64, _>("enabled") != 0,
                "note": r.get::<String, _>("note"),
                "created_at": r.get::<i64, _>("created_at"),
                "updated_at": r.get::<i64, _>("updated_at"),
            })
        })
        .collect();
    Ok(Json(json!({ "ok": true, "items": items })))
}

/// 校验契约：表名/库名不能空，阈值不能为负，百分比不能超过 100。
fn validate(c: &ContractIn) -> ApiResult<()> {
    if !c.kind.eq_ignore_ascii_case("table") && !c.kind.eq_ignore_ascii_case("mv") {
        return Err(ApiError::bad_request("kind 只能是 table 或 mv"));
    }
    if c.tbl.trim().is_empty() {
        return Err(ApiError::bad_request("tbl 不能为空"));
    }
    if c.max_lag_secs < 0 || c.row_delta_pct < 0.0 || c.row_delta_pct > 100.0 {
        return Err(ApiError::bad_request(
            "max_lag_secs 不能为负，row_delta_pct 必须在 0–100 之间",
        ));
    }
    if c.src_conn_id > 0 && c.src_tbl.trim().is_empty() {
        return Err(ApiError::bad_request("配置了源连接就必须填 src_tbl"));
    }
    Ok(())
}

/// `POST /api/datahealth/contracts` — 新建契约（同对象重复创建等于更新）。
async fn create_contract(
    State(st): State<AppState>,
    Json(c): Json<ContractIn>,
) -> ApiResult<Json<Value>> {
    validate(&c)?;
    let now = health::now_secs();
    sqlx::query(
        "INSERT INTO data_contract
         (kind, conn_id, schema, tbl, date_col, key_cols, max_lag_secs, row_delta_pct,
          src_conn_id, src_schema, src_tbl, enabled, note, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(kind, conn_id, schema, tbl) DO UPDATE SET
           date_col = excluded.date_col, key_cols = excluded.key_cols,
           max_lag_secs = excluded.max_lag_secs, row_delta_pct = excluded.row_delta_pct,
           src_conn_id = excluded.src_conn_id, src_schema = excluded.src_schema,
           src_tbl = excluded.src_tbl, enabled = excluded.enabled, note = excluded.note,
           updated_at = excluded.updated_at",
    )
    .bind(c.kind.to_lowercase())
    .bind(c.conn_id)
    .bind(c.schema.trim())
    .bind(c.tbl.trim())
    .bind(c.date_col.trim())
    .bind(c.key_cols.trim())
    .bind(c.max_lag_secs)
    .bind(c.row_delta_pct)
    .bind(c.src_conn_id)
    .bind(c.src_schema.trim())
    .bind(c.src_tbl.trim())
    .bind(c.enabled as i64)
    .bind(c.note.trim())
    .bind(now)
    .bind(now)
    .execute(&st.db)
    .await
    .api_err()?;
    Ok(Json(json!({ "ok": true })))
}

/// `PUT /api/datahealth/contracts/{id}` — 改一条契约（整条替换）。
async fn update_contract(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(c): Json<ContractIn>,
) -> ApiResult<Json<Value>> {
    validate(&c)?;
    let n = sqlx::query(
        "UPDATE data_contract SET kind=?, conn_id=?, schema=?, tbl=?, date_col=?, key_cols=?,
                max_lag_secs=?, row_delta_pct=?, src_conn_id=?, src_schema=?, src_tbl=?,
                enabled=?, note=?, updated_at=?
         WHERE id = ?",
    )
    .bind(c.kind.to_lowercase())
    .bind(c.conn_id)
    .bind(c.schema.trim())
    .bind(c.tbl.trim())
    .bind(c.date_col.trim())
    .bind(c.key_cols.trim())
    .bind(c.max_lag_secs)
    .bind(c.row_delta_pct)
    .bind(c.src_conn_id)
    .bind(c.src_schema.trim())
    .bind(c.src_tbl.trim())
    .bind(c.enabled as i64)
    .bind(c.note.trim())
    .bind(health::now_secs())
    .bind(id)
    .execute(&st.db)
    .await
    .api_err()?
    .rows_affected();
    if n == 0 {
        return Err(ApiError::not_found(format!("契约 {id} 不存在")));
    }
    Ok(Json(json!({ "ok": true })))
}

/// `DELETE /api/datahealth/contracts/{id}`
async fn delete_contract(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<Value>> {
    let n = sqlx::query("DELETE FROM data_contract WHERE id = ?")
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?
        .rows_affected();
    if n == 0 {
        return Err(ApiError::not_found(format!("契约 {id} 不存在")));
    }
    Ok(Json(json!({ "ok": true })))
}

/// `POST /api/datahealth/sample` — 立刻巡检一轮（不等 15 分钟）。
async fn sample_now(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let sampled = health::sample_all(&st).await.map_err(ApiError::internal)?;
    let fired = health::evaluate(&st).await.map_err(ApiError::internal)?;
    Ok(Json(
        json!({ "ok": true, "sampled": sampled, "alerts": fired }),
    ))
}

#[derive(Debug, Deserialize, Default)]
struct SeedIn {
    #[serde(default)]
    max_lag_hours: Option<i64>,
    #[serde(default)]
    row_delta_pct: Option<f64>,
}

/// `POST /api/datahealth/seed` — 为所有启用中任务的写目标表补建契约。
///
/// 默认「36 小时没更新算红、行数环比掉 30% 算黄」；已存在的契约不覆盖。
async fn seed(State(st): State<AppState>, body: Option<Json<SeedIn>>) -> ApiResult<Json<Value>> {
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let lag_hours = b.max_lag_hours.unwrap_or(36).clamp(1, 24 * 30);
    let delta = b.row_delta_pct.unwrap_or(30.0).clamp(0.0, 100.0);
    let created = health::seed_contracts(&st, lag_hours * 3_600, delta)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(json!({
        "ok": true,
        "created": created,
        "max_lag_hours": lag_hours,
        "row_delta_pct": delta,
    })))
}

#[derive(Debug, Deserialize, Default)]
struct ImpactQuery {
    #[serde(default)]
    schema: String,
    #[serde(default)]
    table: String,
    /// 兼容用：也接受 `tbl`。
    #[serde(default)]
    tbl: String,
}

/// `GET /api/impact?schema=&table=` — 改这张表会打断谁。
///
/// 返回 `{risk, mvs, partitioned_mvs, jobs, advice}`。`risk=critical` 表示这张表是
/// 分区物化视图的基表，做 schema change 会把 MV 打成 SCHEMA_CHANGE（2026-12-05 事故）。
async fn impact(
    State(st): State<AppState>,
    Query(q): Query<ImpactQuery>,
) -> ApiResult<Json<Impact>> {
    let tbl = if q.table.trim().is_empty() {
        q.tbl.trim()
    } else {
        q.table.trim()
    };
    if tbl.is_empty() {
        return Err(ApiError::bad_request("table 不能为空"));
    }
    let schema = q.schema.trim();
    let out: Impact = health::impact(&st, schema, tbl)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(out))
}

/// 供其它模块复用的对象键（目前只有告警用）。
#[allow(dead_code)]
pub fn object_key(c: &Contract) -> String {
    c.object()
}
