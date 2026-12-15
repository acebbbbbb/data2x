//! 诊断用：验证原生读取速度、CSV 转义、stream load 正确性。
//! 建的都是 `d2x_*` 临时表，测完自己清理。
//!
//! 这些接口能跑任意只读 SQL / 看任意表内容，等价「全库读」，因此**全部仅 admin**：
//! 每个 handler 第一行都调用 [`crate::api::auth::require_admin`]（认证关闭时放行，
//! 与全局守卫一致）。

use crate::api::auth::require_admin;
use crate::api::connections::load_cfg;
use crate::engine::csv::{self, QuoteStyle};
use crate::engine::doris::{stream_load, DorisTarget};
use crate::error::{ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use hdbconnect::HdbValue;
use serde::Deserialize;
use serde_json::json;
use std::time::Instant;

#[derive(Deserialize)]
pub struct DropBody {
    pub conn: i64,
    pub db: String,
    pub table: String,
}

/// 清理压测留下的 `d2x_*` 表。只允许删这个前缀，防止误删业务表。
pub async fn drop_test_table(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<DropBody>,
) -> ApiResult<Json<serde_json::Value>> {
    require_admin(&st, &headers).await?;
    let ok = b.table.starts_with("d2x_")
        && b.table
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !ok {
        return Err(crate::error::ApiError::bad_request(
            "只允许删除 d2x_ 开头的测试表",
        ));
    }
    let cfg = load_cfg(&st.db, b.conn).await?;
    crate::meta::mysql::exec(
        &cfg,
        &format!("DROP TABLE IF EXISTS `{}`.`{}`", b.db, b.table),
    )
    .await
    .map_err(|e| crate::error::ApiError::bad_request(format!("{e:#}")))?;
    Ok(Json(json!({"ok": true})))
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/probe/native", get(probe))
        .route("/api/probe/csv", get(csv_probe))
        .route("/api/probe/native_run", get(native_run))
        .route("/api/probe/scalar", get(scalar))
        .route("/api/probe/rows", get(rows))
        .route("/api/probe/drop", post(drop_test_table))
}

#[derive(Deserialize)]
pub struct RowsQ {
    pub conn: i64,
    pub sql: String,
    pub limit: Option<usize>,
}

/// 诊断用：跑一条只读 SQL，原样返回列名和所有行（最多 2000 行）。
/// 只允许 SELECT / WITH，避免误改数据。
pub async fn rows(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RowsQ>,
) -> ApiResult<Json<serde_json::Value>> {
    require_admin(&st, &headers).await?;
    let cfg = load_cfg(&st.db, q.conn).await?;
    let sql = q.sql.trim().trim_end_matches(';').to_string();
    let low = sql.to_ascii_lowercase();
    if !(low.starts_with("select") || low.starts_with("with")) {
        return Err(crate::error::ApiError::bad_request("只允许 SELECT 查询"));
    }
    let limit = q.limit.unwrap_or(200).clamp(1, 2000);
    if crate::engine::source::is_hana(&cfg.kind) {
        let out = tokio::task::spawn_blocking(
            move || -> anyhow::Result<(Vec<String>, Vec<Vec<String>>, f64)> {
                let conn = crate::meta::hana::connect(&cfg)?;
                // 只计服务端执行 + 取数时间，不含建连——性能对比要的是这个数
                let t0 = std::time::Instant::now();
                let mut rs = conn.query(sql.as_str())?;
                let cols: Vec<String> = rs
                    .metadata()
                    .iter()
                    .map(|m| m.columnname().to_string())
                    .collect();
                let mut rows: Vec<Vec<String>> = Vec::new();
                let mut buf: Vec<u8> = Vec::with_capacity(128);
                while let Some(row) = rs.next_row()? {
                    let mut cells = Vec::with_capacity(cols.len());
                    for v in row.collect::<Vec<hdbconnect::HdbValue<'static>>>() {
                        buf.clear();
                        crate::engine::source::hana_cell(&mut buf, &v, true);
                        let mut s = String::from_utf8_lossy(&buf).to_string();
                        if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
                            s = s[1..s.len() - 1].replace("\"\"", "\"");
                        }
                        cells.push(s);
                    }
                    rows.push(cells);
                    if rows.len() >= limit {
                        break;
                    }
                }
                Ok((cols, rows, t0.elapsed().as_secs_f64() * 1000.0))
            },
        )
        .await
        .api_err()?
        .map_err(|e| crate::error::ApiError::bad_request(format!("{e:#}")))?;
        return Ok(Json(
            json!({"columns": out.0, "rows": out.1, "elapsed_ms": out.2}),
        ));
    }
    let t0 = std::time::Instant::now();
    let (cols, data) = crate::meta::mysql::query_rows_cols(&cfg, &sql, limit)
        .await
        .map_err(|e| crate::error::ApiError::bad_request(format!("{e:#}")))?;
    Ok(Json(
        json!({"columns": cols, "rows": data, "elapsed_ms": t0.elapsed().as_secs_f64() * 1000.0}),
    ))
}

#[derive(Deserialize)]
pub struct ScalarQ {
    pub conn: i64,
    pub sql: String,
}

/// 诊断用：在指定连接上跑一条返回单个整数的 SQL（只读用途）。
pub async fn scalar(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ScalarQ>,
) -> ApiResult<Json<serde_json::Value>> {
    require_admin(&st, &headers).await?;
    let cfg = load_cfg(&st.db, q.conn).await?;
    let v = if crate::engine::source::is_hana(&cfg.kind) {
        tokio::task::spawn_blocking({
            let cfg = cfg.clone();
            let sql = q.sql.clone();
            move || crate::meta::hana::scalar_i64(&cfg, &sql)
        })
        .await
        .api_err()?
    } else {
        crate::meta::mysql::scalar_i64(&cfg, &q.sql).await
    };
    match v {
        Ok(n) => Ok(Json(json!({"value": n}))),
        Err(e) => Err(crate::error::ApiError::bad_request(format!("{e:#}"))),
    }
}

#[derive(Deserialize)]
pub struct RunQ {
    pub src: i64,
    pub dst: i64,
    pub schema: String,
    pub table: String,
    /// 0 = 全部列
    #[serde(default)]
    pub cols: usize,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub uploaders: usize,
    /// 保留目标表（默认测完删掉）
    #[serde(default)]
    pub keep: bool,
}

/// 跑一遍完整的原生通路：建表 → 读 HANA → CSV → 多路 stream load → 行数校验。
pub async fn native_run(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RunQ>,
) -> ApiResult<Json<serde_json::Value>> {
    require_admin(&st, &headers).await?;
    use crate::engine::native::{self, Spec};
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    let src = load_cfg(&st.db, q.src).await?;
    let dst = load_cfg(&st.db, q.dst).await?;
    let db = dst
        .database
        .clone()
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| crate::meta::DEFAULT_DORIS_DB.into());
    let target = if q.target.is_empty() {
        "d2x_native_probe".to_string()
    } else {
        q.target.clone()
    };

    let all_cols = crate::meta::columns(&src, &q.schema, &q.table)
        .await
        .map_err(|e| crate::error::ApiError::bad_request(format!("读字段失败：{e:?}")))?;
    let picked: Vec<crate::meta::ColumnInfo> = if q.cols > 0 && q.cols < all_cols.len() {
        all_cols.iter().take(q.cols).cloned().collect()
    } else {
        all_cols.clone()
    };
    let pk = crate::meta::primary_key(&src, &q.schema, &q.table)
        .await
        .unwrap_or_default();

    let (ddl, notes) = crate::ddl::build(&crate::ddl::DdlInput {
        src_kind: &src.kind,
        target_db: &db,
        target_table: &target,
        columns: &picked,
        key_columns: &pk,
        buckets: 8,
    });
    crate::meta::mysql::exec(&dst, &format!("DROP TABLE IF EXISTS `{db}`.`{target}`"))
        .await
        .map_err(|e| crate::error::ApiError::internal(format!("删表失败：{e:?}")))?;
    for stmt in ddl.split(';').map(|s| s.trim()).filter(|s| !s.is_empty()) {
        crate::meta::mysql::exec(&dst, stmt)
            .await
            .map_err(|e| crate::error::ApiError::internal(format!("建表失败：{e:?} / {stmt}")))?;
    }

    let uploaders = if q.uploaders > 0 { q.uploaders } else { 4 };
    let spec = Spec {
        run_id: 0,
        run_table_id: 0,
        src: src.clone(),
        dst: DorisTarget {
            host: dst.host.clone(),
            port: crate::meta::doris_http_port(&dst),
            user: dst.username.clone(),
            password: dst.password.clone(),
            db: db.clone(),
        },
        src_schema: q.schema.clone(),
        src_table: q.table.clone(),
        dst_table: target.clone(),
        src_columns: picked.iter().map(|c| c.name.clone()).collect(),
        dst_columns: picked.iter().map(|c| c.name.clone()).collect(),
        where_condition: None,
        uploaders,
        chunk_bytes: native::default_chunk_bytes(),
        // 探针是压测/验证用的临时同步：不落盘、不切片，测的就是裸吞吐。
        spool_dir: None,
        slices: Vec::new(),
        readers: 1,
        extra_exprs: Vec::new(),
    };

    let cancel = Arc::new(AtomicBool::new(false));
    let progress = Arc::new(native::Progress::default());
    let out = tokio::task::spawn_blocking({
        let spec = spec.clone();
        let cancel = cancel.clone();
        let progress = progress.clone();
        move || native::run_blocking(&spec, cancel, progress)
    })
    .await
    .api_err()?
    .map_err(|e| crate::error::ApiError::internal(format!("{e:#}")))?;

    let dst_cnt = crate::meta::count_rows(&dst, &db, &target, None).await.ok();
    let src_cnt = crate::meta::count_rows(&src, &q.schema, &q.table, None)
        .await
        .ok();

    if !q.keep {
        let _ = crate::meta::mysql::exec(&dst, &format!("DROP TABLE IF EXISTS `{db}`.`{target}`"))
            .await;
    }

    Ok(Json(json!({
        "columns": picked.len(),
        "uploaders": uploaders,
        "target": format!("{db}.{target}"),
        "rows_read": out.rows_read,
        "rows_loaded": out.rows_loaded,
        "mb": (out.bytes as f64 / 1e6 * 100.0).round() / 100.0,
        "seconds": (out.secs * 100.0).round() / 100.0,
        "rows_per_sec": (out.rows_loaded as f64 / out.secs).round(),
        "mb_per_sec": ((out.bytes as f64 / 1e6) / out.secs * 10.0).round() / 10.0,
        "batches": out.batches,
        "src_rows": src_cnt,
        "dst_rows": dst_cnt,
        "ddl_notes": notes,
    })))
}

#[derive(Deserialize)]
pub struct ProbeQ {
    pub conn: i64,
    pub schema: String,
    pub table: String,
    #[serde(default)]
    pub cols: usize,
}

fn cell(v: &HdbValue<'static>) -> String {
    use HdbValue::*;
    match v {
        NULL => "\\N".to_string(),
        STRING(s) => s.clone(),
        DBSTRING(b) => crate::engine::source::hana_text(b),
        BINARY(b) => crate::engine::source::hex_upper(b),
        other => other.to_string(),
    }
}

/// 读整表（或前 N 列），拼成 CSV 行并统计「行/秒、MB/秒」，不落盘不写库。
pub async fn probe(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ProbeQ>,
) -> ApiResult<Json<serde_json::Value>> {
    require_admin(&st, &headers).await?;
    let cfg = load_cfg(&st.db, q.conn).await?;
    let cols = crate::meta::columns(&cfg, &q.schema, &q.table)
        .await
        .map_err(|e| crate::error::ApiError::bad_request(format!("{e:?}")))?;
    let use_cols: Vec<String> = if q.cols > 0 && q.cols < cols.len() {
        cols.iter().take(q.cols).map(|c| c.name.clone()).collect()
    } else {
        cols.iter().map(|c| c.name.clone()).collect()
    };
    let sel = use_cols
        .iter()
        .map(|c| format!("\"{}\"", c))
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!("SELECT {sel} FROM \"{}\".\"{}\"", q.schema, q.table);

    let res = tokio::task::spawn_blocking(move || -> anyhow::Result<(u64, u64, f64)> {
        let c = hdbconnect::Connection::new(cfg.url_hana().as_str())?;
        let t0 = Instant::now();
        let mut rs = c.query(sql.as_str())?;
        let mut rows: u64 = 0;
        let mut bytes: u64 = 0;
        while let Some(row) = rs.next_row()? {
            let vals = row.collect::<Vec<HdbValue<'static>>>();
            for (i, v) in vals.iter().enumerate() {
                if i > 0 {
                    bytes += 1;
                }
                bytes += cell(v).len() as u64;
            }
            bytes += 1;
            rows += 1;
        }
        Ok((rows, bytes, t0.elapsed().as_secs_f64()))
    })
    .await
    .api_err()?
    .map_err(|e| crate::error::ApiError::bad_request(format!("{e:?}")))?;

    let (rows, bytes, secs) = res;
    Ok(Json(json!({
        "columns": use_cols.len(),
        "rows": rows,
        "mb": (bytes as f64 / 1e6 * 100.0).round() / 100.0,
        "seconds": (secs * 100.0).round() / 100.0,
        "rows_per_sec": if secs > 0.0 { (rows as f64 / secs).round() } else { 0.0 },
        "mb_per_sec": if secs > 0.0 { ((bytes as f64 / 1e6) / secs * 10.0).round() / 10.0 } else { 0.0 },
    })))
}

#[derive(Deserialize)]
pub struct CsvQ {
    /// Doris 连接 id
    pub conn: i64,
    /// double | backslash
    #[serde(default)]
    pub style: String,
}

/// 造一张表，把带逗号/引号/换行/反斜杠/NULL 的值走一遍 stream load，再读回来比对。
pub async fn csv_probe(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<CsvQ>,
) -> ApiResult<Json<serde_json::Value>> {
    require_admin(&st, &headers).await?;
    let cfg = load_cfg(&st.db, q.conn).await?;
    let db = cfg
        .database
        .clone()
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| crate::meta::DEFAULT_DORIS_DB.into());
    let http_port = crate::meta::doris_http_port(&cfg);
    let t = DorisTarget {
        host: cfg.host.clone(),
        port: http_port,
        user: cfg.username.clone(),
        password: cfg.password.clone(),
        db: db.clone(),
    };
    let style = match q.style.as_str() {
        "backslash" => QuoteStyle::Backslash,
        _ => QuoteStyle::Double,
    };

    let table = "d2x_csv_probe";
    let ddl = format!(
        "CREATE TABLE IF NOT EXISTS `{db}`.`{table}` (`k` varchar(32) NOT NULL, `s` varchar(200) NULL, \
         `n` decimal(15,2) NULL, `t` datetime NULL) UNIQUE KEY(`k`) \
         DISTRIBUTED BY HASH(`k`) BUCKETS 1 PROPERTIES (\"replication_allocation\"=\"tag.location.default: 1\")"
    );
    crate::meta::mysql::exec(&cfg, &ddl)
        .await
        .map_err(|e| crate::error::ApiError::internal(format!("建表失败：{e:?}")))?;
    crate::meta::mysql::exec(&cfg, &format!("TRUNCATE TABLE `{db}`.`{table}`"))
        .await
        .map_err(|e| crate::error::ApiError::internal(format!("清表失败：{e:?}")))?;

    let tricky: Vec<(&str, &str, Option<&str>, Option<&str>)> = vec![
        ("k1", "a,b", Some("123.45"), Some("2024-01-02 03:04:05")),
        ("k2", "say \"hi\"", Some("-0.01"), None),
        ("k3", "line1\nline2", None, Some("2024-12-31 23:59:59")),
        ("k4", "back\\slash", Some("0.00"), None),
        ("k5", "tab\there", Some("999999999.99"), None),
    ];
    let mut body = Vec::new();
    for (k, s, n, t2) in &tricky {
        csv::push_text(&mut body, k, style);
        csv::push_sep(&mut body);
        csv::push_text(&mut body, s, style);
        csv::push_sep(&mut body);
        match n {
            Some(v) => csv::push_number(&mut body, v),
            None => csv::push_null(&mut body),
        }
        csv::push_sep(&mut body);
        match t2 {
            Some(v) => csv::push_text(&mut body, v, style),
            None => csv::push_null(&mut body),
        }
        csv::end_row(&mut body);
    }

    let label = format!("d2x_probe_{}", chrono::Utc::now().timestamp_millis());
    let outcome = tokio::task::spawn_blocking({
        let t = t.clone();
        let table = table.to_string();
        move || {
            let mut hint = None;
            stream_load(&t, &table, &label, &[], &body, &mut hint)
        }
    })
    .await
    .api_err()?;

    let readback = crate::meta::mysql::query_rows(
        &cfg,
        &format!("SELECT `k`,`s`,`n`,`t` FROM `{db}`.`{table}` ORDER BY `k`"),
    )
    .await
    .map_err(|e| crate::error::ApiError::internal(format!("读回失败：{e:?}")))?;

    Ok(Json(json!({
        "style": format!("{style:?}"),
        "load": match &outcome {
            Ok(o) => json!({"ok": true, "rows": o.rows, "bytes": o.bytes}),
            Err(e) => json!({"ok": false, "msg": e.message}),
        },
        "expected": tricky.iter().map(|(k,s,n,t2)| json!([k,s,n,t2])).collect::<Vec<_>>(),
        "actual": readback,
    })))
}
