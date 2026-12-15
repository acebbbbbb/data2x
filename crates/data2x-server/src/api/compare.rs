//! 对账接口：按任务 / 按单表，比源端和目标端。

use crate::api::connections::load_cfg;
use crate::compare::{self, KeyPair, Opts, TableReport, TableSpec};
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::routing::post;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use std::sync::Arc;

#[derive(Debug, Deserialize)]
pub struct JobCompareIn {
    /// 给定时用那次运行真正用过的切片条件，否则按“今天”重算
    #[serde(default)]
    pub run_id: Option<i64>,
    #[serde(default)]
    pub max_keys: Option<usize>,
    #[serde(default)]
    pub sample: Option<usize>,
    #[serde(default)]
    pub buckets: Option<usize>,
    /// 只比这几张目标表（空 = 全部）
    #[serde(default)]
    pub only: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct JobCompareOut {
    pub job_id: i64,
    pub run_id: Option<i64>,
    pub tables: Vec<TableReport>,
    pub ok: i64,
    pub missing: i64,
    pub extra: i64,
    pub errors: i64,
    pub elapsed_ms: u128,
}

fn opts_of(max_keys: Option<usize>, sample: Option<usize>, buckets: Option<usize>) -> Opts {
    let d = Opts::default();
    Opts {
        max_keys: max_keys.unwrap_or(d.max_keys).clamp(1_000, 2_000_000),
        sample: sample.unwrap_or(d.sample).clamp(1, 500),
        buckets: buckets.unwrap_or(d.buckets).clamp(2, 256),
    }
}

async fn compare_job(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(inp): Json<JobCompareIn>,
) -> ApiResult<Json<JobCompareOut>> {
    let t0 = std::time::Instant::now();
    let job = sqlx::query("SELECT * FROM job WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .api_err()?
        .ok_or_else(|| ApiError::not_found("任务不存在"))?;
    let src = load_cfg(&st.db, job.get("source_conn_id")).await?;
    let dst = load_cfg(&st.db, job.get("target_conn_id")).await?;
    let target_db: String = job.get("target_db");
    let rows = sqlx::query("SELECT * FROM job_table WHERE job_id = ? ORDER BY id")
        .bind(id)
        .fetch_all(&st.db)
        .await
        .api_err()?;

    let o = Arc::new(opts_of(inp.max_keys, inp.sample, inp.buckets));
    let src = Arc::new(src);
    let dst = Arc::new(dst);
    let target_db = Arc::new(target_db);

    // 每张表之间互不依赖，4 路并发；单表内部是 2 次 count + 2 次取键
    let mut set = tokio::task::JoinSet::new();
    for r in rows {
        let target: String = r.get("target_table");
        if !inp.only.is_empty() && !inp.only.iter().any(|t| t.eq_ignore_ascii_case(&target)) {
            continue;
        }
        let jt_id: i64 = r.get("id");
        let schema: String = r.get("source_schema");
        let table: String = r.get("source_table");
        let raw_cols: Option<String> = r.get("columns");
        let columns: Vec<crate::engine::conf::MappedColumn> = raw_cols
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let where_condition: Option<String> = r.get("where_condition");
        let load_mode: String = r.get("load_mode");
        let slice_column: Option<String> = r.get("slice_column");
        let slice_days: i64 = r.get("slice_days");

        // 全选列的任务 columns 为空，切片条件的日期格式要靠列类型判断，补一次元数据
        let mut columns = columns;
        if columns.is_empty() && load_mode == "slice" {
            if let Ok(mc) = crate::meta::columns(&src, &schema, &table).await {
                columns = mc
                    .iter()
                    .map(|c| crate::engine::conf::MappedColumn {
                        src: c.name.clone(),
                        dst: c.name.clone(),
                        data_type: Some(c.data_type.clone()),
                    })
                    .collect();
            }
        }

        let computed = crate::engine::conf::where_parts(
            where_condition.as_deref(),
            if load_mode == "slice" {
                slice_column.as_deref()
            } else {
                None
            },
            slice_days,
            &src.kind,
            &columns,
        );

        // 运行当时的条件优先：切片是按“今天”算的，事后重算会漂
        let stored: Option<String> = match inp.run_id {
            Some(rid) => sqlx::query_scalar::<_, Option<String>>(
                "SELECT src_where FROM run_table WHERE run_id = ? AND job_table_id = ?",
            )
            .bind(rid)
            .bind(jt_id)
            .fetch_optional(&st.db)
            .await
            .api_err()?
            .flatten(),
            None => None,
        };
        let filter = stored.or(computed);

        let map: Vec<KeyPair> = columns
            .iter()
            .map(|c| KeyPair {
                src: c.src.clone(),
                dst: c.dst.clone(),
            })
            .collect();

        let (src, dst, target_db, o2) = (src.clone(), dst.clone(), target_db.clone(), o.clone());
        let schema2 = schema.clone();
        set.spawn(async move {
            let pk_src = crate::meta::primary_key(&src, &schema2, &table)
                .await
                .unwrap_or_default();
            let keys: Vec<KeyPair> = pk_src
                .iter()
                .map(|k| KeyPair {
                    src: k.clone(),
                    dst: columns
                        .iter()
                        .find(|c| c.src.eq_ignore_ascii_case(k))
                        .map(|c| c.dst.clone())
                        .unwrap_or_else(|| k.clone()),
                })
                .collect();
            let spec = TableSpec {
                source_schema: schema2,
                source_table: table,
                target_table: target,
                filter,
                map,
                keys,
            };
            compare::compare_table(&src, &dst, &target_db, &spec, &o2).await
        });
    }

    let mut tables = Vec::new();
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok(t) => tables.push(t),
            Err(e) => return Err(ApiError::internal(format!("对账任务失败: {e}"))),
        }
    }
    tables.sort_by(|a, b| a.target_table.cmp(&b.target_table));
    let ok = tables.iter().filter(|t| t.verdict == "OK").count() as i64;
    let missing: i64 = tables.iter().map(|t| t.missing).sum();
    let extra: i64 = tables.iter().map(|t| t.extra).sum();
    let errors = tables.iter().filter(|t| t.verdict == "ERROR").count() as i64;
    Ok(Json(JobCompareOut {
        job_id: id,
        run_id: inp.run_id,
        tables,
        ok,
        missing,
        extra,
        errors,
        elapsed_ms: t0.elapsed().as_millis(),
    }))
}

#[derive(Debug, Deserialize)]
pub struct TableCompareIn {
    pub source_conn_id: i64,
    pub target_conn_id: i64,
    pub target_db: String,
    pub source_schema: String,
    pub source_table: String,
    pub target_table: String,
    #[serde(default)]
    pub filter: Option<String>,
    #[serde(default)]
    pub keys: Vec<KeyPair>,
    #[serde(default)]
    pub map: Vec<KeyPair>,
    #[serde(default)]
    pub max_keys: Option<usize>,
    #[serde(default)]
    pub sample: Option<usize>,
    #[serde(default)]
    pub buckets: Option<usize>,
}

async fn compare_one(
    State(st): State<AppState>,
    Json(inp): Json<TableCompareIn>,
) -> ApiResult<Json<TableReport>> {
    let src = load_cfg(&st.db, inp.source_conn_id).await?;
    let dst = load_cfg(&st.db, inp.target_conn_id).await?;
    let keys = if inp.keys.is_empty() {
        crate::meta::primary_key(&src, &inp.source_schema, &inp.source_table)
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|k| KeyPair {
                src: k.clone(),
                dst: k,
            })
            .collect()
    } else {
        inp.keys
    };
    let spec = TableSpec {
        source_schema: inp.source_schema,
        source_table: inp.source_table,
        target_table: inp.target_table,
        filter: inp.filter,
        map: inp.map,
        keys,
    };
    let o = opts_of(inp.max_keys, inp.sample, inp.buckets);
    Ok(Json(
        compare::compare_table(&src, &dst, &inp.target_db, &spec, &o).await,
    ))
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/compare/job/{id}", post(compare_job))
        .route("/api/compare/table", post(compare_one))
}
