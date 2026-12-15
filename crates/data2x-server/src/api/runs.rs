use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::Row;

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

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default = "default_limit")]
    pub limit: i64,
}

fn default_limit() -> i64 {
    50
}

pub async fn list_runs(db: &sqlx::SqlitePool, limit: i64) -> anyhow::Result<Vec<RunOut>> {
    let rows = sqlx::query(
        "SELECT r.*, j.name AS job_name FROM run r LEFT JOIN job j ON j.id = r.job_id \
         ORDER BY r.id DESC LIMIT ?",
    )
    .bind(limit)
    .fetch_all(db)
    .await?;
    Ok(rows
        .iter()
        .map(|r| RunOut {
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
        })
        .collect())
}

pub(crate) async fn list(
    State(st): State<AppState>,
    Query(q): Query<ListQuery>,
) -> Result<Json<Vec<RunOut>>, crate::error::ApiError> {
    Ok(Json(list_runs(&st.db, q.limit.min(500)).await.api_err()?))
}

pub(crate) async fn detail(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, crate::error::ApiError> {
    let run = sqlx::query("SELECT * FROM run WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .api_err()?;
    let tables = sqlx::query("SELECT * FROM run_table WHERE run_id = ? ORDER BY id")
        .bind(id)
        .fetch_all(&st.db)
        .await
        .api_err()?;
    let events = sqlx::query("SELECT * FROM run_event WHERE run_id = ? ORDER BY id")
        .bind(id)
        .fetch_all(&st.db)
        .await
        .api_err()?;
    Ok(Json(serde_json::json!({
        "run": run.map(|r| serde_json::json!({
            "id": r.get::<i64, _>("id"),
            "job_id": r.get::<i64, _>("job_id"),
            "trigger": r.get::<String, _>("trigger"),
            "status": r.get::<String, _>("status"),
            "total_tables": r.get::<i64, _>("total_tables"),
            "ok_tables": r.get::<i64, _>("ok_tables"),
            "failed_tables": r.get::<i64, _>("failed_tables"),
            "started_at": r.get::<String, _>("started_at"),
            "finished_at": r.get::<Option<String>, _>("finished_at"),
            "message": r.get::<Option<String>, _>("message"),
        })),
        "tables": tables.iter().map(|r| serde_json::json!({
            "id": r.get::<i64, _>("id"),
            "job_table_id": r.get::<i64, _>("job_table_id"),
            "target_table": r.get::<String, _>("target_table"),
            "status": r.get::<String, _>("status"),
            "st_job_id": r.get::<Option<String>, _>("st_job_id"),
            "rows_written": r.get::<Option<i64>, _>("rows_written"),
            "src_rows": r.get::<Option<i64>, _>("src_rows"),
            "dst_rows": r.get::<Option<i64>, _>("dst_rows"),
            "started_at": r.get::<Option<String>, _>("started_at"),
            "finished_at": r.get::<Option<String>, _>("finished_at"),
            "message": r.get::<Option<String>, _>("message"),
        })).collect::<Vec<_>>(),
        "events": events.iter().map(|r| serde_json::json!({
            "ts": r.get::<String, _>("ts"),
            "level": r.get::<String, _>("level"),
            "target": r.get::<Option<String>, _>("target"),
            "message": r.get::<String, _>("message"),
        })).collect::<Vec<_>>(),
    })))
}

/// 重跑：把失败/停止的表再跑一遍（新建一次运行，历史保留）
async fn retry_failed(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, crate::error::ApiError> {
    let job_id: Option<i64> = sqlx::query_scalar("SELECT job_id FROM run WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .api_err()?;
    let job_id = job_id.ok_or_else(|| crate::error::ApiError::not_found("运行记录不存在"))?;
    let ids = crate::engine::runner::failed_table_ids(&st.db, id)
        .await
        .api_err()?;
    if ids.is_empty() {
        return Err(crate::error::ApiError::bad_request(
            "这次运行没有失败或停止的表",
        ));
    }
    match crate::engine::remote::start_sync(&st, job_id, "retry", Some(ids), None).await {
        Ok(run_id) => Ok(Json(serde_json::json!({ "ok": true, "run_id": run_id }))),
        Err(e) => Err(crate::error::ApiError::bad_request(format!("{e:#}"))),
    }
}

/// 单表重跑
async fn retry_table(
    State(st): State<AppState>,
    Path(rt_id): Path<i64>,
) -> Result<Json<serde_json::Value>, crate::error::ApiError> {
    let row = sqlx::query(
        "SELECT rt.job_table_id, r.job_id FROM run_table rt JOIN run r ON r.id = rt.run_id WHERE rt.id = ?",
    )
    .bind(rt_id)
    .fetch_optional(&st.db)
    .await
    .api_err()?
    .ok_or_else(|| crate::error::ApiError::not_found("表记录不存在"))?;
    let jt: i64 = row.get("job_table_id");
    let job_id: i64 = row.get("job_id");
    match crate::engine::remote::start_sync(&st, job_id, "retry", Some(vec![jt]), None).await {
        Ok(run_id) => Ok(Json(serde_json::json!({ "ok": true, "run_id": run_id }))),
        Err(e) => Err(crate::error::ApiError::bad_request(format!("{e:#}"))),
    }
}

async fn stop(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, crate::error::ApiError> {
    // 先标记，运行中会把 SeaTunnel 作业一起停掉
    sqlx::query("UPDATE run SET status='STOPPED', finished_at=? WHERE id=? AND status='RUNNING'")
        .bind(crate::db::now())
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;

    // 原生引擎：直接掐进程内的 reader/uploader（否则线程可能卡在通道上，
    // 运行会一直挂着、源库 gate 一直被占，其它任务全被跳过）
    let native_ids: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM run_table WHERE run_id = ? AND status = 'RUNNING'")
            .bind(id)
            .fetch_all(&st.db)
            .await
            .api_err()?;
    let mut stopped = 0;
    for rt_id in &native_ids {
        st.native.cancel(*rt_id).await;
        stopped += 1;
    }
    if !native_ids.is_empty() {
        sqlx::query(
            "UPDATE run_table SET status='STOPPED', finished_at=?, message=COALESCE(NULLIF(message,''),'人工停止') WHERE run_id=? AND status='RUNNING'",
        )
        .bind(crate::db::now())
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    }

    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT st_job_id FROM run_table WHERE run_id = ? AND status = 'RUNNING' AND st_job_id IS NOT NULL",
    )
    .bind(id)
    .fetch_all(&st.db)
    .await
    .api_err()?;
    for sid in ids {
        if st.st.stop(&sid).await.is_ok() {
            stopped += 1;
        }
    }
    Ok(Json(
        serde_json::json!({ "ok": true, "stopped_jobs": stopped }),
    ))
}

#[derive(Deserialize)]
pub struct AllQuery {
    /// 起止日期，`YYYY-MM-DD`，缺省＝最近 7 天
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub to: Option<String>,
    /// all / table / view / chain
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
    /// 只取这个日期之后的（`YYYY-MM-DD`，含当天）。单独给「视图同步」卡片用：
    /// 翻历史时表格里只保留过滤后的行，卡片上仍是当天全部刷新。
    #[serde(default)]
    pub since: Option<String>,
    /// 同一张 MV 只留最近一次（卡片按名字一行一张，不需要刷屏）
    #[serde(default)]
    pub latest: Option<bool>,
}

fn date_ok(s: &str) -> bool {
    s.len() == 10
        && s.as_bytes()[4] == b'-'
        && s.as_bytes()[7] == b'-'
        && s.chars().all(|c| c.is_ascii_digit() || c == '-')
}

/// 统一的同步历史：把「表同步」（我们自己 run 表）和「视图同步」（Doris 的 MV 刷新任务）
/// 拼成一个列表，按开始时间倒序。
///
/// 为什么要合：用户在同一个页面上既会看表同步失败，也会看 MV 刷新失败；
/// 分成两个页面、两种时间格式，排障时对不上时间线。
/// 同步历史里的「某一条」详情。表同步 / 视图同步 / 变更队列共用一个弹层。
///
/// 为什么放在后端：视图同步的耗时与报错只有 Doris 知道，
/// 前端不该为了点开一行就去解析 `tasks()` 的输出格式。
pub async fn one_item(
    State(st): State<AppState>,
    Path((kind, id)): Path<(String, i64)>,
) -> ApiResult<Json<serde_json::Value>> {
    match kind.as_str() {
        "table" => {
            let r = sqlx::query(
                "SELECT r.*, COALESCE(j.name,'') AS job_name FROM run r \
                 LEFT JOIN job j ON j.id = r.job_id WHERE r.id = ?",
            )
            .bind(id)
            .fetch_optional(&st.db)
            .await
            .api_err()?
            .ok_or_else(|| ApiError::not_found(format!("运行 {id} 不存在")))?;
            let mut evs: Vec<serde_json::Value> = sqlx::query(
                "SELECT ts, level, table_name, message FROM run_event WHERE run_id = ? ORDER BY id \
                 LIMIT 500",
            )
            .bind(id)
            .fetch_all(&st.db)
            .await
            .unwrap_or_default()
            .iter()
            .map(|e| {
                serde_json::json!({
                    "at": e.get::<String, _>("ts"),
                    "level": e.get::<String, _>("level"),
                    "table": e.get::<Option<String>, _>("table_name"),
                    "message": e.get::<String, _>("message"),
                })
            })
            .collect();
            let tabs: Vec<serde_json::Value> = sqlx::query(
                "SELECT target_table, status, rows_written, message FROM run_table \
                 WHERE run_id = ? ORDER BY id",
            )
            .bind(id)
            .fetch_all(&st.db)
            .await
            .unwrap_or_default()
            .iter()
            .map(|t| {
                serde_json::json!({
                    "table": t.get::<String, _>("target_table"),
                    "status": t.get::<String, _>("status"),
                    "rows": t.get::<Option<i64>, _>("rows_written").unwrap_or(0),
                    "message": t.get::<Option<String>, _>("message"),
                })
            })
            .collect();
            evs.truncate(500);
            Ok(Json(serde_json::json!({
                "kind": "table",
                "id": id,
                "name": r.get::<String, _>("job_name"),
                "status": r.get::<String, _>("status"),
                "started_at": r.get::<String, _>("started_at"),
                "finished_at": r.get::<Option<String>, _>("finished_at"),
                "message": r.get::<Option<String>, _>("message"),
                "trigger": r.get::<String, _>("trigger"),
                "tables": tabs,
                "events": evs,
            })))
        }
        "chain" => {
            let r = sqlx::query(
                "SELECT c.*, COALESCE(k.name,'') AS chain_name, COALESCE(j.name,'') AS job_name \
                 FROM chain_run c LEFT JOIN chain k ON k.id = c.chain_id \
                 LEFT JOIN job j ON j.id = c.run_id WHERE c.id = ?",
            )
            .bind(id)
            .fetch_optional(&st.db)
            .await
            .api_err()?
            .ok_or_else(|| ApiError::not_found(format!("队列运行 {id} 不存在")))?;
            Ok(Json(serde_json::json!({
                "kind": "chain",
                "id": id,
                "name": r.get::<String, _>("chain_name"),
                "status": r.get::<String, _>("status"),
                "started_at": r.get::<String, _>("ts"),
                "message": r.get::<Option<String>, _>("message"),
                "run_id": r.get::<Option<i64>, _>("run_id"),
                "job_name": r.get::<String, _>("job_name"),
                "window": format!(
                    "{} → {}",
                    r.get::<Option<String>, _>("since_ts").unwrap_or_default(),
                    r.get::<Option<String>, _>("until_ts").unwrap_or_default()
                ),
                "docs": r.get::<Option<i64>, _>("doc_cnt").unwrap_or(0),
                "sample": r.get::<Option<String>, _>("doc_sample"),
            })))
        }
        "view" => {
            let cid: Option<i64> =
                sqlx::query_scalar("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
                    .fetch_optional(&st.db)
                    .await
                    .api_err()?;
            let Some(cid) = cid else {
                return Err(ApiError::not_found("没有配置 Doris 连接"));
            };
            let cfg = crate::api::connections::load_cfg(&st.db, cid).await?;
            let sql = format!(
                "SELECT MvName, Status, DurationMs, CreateTime, FinishTime, ErrorMsg, TaskId \
                 FROM tasks('type'='mv') WHERE TaskId = {id} LIMIT 1"
            );
            let rows = crate::meta::mysql::query_rows_timeout(
                &cfg,
                &sql,
                std::time::Duration::from_secs(8),
            )
            .await
            .map_err(|e| ApiError::bad_request(format!("{e:#}")))?;
            let r = rows
                .first()
                .ok_or_else(|| ApiError::not_found(format!("视图任务 {id} 不存在")))?;
            let g = |i: usize| r.get(i).cloned().unwrap_or_default();
            Ok(Json(serde_json::json!({
                "kind": "view",
                "id": id,
                "name": g(0),
                "status": g(1),
                "started_at": g(3),
                "finished_at": g(4),
                "message": g(5),
                "ms": g(2).parse::<i64>().unwrap_or(0),
            })))
        }
        other => Err(ApiError::bad_request(format!("未知的同步类型：{other}"))),
    }
}

async fn all(
    State(st): State<AppState>,
    Query(q): Query<AllQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    use crate::api::connections::load_cfg;
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let week_ago = (chrono::Local::now() - chrono::Duration::days(6))
        .format("%Y-%m-%d")
        .to_string();
    let from = q.from.filter(|s| date_ok(s)).unwrap_or(week_ago);
    let to = q.to.filter(|s| date_ok(s)).unwrap_or(today);
    let kind = q.kind.unwrap_or_else(|| "all".into());
    let limit = q.limit.unwrap_or(200).clamp(1, 1000);
    let since = q.since.filter(|s| date_ok(s));
    let latest = q.latest.unwrap_or(false);

    let mut items: Vec<serde_json::Value> = Vec::new();

    if kind == "all" || kind == "table" {
        let rows = sqlx::query(
            "SELECT r.id, r.job_id, COALESCE(j.name, '') AS job_name, r.status, r.total_tables, \
                    r.ok_tables, r.failed_tables, r.started_at, r.finished_at, r.message \
             FROM run r LEFT JOIN job j ON j.id = r.job_id \
             WHERE substr(r.started_at, 1, 10) >= ? AND substr(r.started_at, 1, 10) <= ? \
             ORDER BY r.id DESC LIMIT ?",
        )
        .bind(&from)
        .bind(&to)
        .bind(limit)
        .fetch_all(&st.db)
        .await
        .api_err()?;
        for r in &rows {
            items.push(serde_json::json!({
                "kind": "table",
                "id": r.get::<i64, _>("id"),
                "job_id": r.get::<i64, _>("job_id"),
                "name": r.get::<String, _>("job_name"),
                "status": r.get::<String, _>("status"),
                "total": r.get::<i64, _>("total_tables"),
                "ok": r.get::<i64, _>("ok_tables"),
                "failed": r.get::<i64, _>("failed_tables"),
                "started_at": r.get::<String, _>("started_at"),
                "finished_at": r.get::<Option<String>, _>("finished_at"),
                "message": r.get::<Option<String>, _>("message"),
            }));
        }
    }

    if kind == "all" || kind == "view" {
        // 视图同步：Doris 的 MV 刷新任务。Doris 侧不可达时不影响表同步的返回。
        if let Ok(Some(cid)) =
            sqlx::query("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
                .fetch_optional(&st.db)
                .await
                .map(|r| r.map(|x| x.get::<i64, _>("id")))
        {
            if let Ok(cfg) = load_cfg(&st.db, cid).await {
                // since：只要这一段之后的任务。latest：同名 MV 取最近一次（卡片按名字一行一张）。
                let lo = since.as_deref().unwrap_or(&from);
                let inner = format!(
                    "SELECT MvName, Status, DurationMs, CreateTime, FinishTime, ErrorMsg, TaskId \
                     FROM tasks('type'='mv') WHERE CreateTime >= '{lo} 00:00:00' \
                     AND CreateTime <= '{to} 23:59:59'"
                );
                let sql = if latest {
                    format!(
                        "SELECT * FROM ({inner}) t \
                         QUALIFY ROW_NUMBER() OVER (PARTITION BY MvName ORDER BY CreateTime DESC) = 1 \
                         ORDER BY CreateTime DESC"
                    )
                } else {
                    format!("SELECT * FROM ({inner}) t ORDER BY CreateTime DESC LIMIT {limit}")
                };
                // 8 秒上限：这张卡片的职责是「看最近发生了什么」，
                // 拿不到就明确返回空，不要抱着页面一起等。
                let got = crate::meta::mysql::query_rows_timeout(
                    &cfg,
                    &sql,
                    std::time::Duration::from_secs(8),
                )
                .await;
                // 视图同步拿不到要留痕：静默返回空列表时，页面上只会显示
                // 「这个时间段里没有记录」，没人知道其实是查询超时或报错。
                if let Err(e) = &got {
                    tracing::warn!("同步历史：读取视图同步失败 {e:#}");
                }
                if let Ok(rows) = got {
                    for r in &rows {
                        let status = r.get(1).cloned().unwrap_or_default();
                        if status.is_empty() {
                            continue;
                        }
                        let dur: i64 = r.get(2).and_then(|v| v.parse().ok()).unwrap_or(0);
                        let mv_name = r.first().cloned().unwrap_or_default();
                        items.push(serde_json::json!({
                            "kind": "view",
                            "id": r.get(6).and_then(|v| v.parse::<i64>().ok()).unwrap_or(0),
                            "job_id": 0,
                            "name": mv_name,
                            // 前端「名称」列读的是 job_name，视图同步没有任务，就把物化视图名放这里
                            "job_name": mv_name,
                            "status": status,
                            "total": 0,
                            "ok": 0,
                            "failed": 0,
                            "started_at": r.get(3).cloned().unwrap_or_default(),
                            "finished_at": r.get(4).cloned().unwrap_or_default(),
                            "message": r.get(5).cloned().unwrap_or_default(),
                            "ms": dur,
                        }));
                    }
                }
            }
        }
    }

    // 变更队列（chain）：它也是「同步」，一小轮一小轮地搬单据。
    // 单独一类，是因为它既不是一张表的同步、也不是一个视图的刷新——
    // 它的一次运行会产生一个目标任务 run（上面 kind=table 里已经出现过），
    // 但排障时真正要看的是「这一轮抓到几单、水位推到哪」。
    if kind == "chain" {
        let rows = sqlx::query(
            "SELECT c.id, COALESCE(k.name, '') AS chain_name, c.run_id, c.status, c.doc_cnt, \
                    c.since_ts, c.until_ts, c.ts, c.message, COALESCE(j.name, '') AS job_name \
             FROM chain_run c LEFT JOIN chain k ON k.id = c.chain_id \
             LEFT JOIN job j ON j.id = c.run_id \
             WHERE substr(c.ts, 1, 10) >= ? AND substr(c.ts, 1, 10) <= ? \
               AND COALESCE(c.marked, 1) = 1 \
             ORDER BY c.id DESC LIMIT ?",
        )
        .bind(&from)
        .bind(&to)
        .bind(limit)
        .fetch_all(&st.db)
        .await
        .api_err()?;
        for r in &rows {
            let since: Option<String> = r.get::<Option<String>, _>("since_ts");
            let until: Option<String> = r.get::<Option<String>, _>("until_ts");
            let docs: i64 = r.get::<Option<i64>, _>("doc_cnt").unwrap_or(0);
            items.push(serde_json::json!({
                "kind": "chain",
                "id": r.get::<i64, _>("id"),
                "job_id": r.get::<Option<i64>, _>("run_id").unwrap_or(0),
                "name": r.get::<String, _>("chain_name"),
                "status": r.get::<String, _>("status"),
                "total": docs,
                "ok": docs,
                "failed": 0,
                "started_at": r.get::<String, _>("ts"),
                "finished_at": serde_json::Value::Null,
                "message": r.get::<Option<String>, _>("message"),
                "job_name": r.get::<String, _>("job_name"),
                "window": match (since, until) {
                    (Some(a), Some(b)) => format!("{a} → {b}"),
                    _ => String::new(),
                },
            }));
        }
    }

    // 两种时间格式：run 是 `YYYY-MM-DDTHH:MM:SS.mmm+08:00`，Doris 是 `YYYY-MM-DD HH:MM:SS`
    // 三类时间格式：run 是 `YYYY-MM-DDTHH:MM:SS.mmm+08:00`，
    // Doris 的 CreateTime 是 `YYYY-MM-DD HH:MM:SS`，
    // chain_run.ts 也是 `YYYY-MM-DDTHH:MM:SS.mmm+08:00`。
    items.sort_by(|a, b| {
        let ka = a["started_at"].as_str().unwrap_or("").replace('T', " ");
        let kb = b["started_at"].as_str().unwrap_or("").replace('T', " ");
        kb.cmp(&ka)
    });
    items.truncate(limit as usize);
    // 给前端一个「实际生效的时间段」：缺省值是在这里算的，界面要把它们显示出来，
    // 否则用户看到的日期框是前端自己猜的，和真正查的区间对不上。
    Ok(Json(serde_json::json!({
        "from": from, "to": to, "kind": kind, "items": items,
    })))
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/runs", get(list))
        .route("/api/runs/all", get(all))
        .route("/api/runs/all/{kind}/{id}", get(one_item))
        .route("/api/runs/{id}", get(detail))
        .route("/api/runs/{id}/stop", post(stop))
        .route("/api/runs/{id}/retry", post(retry_failed))
        .route("/api/runs/tables/{rt_id}/retry", post(retry_table))
}
