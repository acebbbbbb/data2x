//! 平台概览首页的最近运行只读模型。
//!
//! control 的 `/api/overview` 不能为了渲染首页而引用 `api::runs` 的任务管理模块
//! （它包含启动、停止、重试等数据集成执行入口）。这里只保留首页需要的摘要字段
//! 和一个只读查询，后续拆 platform/integration crate 时属于平台自有的读模型。

use serde::Serialize;
use sqlx::{Row, SqlitePool};

#[derive(Serialize)]
pub struct RunOut {
    pub id: i64,
    pub job_id: i64,
    pub job_name: String,
    pub trigger: String,
    pub status: String,
    pub total_tables: i64,
    pub ok_tables: i64,
    pub failed_tables: i64,
    pub started_at: String,
    pub finished_at: Option<String>,
    pub message: Option<String>,
}

/// 只读查询，按 id 倒序取最近 `limit` 条运行摘要。
pub async fn list_runs(db: &SqlitePool, limit: i64) -> anyhow::Result<Vec<RunOut>> {
    let rows = sqlx::query(
        "SELECT r.*, j.name AS job_name FROM run r LEFT JOIN job j ON j.id = r.job_id \
         ORDER BY r.id DESC LIMIT ?",
    )
    .bind(limit)
    .fetch_all(db)
    .await?;
    Ok(rows.iter().map(run_out_from_row).collect())
}

pub(crate) fn run_out_from_row(r: &sqlx::sqlite::SqliteRow) -> RunOut {
    RunOut {
        id: r.get("id"),
        job_id: r.get("job_id"),
        job_name: r.get::<Option<String>, _>("job_name").unwrap_or_default(),
        trigger: r.get("trigger"),
        status: r.get("status"),
        total_tables: r.get("total_tables"),
        ok_tables: r.get("ok_tables"),
        failed_tables: r.get("failed_tables"),
        started_at: r.get("started_at"),
        finished_at: r.get("finished_at"),
        message: r.get("message"),
    }
}
