use crate::api::pagination::{
    self, CursorToken, ListResult, PageError, PaginationMode, QueryPairs, RunStatusFilter, Scalar,
};
use crate::api::run_view::{list_runs, run_out_from_row, RunOut};
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::sql_literal::mysql_literal;
use crate::state::AppState;
use axum::extract::{Path, Query, RawQuery, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use sqlx::{QueryBuilder, Row, Sqlite};
use std::cmp::Ordering;
use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default = "default_limit")]
    pub limit: i64,
}

fn default_limit() -> i64 {
    50
}

/// legacy `/api/runs`：无 `pagination` 时保持裸数组与 `id DESC`。
/// 原 `limit` 只有上限没有下限：`limit=-1` 在 SQLite 等于不限制 → 全量返回。
/// 这里统一 `clamp(1, 500)`：正数行为不变，0/负数收敛到 1，不再全量。
fn parse_legacy_runs_limit(q: &QueryPairs) -> ListResult<i64> {
    if q.count("limit") > 1 {
        return Err(PageError::bad_request(
            "duplicate_parameter",
            Some("limit"),
            "查询参数重复：limit",
        )
        .into());
    }
    let Some(raw) = q.get("limit") else {
        return Ok(50);
    };
    let n: i64 = raw
        .parse()
        .map_err(|_| PageError::bad_request("invalid_limit", Some("limit"), "limit 必须是整数"))?;
    Ok(n.clamp(1, 500))
}

/// 保持旧签名给内部调用方（`api::mcp` 直接调用它，而非走 HTTP 路由）；
/// 旧语义保持 `id DESC`、默认 50、正数 ≤500；负值/0 收敛到 1。
pub(crate) async fn list(
    State(st): State<AppState>,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<Vec<RunOut>>> {
    Ok(Json(
        list_runs(&st.db, q.limit.clamp(1, 500)).await.api_err()?,
    ))
}

pub(crate) async fn list_http(
    State(st): State<AppState>,
    RawQuery(raw): RawQuery,
) -> ListResult<Response> {
    let q = QueryPairs::parse(raw.as_deref());
    match pagination::pagination_mode(&q)? {
        PaginationMode::Legacy => {
            let limit = parse_legacy_runs_limit(&q)?;
            Ok(Json(list_runs(&st.db, limit).await.api_err()?).into_response())
        }
        PaginationMode::Cursor => Ok(Json(list_runs_cursor(&st, &q).await?).into_response()),
    }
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
            // BE-10：PENDING 时 started_at 暂等于入队时刻，queued_at 始终是入队时间；
            // promote 为 RUNNING 后 started_at 才是真实开始时间。
            "queued_at": r.get::<Option<String>, _>("queued_at"),
            "priority": r.get::<Option<i64>, _>("priority"),
            "tables": r.get::<Option<String>, _>("tables"),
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
    let saved_params: Option<String> = sqlx::query_scalar("SELECT params FROM run WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .api_err()?
        .flatten();
    let params = saved_params
        .as_deref()
        .map(crate::engine::params::from_json_str);
    let ids = crate::engine::runner::failed_table_ids(&st.db, id)
        .await
        .api_err()?;
    if ids.is_empty() {
        return Err(crate::error::ApiError::bad_request(
            "这次运行没有失败或停止的表",
        ));
    }
    match crate::engine::remote::start_sync(&st, job_id, "retry", Some(ids), params).await {
        Ok(run_id) => Ok(Json(serde_json::json!({ "ok": true, "run_id": run_id }))),
        Err(e) => Err(crate::engine::queue::start_error_to_api(e)),
    }
}

/// 单表重跑
async fn retry_table(
    State(st): State<AppState>,
    Path(rt_id): Path<i64>,
) -> Result<Json<serde_json::Value>, crate::error::ApiError> {
    let row = sqlx::query(
        "SELECT rt.job_table_id, r.job_id, r.params FROM run_table rt JOIN run r ON r.id = rt.run_id WHERE rt.id = ?",
    )
    .bind(rt_id)
    .fetch_optional(&st.db)
    .await
    .api_err()?
    .ok_or_else(|| crate::error::ApiError::not_found("表记录不存在"))?;
    let jt: i64 = row.get("job_table_id");
    let job_id: i64 = row.get("job_id");
    let saved_params: Option<String> = row.get("params");
    let params = saved_params
        .as_deref()
        .map(crate::engine::params::from_json_str);
    match crate::engine::remote::start_sync(&st, job_id, "retry", Some(vec![jt]), params).await {
        Ok(run_id) => Ok(Json(serde_json::json!({ "ok": true, "run_id": run_id }))),
        Err(e) => Err(crate::engine::queue::start_error_to_api(e)),
    }
}

async fn stop(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, crate::error::ApiError> {
    // 还在队列里（PENDING）的运行：直接标 STOPPED，派发器就不会再启动它。
    // 先处理 PENDING 再处理 RUNNING，避免和派发器的 PENDING→RUNNING 抢占交错。
    let pending_job: Option<i64> =
        sqlx::query_scalar("SELECT job_id FROM run WHERE id = ? AND status = 'PENDING'")
            .bind(id)
            .fetch_optional(&st.db)
            .await
            .api_err()?;
    if let Some(job_id) = pending_job {
        let n = sqlx::query(
            "UPDATE run SET status='STOPPED', finished_at=? WHERE id=? AND status='PENDING'",
        )
        .bind(crate::db::now())
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?
        .rows_affected();
        if n == 1 {
            st.running.lock().await.remove(&job_id);
            return Ok(Json(serde_json::json!({ "ok": true, "stopped_jobs": 0 })));
        }
    }
    // BE-07：先一次性收集所有非终态 run_table 的 (id, st_job_id)（native_key = run_table.id），
    // 再下发停止信号，最后统一 UPDATE。旧实现先把 run_table 改成 STOPPED、再按
    // status='RUNNING' 查 st_job_id，导致 SeaTunnel 远端作业永远停不掉。
    let rows = sqlx::query(
        "SELECT id, st_job_id FROM run_table WHERE run_id = ? \
         AND status NOT IN ('SUCCEEDED','FAILED','STOPPED') ORDER BY id",
    )
    .bind(id)
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let pending_jobs: Vec<(i64, Option<String>)> = rows
        .iter()
        .map(|r| {
            (
                r.get::<i64, _>("id"),
                r.get::<Option<String>, _>("st_job_id"),
            )
        })
        .collect();

    // 标记 run STOPPED，让执行循环尽快看到；实际资源释放由 runner 等底层线程退出后执行。
    sqlx::query("UPDATE run SET status='STOPPED', finished_at=? WHERE id=? AND status='RUNNING'")
        .bind(crate::db::now())
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;

    // 先发停止信号：原生引擎 cancel 进程内 reader/uploader；SeaTunnel 调远端 stop。
    let mut stopped = 0i64;
    for (rt_id, sid) in &pending_jobs {
        match sid.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(sid) => match st.st.stop(sid).await {
                Ok(()) => stopped += 1,
                Err(e) => {
                    tracing::warn!("run #{id}: 停止 SeaTunnel 作业 {sid} 失败: {e:#}");
                }
            },
            None => {
                st.native.cancel(*rt_id).await;
                stopped += 1;
            }
        }
    }
    // 再统一更新所有非终态表记录（含 PENDING / RUNNING）。
    if !pending_jobs.is_empty() {
        sqlx::query(
            "UPDATE run_table SET status='STOPPED', finished_at=?, \
             message=COALESCE(NULLIF(message,''),'人工停止') \
             WHERE run_id=? AND status NOT IN ('SUCCEEDED','FAILED','STOPPED')",
        )
        .bind(crate::db::now())
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    }
    Ok(Json(
        serde_json::json!({ "ok": true, "stopped_jobs": stopped }),
    ))
}

/* ------------------------- PAGE-03：/api/runs cursor 模式 ------------------------- */

const RUNS_CURSOR_PARAMS: [&str; 7] = [
    "pagination",
    "limit",
    "cursor",
    "keyword",
    "status",
    "sort",
    "order",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RunsSort {
    StartedAt,
    Id,
}

impl RunsSort {
    fn parse(raw: Option<&str>) -> ListResult<Self> {
        match raw {
            None | Some("") | Some("started_at") => Ok(Self::StartedAt),
            Some("id") => Ok(Self::Id),
            Some(other) => Err(PageError::bad_request(
                "invalid_sort",
                Some("sort"),
                format!("sort 必须是 started_at|id（收到 {other:?}）"),
            )
            .into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::StartedAt => "started_at",
            Self::Id => "id",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RunsOrder {
    Asc,
    Desc,
}

impl RunsOrder {
    fn parse(raw: Option<&str>) -> ListResult<Self> {
        match raw {
            None | Some("") | Some("desc") => Ok(Self::Desc),
            Some("asc") => Ok(Self::Asc),
            Some(other) => Err(PageError::bad_request(
                "invalid_order",
                Some("order"),
                format!("order 必须是 asc 或 desc（收到 {other:?}）"),
            )
            .into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Asc => "asc",
            Self::Desc => "desc",
        }
    }

    fn sql(self) -> &'static str {
        match self {
            Self::Asc => "ASC",
            Self::Desc => "DESC",
        }
    }

    fn after_op(self) -> &'static str {
        match self {
            Self::Asc => ">",
            Self::Desc => "<",
        }
    }
}

#[derive(Debug, Clone)]
enum RunSortValue {
    StartedAt(String),
    Id,
}

#[derive(Debug, Clone)]
struct RunCursor {
    value: RunSortValue,
    id: i64,
}

#[derive(Debug, Clone)]
struct RunsCursorQuery {
    keyword: String,
    status: RunStatusFilter,
    sort: RunsSort,
    order: RunsOrder,
    limit: usize,
    fp: String,
    cursor: Option<RunCursor>,
}

fn parse_run_cursor(token: &CursorToken, sort: RunsSort) -> ListResult<RunCursor> {
    let bad = || -> ListResult<RunCursor> {
        Err(PageError::bad_request(
            "invalid_cursor",
            Some("cursor"),
            "cursor key 与 runs 当前排序不匹配或格式非法",
        )
        .into())
    };
    if token.key.len() != 2 {
        return bad();
    }
    let id = match &token.key[1] {
        Scalar::Int(n) => *n,
        _ => return bad(),
    };
    let value = match sort {
        RunsSort::StartedAt => match &token.key[0] {
            Scalar::Str(s) => RunSortValue::StartedAt(s.clone()),
            _ => return bad(),
        },
        RunsSort::Id => match &token.key[0] {
            Scalar::Int(n) if *n == id => RunSortValue::Id,
            _ => return bad(),
        },
    };
    Ok(RunCursor { value, id })
}

fn parse_runs_cursor_query(q: &QueryPairs) -> ListResult<RunsCursorQuery> {
    q.validate_strict(&RUNS_CURSOR_PARAMS)?;
    let limit = pagination::parse_limit(q)?;
    let keyword = pagination::parse_keyword(q)?;
    let status = RunStatusFilter::parse(q.get("status"))?;
    let sort = RunsSort::parse(q.get("sort"))?;
    let order = RunsOrder::parse(q.get("order"))?;
    let fp = pagination::runs_fingerprint(&keyword, status.as_str(), sort.as_str(), order.as_str());
    let cursor = match q.get("cursor") {
        None => None,
        Some(raw) if raw.trim().is_empty() => None,
        Some(raw) => {
            let token = pagination::check_cursor(raw, "runs", sort.as_str(), order.as_str(), &fp)?;
            Some(parse_run_cursor(&token, sort)?)
        }
    };
    Ok(RunsCursorQuery {
        keyword,
        status,
        sort,
        order,
        limit,
        fp,
        cursor,
    })
}

fn push_runs_where(qb: &mut QueryBuilder<'_, Sqlite>, p: &RunsCursorQuery) {
    qb.push(" WHERE 1=1");
    if let Some(sql) = p.status.sql_in() {
        qb.push(" AND r.status IN ").push(sql);
    }
    if !p.keyword.is_empty() {
        let kw = p.keyword.to_ascii_lowercase();
        qb.push(" AND (instr(lower(COALESCE(j.name,'')), ")
            .push_bind(kw.clone())
            .push(") > 0");
        qb.push(" OR instr(lower(COALESCE(r.message,'')), ")
            .push_bind(kw.clone())
            .push(") > 0");
        qb.push(" OR instr(CAST(r.id AS TEXT), ")
            .push_bind(kw)
            .push(") > 0)");
    }
}

fn push_runs_keyset(qb: &mut QueryBuilder<'_, Sqlite>, p: &RunsCursorQuery, c: &RunCursor) {
    let op = p.order.after_op();
    match (&p.sort, &c.value) {
        (RunsSort::Id, _) => {
            qb.push(" AND r.id ").push(op).push(" ").push_bind(c.id);
        }
        (RunsSort::StartedAt, RunSortValue::StartedAt(ts)) => {
            qb.push(" AND (r.started_at ")
                .push(op)
                .push(" ")
                .push_bind(ts.clone());
            qb.push(" OR (r.started_at = ")
                .push_bind(ts.clone())
                .push(" AND r.id ")
                .push(op)
                .push(" ")
                .push_bind(c.id)
                .push("))");
        }
        // parse_run_cursor 保证 sort=started_at 时 value 一定是 StartedAt。
        (RunsSort::StartedAt, RunSortValue::Id) => {}
    }
}

fn encode_runs_cursor(p: &RunsCursorQuery, run: &RunOut) -> String {
    let sort_value = match p.sort {
        RunsSort::StartedAt => Scalar::Str(run.started_at.clone()),
        RunsSort::Id => Scalar::Int(run.id),
    };
    let token = CursorToken {
        v: pagination::CURSOR_VERSION,
        endpoint: "runs".into(),
        sort: p.sort.as_str().into(),
        order: p.order.as_str().into(),
        fp: p.fp.clone(),
        key: vec![sort_value, Scalar::Int(run.id)],
    };
    pagination::encode_cursor(&token)
}

async fn list_runs_cursor(st: &AppState, q: &QueryPairs) -> ListResult<serde_json::Value> {
    let p = parse_runs_cursor_query(q)?;

    let mut count_qb = QueryBuilder::<Sqlite>::new(
        "SELECT COUNT(*) FROM run r LEFT JOIN job j ON j.id = r.job_id",
    );
    push_runs_where(&mut count_qb, &p);
    let total: i64 = count_qb
        .build_query_scalar::<i64>()
        .fetch_one(&st.db)
        .await
        .api_err()?;

    let mut qb = QueryBuilder::<Sqlite>::new(
        "SELECT r.*, COALESCE(j.name,'') AS job_name FROM run r LEFT JOIN job j ON j.id = r.job_id",
    );
    push_runs_where(&mut qb, &p);
    if let Some(cursor) = &p.cursor {
        push_runs_keyset(&mut qb, &p, cursor);
    }
    match p.sort {
        RunsSort::StartedAt => {
            qb.push(" ORDER BY r.started_at ")
                .push(p.order.sql())
                .push(", r.id ")
                .push(p.order.sql());
        }
        RunsSort::Id => {
            qb.push(" ORDER BY r.id ").push(p.order.sql());
        }
    }
    qb.push(" LIMIT ").push_bind((p.limit + 1) as i64);
    let mut rows = qb.build().fetch_all(&st.db).await.api_err()?;
    let has_more = rows.len() > p.limit;
    rows.truncate(p.limit);
    let items: Vec<RunOut> = rows.iter().map(run_out_from_row).collect();
    let next_cursor = if has_more {
        items.last().map(|run| encode_runs_cursor(&p, run))
    } else {
        None
    };
    Ok(serde_json::json!({
        "items": items,
        "next_cursor": next_cursor,
        "has_more": has_more,
        "total": total,
    }))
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
            let sql = view_detail_sql(id, cfg.database.as_deref());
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

/* ------------------------- PAGE-02：/api/runs/all cursor 模式 ------------------------- */

const RUNS_ALL_CURSOR_PARAMS: [&str; 12] = [
    "pagination",
    "limit",
    "cursor",
    "from",
    "to",
    "kind",
    "status",
    "keyword",
    "sort",
    "order",
    "since",
    "latest",
];

/// runs-all cursor `key` 的标量个数：`[startedAtKey, kindRank, id, name, rawTaskId]`。
/// extra `rawTaskId` 用于 view：`TaskId` 非数字/重复时仍能稳定区分（客户端不解释 key）。
const ALL_KEY_LEN: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AllKind {
    All,
    Table,
    View,
    Chain,
}

impl AllKind {
    fn parse(raw: Option<&str>) -> ListResult<Self> {
        match raw {
            None | Some("") | Some("all") => Ok(Self::All),
            Some("table") => Ok(Self::Table),
            Some("view") => Ok(Self::View),
            Some("chain") => Ok(Self::Chain),
            Some(other) => Err(PageError::bad_request(
                "invalid_kind",
                Some("kind"),
                format!("kind 必须是 all|table|view|chain（收到 {other:?}）"),
            )
            .into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Table => "table",
            Self::View => "view",
            Self::Chain => "chain",
        }
    }

    fn includes_table(self) -> bool {
        matches!(self, Self::All | Self::Table)
    }

    fn includes_view(self) -> bool {
        matches!(self, Self::All | Self::View)
    }

    fn includes_chain(self) -> bool {
        matches!(self, Self::All | Self::Chain)
    }
}

/// 全局时间线的唯一排序键：
/// `started_at_key DESC, kind_rank ASC (table=0,view=1,chain=2), id DESC, name ASC,
/// raw_task_id ASC`。最后一项只用于 view：`TaskId` 非数字/重复时不能只靠 id=0。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct AllSortKey {
    pub(crate) started_at_key: String,
    pub(crate) rank: u8,
    pub(crate) id: i64,
    pub(crate) name: String,
    pub(crate) raw_task_id: String,
}

pub(crate) fn cmp_all_keys(a: &AllSortKey, b: &AllSortKey) -> Ordering {
    b.started_at_key
        .cmp(&a.started_at_key)
        .then_with(|| a.rank.cmp(&b.rank))
        .then_with(|| b.id.cmp(&a.id))
        .then_with(|| a.name.cmp(&b.name))
        .then_with(|| a.raw_task_id.cmp(&b.raw_task_id))
}

/// table/chain 的 `started_at`/`ts` → 本地墙钟秒键：
/// 与 SQLite `replace(substr(ts,1,19),'T',' ')` 一致（不做 UTC 换算）。
fn started_at_key(ts: &str) -> String {
    ts.chars().take(19).collect::<String>().replace('T', " ")
}

struct AllItem {
    key: AllSortKey,
    value: serde_json::Value,
}

struct RunsAllCursorQuery {
    from: String,
    to: String,
    to_exclusive: String,
    kind: AllKind,
    status: RunStatusFilter,
    keyword: String,
    limit: usize,
    fp: String,
    cursor: Option<AllSortKey>,
}

fn parse_all_cursor(token: &CursorToken) -> ListResult<AllSortKey> {
    let bad = || -> ListResult<AllSortKey> {
        Err(PageError::bad_request(
            "invalid_cursor",
            Some("cursor"),
            "cursor key 与 runs-all 固定排序不匹配或格式非法",
        )
        .into())
    };
    if token.key.len() != ALL_KEY_LEN {
        return bad();
    }
    let started_at_key = match &token.key[0] {
        Scalar::Str(s) => s.clone(),
        _ => return bad(),
    };
    let rank = match &token.key[1] {
        Scalar::Int(n) if (0..=2).contains(n) => *n as u8,
        _ => return bad(),
    };
    let id = match &token.key[2] {
        Scalar::Int(n) => *n,
        _ => return bad(),
    };
    let name = match &token.key[3] {
        Scalar::Str(s) => s.clone(),
        _ => return bad(),
    };
    let raw_task_id = match &token.key[4] {
        Scalar::Str(s) => s.clone(),
        _ => return bad(),
    };
    Ok(AllSortKey {
        started_at_key,
        rank,
        id,
        name,
        raw_task_id,
    })
}

fn parse_required_day(
    q: &QueryPairs,
    key: &str,
    missing_code: &'static str,
    invalid_code: &'static str,
) -> ListResult<String> {
    match q.get(key) {
        None => Err(PageError::bad_request(
            missing_code,
            Some(key),
            format!("runs-all 新游标模式必须显式提供 {key}（YYYY-MM-DD）"),
        )
        .into()),
        Some("") => Err(PageError::bad_request(
            missing_code,
            Some(key),
            format!("runs-all 新游标模式必须显式提供 {key}（YYYY-MM-DD）"),
        )
        .into()),
        Some(raw) if !pagination::is_calendar_day(raw) => Err(PageError::bad_request(
            invalid_code,
            Some(key),
            format!("{key} 必须是真实存在的本地自然日 YYYY-MM-DD"),
        )
        .into()),
        Some(raw) => Ok(raw.to_string()),
    }
}

fn parse_runs_all_cursor_query(q: &QueryPairs) -> ListResult<RunsAllCursorQuery> {
    q.validate_strict(&RUNS_ALL_CURSOR_PARAMS)?;
    // since/latest 是 legacy view 卡片的参数，cursor 模式明确不支持（不做半语义混用）。
    for key in ["since", "latest"] {
        if q.has(key) {
            return Err(PageError::bad_request(
                "unsupported_filter",
                Some(key),
                format!("runs-all cursor 模式不支持 {key}；请使用 from/to 或旧模式"),
            )
            .into());
        }
    }
    let from = parse_required_day(q, "from", "missing_from", "invalid_from")?;
    let to = parse_required_day(q, "to", "missing_to", "invalid_to")?;
    if from > to {
        return Err(
            PageError::bad_request("invalid_date_range", Some("from"), "from 不能晚于 to").into(),
        );
    }
    let to_exclusive = pagination::next_day(&to).ok_or_else(|| {
        PageError::bad_request(
            "invalid_date_range",
            Some("to"),
            "to 超出可表示日期范围（无法计算下一天）",
        )
    })?;
    let kind = AllKind::parse(q.get("kind"))?;
    let status = RunStatusFilter::parse(q.get("status"))?;
    let keyword = pagination::parse_keyword(q)?;
    let limit = pagination::parse_limit(q)?;
    match q.get("sort") {
        None | Some("") | Some(pagination::RUNS_ALL_SORT) => {}
        Some(other) => {
            return Err(PageError::bad_request(
                "invalid_sort",
                Some("sort"),
                format!("runs-all cursor 模式固定 sort=started_at（收到 {other:?}）"),
            )
            .into());
        }
    }
    match q.get("order") {
        None | Some("") | Some(pagination::RUNS_ALL_ORDER) => {}
        Some(other) => {
            return Err(PageError::bad_request(
                "invalid_order",
                Some("order"),
                format!("runs-all cursor 模式固定 order=desc（收到 {other:?}）"),
            )
            .into());
        }
    }
    let fp = pagination::runs_all_fingerprint(
        &from,
        &to,
        kind.as_str(),
        status.as_str(),
        &keyword,
        pagination::RUNS_ALL_SORT,
        pagination::RUNS_ALL_ORDER,
    );
    let cursor = match q.get("cursor") {
        None => None,
        Some(raw) if raw.trim().is_empty() => None,
        Some(raw) => {
            let token = pagination::check_cursor(
                raw,
                "runs-all",
                pagination::RUNS_ALL_SORT,
                pagination::RUNS_ALL_ORDER,
                &fp,
            )?;
            Some(parse_all_cursor(&token)?)
        }
    };
    Ok(RunsAllCursorQuery {
        from,
        to,
        to_exclusive,
        kind,
        status,
        keyword,
        limit,
        fp,
        cursor,
    })
}

fn encode_all_cursor(p: &RunsAllCursorQuery, key: &AllSortKey) -> String {
    let token = CursorToken {
        v: pagination::CURSOR_VERSION,
        endpoint: "runs-all".into(),
        sort: pagination::RUNS_ALL_SORT.into(),
        order: pagination::RUNS_ALL_ORDER.into(),
        fp: p.fp.clone(),
        key: vec![
            Scalar::Str(key.started_at_key.clone()),
            Scalar::Int(i64::from(key.rank)),
            Scalar::Int(key.id),
            Scalar::Str(key.name.clone()),
            Scalar::Str(key.raw_task_id.clone()),
        ],
    };
    pagination::encode_cursor(&token)
}

/* --------------------------- 视图来源适配层（可 fake） --------------------------- */

#[derive(Debug, Clone)]
pub(crate) struct ViewRow {
    pub(crate) mv_name: String,
    pub(crate) status: String,
    pub(crate) duration_ms: i64,
    pub(crate) create_time: String,
    pub(crate) finish_time: String,
    pub(crate) error_msg: String,
    pub(crate) task_id: String,
}

impl ViewRow {
    /// Doris `tasks()` 输出列顺序：MvName, Status, DurationMs, CreateTime,
    /// FinishTime, ErrorMsg, TaskId（与 legacy `all` / `one_item` 的投影一致）。
    fn from_columns(cols: &[String]) -> Self {
        let g = |i: usize| cols.get(i).cloned().unwrap_or_default();
        Self {
            mv_name: g(0),
            status: g(1),
            duration_ms: g(2).parse::<i64>().unwrap_or(0),
            create_time: g(3),
            finish_time: g(4),
            error_msg: g(5),
            task_id: g(6),
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ViewSourceError {
    pub(crate) message: String,
}

impl ViewSourceError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

/// 传给视图来源的查询参数。`limit` 是「想要的唯一行数」= 页面 `limit + 1`。
#[derive(Debug, Clone)]
pub(crate) struct ViewQuery {
    pub(crate) from: String,
    pub(crate) to_exclusive: String,
    pub(crate) status: RunStatusFilter,
    pub(crate) keyword_lower: Option<String>,
    pub(crate) cursor: Option<AllSortKey>,
    pub(crate) limit: usize,
}

pub(crate) trait ViewSource: Send + Sync {
    fn fetch<'a>(
        &'a self,
        req: ViewQuery,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<ViewRow>, ViewSourceError>> + Send + 'a>>;
}

/// 生产实现：从 SQLite 取首个 Doris 连接配置，再查 `tasks('type'='mv')`。
pub(crate) struct DorisViewSource<'a> {
    pub(crate) db: &'a sqlx::SqlitePool,
}

impl<'a> ViewSource for DorisViewSource<'a> {
    fn fetch<'b>(
        &'b self,
        req: ViewQuery,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<ViewRow>, ViewSourceError>> + Send + 'b>> {
        let db = self.db;
        Box::pin(async move { fetch_doris_view_rows(db, req).await })
    }
}

/// 构造 cursor 模式的 view 查询。`from`/`to_exclusive` 已通过严格日历日校验；
/// keyword 用 `mysql_literal` 转义；id 是 i64；cursor 时间/name/rawTaskId 也走字面量
/// 转义（cursor 不透明但可被客户端修改，不能直接拼进 SQL）。
pub(crate) fn build_view_sql(
    req: &ViewQuery,
    fetch_limit: usize,
    database: Option<&str>,
) -> String {
    let from_ts = mysql_literal(&format!("{} 00:00:00", req.from));
    let to_ts = mysql_literal(&format!("{} 00:00:00", req.to_exclusive));
    let mut sql = format!(
        "SELECT MvName, Status, DurationMs, CreateTime, FinishTime, ErrorMsg, TaskId \
         FROM tasks('type'='mv') WHERE CreateTime >= {from_ts} AND CreateTime < {to_ts} \
         AND Status IS NOT NULL AND Status <> ''"
    );
    sql.push_str(&mv_database_filter(database));
    if let Some(in_list) = req.status.sql_in() {
        sql.push_str(" AND Status IN ");
        sql.push_str(in_list);
    }
    if let Some(kw) = &req.keyword_lower {
        let lit = mysql_literal(kw);
        sql.push_str(&format!(
            " AND (instr(lower(COALESCE(MvName,'')), {lit}) > 0 \
               OR instr(lower(COALESCE(ErrorMsg,'')), {lit}) > 0 \
               OR instr(lower(COALESCE(TaskId,'')), {lit}) > 0)"
        ));
    }
    if let Some(c) = &req.cursor {
        let t = mysql_literal(&c.started_at_key);
        if c.rank < 1 {
            // view rank 1 > cursor rank 0：同一时刻的 view 排在 cursor 之后。
            sql.push_str(&format!(" AND CreateTime <= {t}"));
        } else if c.rank > 1 {
            // view rank 1 < cursor rank 2：同一时刻的 view 已排在 cursor 之前。
            sql.push_str(&format!(" AND CreateTime < {t}"));
        } else {
            let id = c.id;
            let name = mysql_literal(&c.name);
            let raw = mysql_literal(&c.raw_task_id);
            sql.push_str(&format!(
                " AND (CreateTime < {t} OR (CreateTime = {t} AND (CAST(TaskId AS BIGINT) < {id} \
                 OR (CAST(TaskId AS BIGINT) = {id} AND (MvName > {name} \
                 OR (MvName = {name} AND COALESCE(TaskId,'') > {raw}))))))"
            ));
        }
    }
    sql.push_str(&format!(
        " ORDER BY CreateTime DESC, CAST(TaskId AS BIGINT) DESC, MvName ASC, COALESCE(TaskId,'') ASC \
         LIMIT {fetch_limit}"
    ));
    sql
}

/// DORIS：`tasks('type'='mv')` 是全集群任务历史，不随连接 database 自动收敛。
/// 连接配置了 database（非空）时限定 `MvDatabaseName`；为空/None 时保留旧全局行为。
pub(crate) fn mv_database_filter(database: Option<&str>) -> String {
    match database.map(str::trim) {
        Some(db) if !db.is_empty() => {
            format!(" AND MvDatabaseName = {}", mysql_literal(db))
        }
        _ => String::new(),
    }
}

/// legacy `all_legacy` 的 view 查询（保留旧字段/闭区间语义，仅加可选的 database 过滤）。
pub(crate) fn legacy_view_inner_sql(lo: &str, to: &str, database: Option<&str>) -> String {
    format!(
        "SELECT MvName, Status, DurationMs, CreateTime, FinishTime, ErrorMsg, TaskId \
         FROM tasks('type'='mv') WHERE CreateTime >= '{lo} 00:00:00' \
         AND CreateTime <= '{to} 23:59:59'{}",
        mv_database_filter(database)
    )
}

/// `/api/runs/all/view/{id}` 详情查询（同样按连接 database 限定；不改变响应结构）。
pub(crate) fn view_detail_sql(id: i64, database: Option<&str>) -> String {
    format!(
        "SELECT MvName, Status, DurationMs, CreateTime, FinishTime, ErrorMsg, TaskId \
         FROM tasks('type'='mv') WHERE TaskId = {id}{} LIMIT 1",
        mv_database_filter(database)
    )
}

fn view_sort_key(row: &ViewRow) -> AllSortKey {
    AllSortKey {
        started_at_key: row.create_time.clone(),
        rank: 1,
        // 旧输出规则：TaskId 解析失败/缺失 → id=0；稳定定位由 raw_task_id 补足。
        id: row.task_id.parse::<i64>().ok().unwrap_or(0),
        name: row.mv_name.clone(),
        raw_task_id: row.task_id.clone(),
    }
}

fn view_item(row: ViewRow) -> Option<AllItem> {
    if row.status.is_empty() {
        return None;
    }
    let key = view_sort_key(&row);
    let value = serde_json::json!({
        "kind": "view",
        "id": key.id,
        "job_id": 0,
        "name": row.mv_name,
        "job_name": row.mv_name,
        "status": row.status,
        "total": 0,
        "ok": 0,
        "failed": 0,
        "started_at": row.create_time,
        "finished_at": row.finish_time,
        "message": row.error_msg,
        "ms": row.duration_ms,
    });
    Some(AllItem { key, value })
}

async fn fetch_doris_view_rows(
    db: &sqlx::SqlitePool,
    req: ViewQuery,
) -> Result<Vec<ViewRow>, ViewSourceError> {
    let cid: Option<i64> =
        sqlx::query_scalar("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
            .fetch_optional(db)
            .await
            .map_err(|e| ViewSourceError::new(format!("读取 Doris 连接配置失败：{e}")))?;
    let Some(cid) = cid else {
        return Err(ViewSourceError::new("没有配置 Doris 连接"));
    };
    let cfg = crate::api::connections::load_cfg(db, cid)
        .await
        .map_err(|e| ViewSourceError::new(format!("加载 Doris 连接配置失败：{}", e.message)))?;

    let wanted = req.limit.max(1);
    let cap = wanted.saturating_mul(16).saturating_add(256).min(10_000);
    let mut fetch_limit = wanted;
    loop {
        let sql = build_view_sql(&req, fetch_limit, cfg.database.as_deref());
        let rows =
            crate::meta::mysql::query_rows_timeout(&cfg, &sql, std::time::Duration::from_secs(8))
                .await
                .map_err(|e| ViewSourceError::new(format!("Doris 视图历史查询失败：{e:#}")))?;
        let raw_len = rows.len();
        let mut out: Vec<ViewRow> = Vec::new();
        let mut seen: HashSet<AllSortKey> = HashSet::new();
        for cols in &rows {
            let row = ViewRow::from_columns(cols);
            if row.status.is_empty() {
                continue;
            }
            let key = view_sort_key(&row);
            if seen.insert(key) {
                out.push(row);
            }
        }
        if out.len() >= wanted || raw_len < fetch_limit {
            return Ok(out);
        }
        // 同一行在 Doris tasks() 里重复出现时，多取一些原始行以凑够 wanted 个唯一候选；
        // 仍不足以凑满时 fail-closed（503），而不是拿重复行导致 has_more 误判。
        if fetch_limit >= cap {
            return Err(ViewSourceError::new(format!(
                "视图历史重复记录过多：请求 {wanted} 个唯一候选，取到 {fetch_limit} 条原始行仍只有 {} 个",
                out.len()
            )));
        }
        fetch_limit = (fetch_limit.saturating_mul(2)).min(cap);
    }
}

/* ------------------------------ SQLite 来源查询 ------------------------------ */

fn push_all_table_keyset(qb: &mut QueryBuilder<'_, Sqlite>, c: &AllSortKey) {
    let t = c.started_at_key.clone();
    if c.rank == 0 {
        // 与 cursor 同为 table：skey < T 或 (skey = T 且 (id < id_c 或 (id = id_c 且 name > name_c)))
        qb.push(" AND (replace(substr(r.started_at,1,19),'T',' ') < ")
            .push_bind(t.clone())
            .push(" OR (replace(substr(r.started_at,1,19),'T',' ') = ")
            .push_bind(t)
            .push(" AND (r.id < ")
            .push_bind(c.id)
            .push(" OR (r.id = ")
            .push_bind(c.id)
            .push(" AND COALESCE(j.name,'') > ")
            .push_bind(c.name.clone())
            .push("))))");
    } else {
        // table rank 0 < cursor rank：同一时刻的 table 已排在 cursor 之前。
        qb.push(" AND replace(substr(r.started_at,1,19),'T',' ') < ")
            .push_bind(t);
    }
}

fn push_all_chain_keyset(qb: &mut QueryBuilder<'_, Sqlite>, c: &AllSortKey) {
    let t = c.started_at_key.clone();
    if c.rank == 2 {
        qb.push(" AND (replace(substr(c.ts,1,19),'T',' ') < ")
            .push_bind(t.clone())
            .push(" OR (replace(substr(c.ts,1,19),'T',' ') = ")
            .push_bind(t)
            .push(" AND (c.id < ")
            .push_bind(c.id)
            .push(" OR (c.id = ")
            .push_bind(c.id)
            .push(" AND COALESCE(k.name,'') > ")
            .push_bind(c.name.clone())
            .push("))))");
    } else {
        // chain rank 2 > cursor rank（table/view）：同一时刻的 chain 排在 cursor 之后。
        qb.push(" AND replace(substr(c.ts,1,19),'T',' ') <= ")
            .push_bind(t);
    }
}

fn push_all_table_filters(qb: &mut QueryBuilder<'_, Sqlite>, p: &RunsAllCursorQuery) {
    if let Some(sql) = p.status.sql_in() {
        qb.push(" AND r.status IN ").push(sql);
    }
    if !p.keyword.is_empty() {
        let kw = p.keyword.to_ascii_lowercase();
        qb.push(" AND (instr(lower(COALESCE(j.name,'')), ")
            .push_bind(kw.clone())
            .push(") > 0");
        qb.push(" OR instr(lower(COALESCE(r.message,'')), ")
            .push_bind(kw.clone())
            .push(") > 0");
        qb.push(" OR instr(CAST(r.id AS TEXT), ")
            .push_bind(kw)
            .push(") > 0)");
    }
}

fn push_all_chain_filters(qb: &mut QueryBuilder<'_, Sqlite>, p: &RunsAllCursorQuery) {
    if let Some(sql) = p.status.sql_in() {
        qb.push(" AND c.status IN ").push(sql);
    }
    if !p.keyword.is_empty() {
        let kw = p.keyword.to_ascii_lowercase();
        qb.push(" AND (instr(lower(COALESCE(k.name,'')), ")
            .push_bind(kw.clone())
            .push(") > 0");
        qb.push(" OR instr(lower(COALESCE(j.name,'')), ")
            .push_bind(kw.clone())
            .push(") > 0");
        qb.push(" OR instr(lower(COALESCE(c.message,'')), ")
            .push_bind(kw.clone())
            .push(") > 0");
        // 窗口文本与输出 `window` 同口径：只有 since_ts/until_ts 都非 NULL 才非空。
        qb.push(" OR (c.since_ts IS NOT NULL AND c.until_ts IS NOT NULL AND instr(lower(c.since_ts || ' → ' || c.until_ts), ")
            .push_bind(kw.clone())
            .push(") > 0)");
        qb.push(" OR instr(CAST(c.id AS TEXT), ")
            .push_bind(kw)
            .push(") > 0)");
    }
}

async fn fetch_all_table_items(
    db: &sqlx::SqlitePool,
    p: &RunsAllCursorQuery,
) -> ApiResult<Vec<AllItem>> {
    let mut qb = QueryBuilder::<Sqlite>::new(
        "SELECT r.id, r.job_id, COALESCE(j.name,'') AS job_name, r.status, r.total_tables, \
         r.ok_tables, r.failed_tables, r.started_at, r.finished_at, r.message \
         FROM run r LEFT JOIN job j ON j.id = r.job_id \
         WHERE substr(r.started_at,1,10) >= ",
    );
    qb.push_bind(p.from.clone())
        .push(" AND substr(r.started_at,1,10) < ")
        .push_bind(p.to_exclusive.clone());
    push_all_table_filters(&mut qb, p);
    if let Some(c) = &p.cursor {
        push_all_table_keyset(&mut qb, c);
    }
    qb.push(" ORDER BY replace(substr(r.started_at,1,19),'T',' ') DESC, r.id DESC LIMIT ")
        .push_bind((p.limit + 1) as i64);
    let rows = qb.build().fetch_all(db).await.api_err()?;
    Ok(rows
        .iter()
        .map(|r| {
            let id: i64 = r.get("id");
            let job_id: i64 = r.get("job_id");
            let name: String = r.get("job_name");
            let started_at: String = r.get("started_at");
            let key = AllSortKey {
                started_at_key: started_at_key(&started_at),
                rank: 0,
                id,
                name: name.clone(),
                raw_task_id: String::new(),
            };
            let value = serde_json::json!({
                "kind": "table",
                "id": id,
                "job_id": job_id,
                "name": name,
                "status": r.get::<String, _>("status"),
                "total": r.get::<i64, _>("total_tables"),
                "ok": r.get::<i64, _>("ok_tables"),
                "failed": r.get::<i64, _>("failed_tables"),
                "started_at": started_at,
                "finished_at": r.get::<Option<String>, _>("finished_at"),
                "message": r.get::<Option<String>, _>("message"),
            });
            AllItem { key, value }
        })
        .collect())
}

async fn fetch_all_chain_items(
    db: &sqlx::SqlitePool,
    p: &RunsAllCursorQuery,
) -> ApiResult<Vec<AllItem>> {
    let mut qb = QueryBuilder::<Sqlite>::new(
        "SELECT c.id, COALESCE(k.name,'') AS chain_name, c.run_id, c.status, c.doc_cnt, \
         c.since_ts, c.until_ts, c.ts, c.message, COALESCE(j.name,'') AS job_name \
         FROM chain_run c LEFT JOIN chain k ON k.id = c.chain_id \
         LEFT JOIN job j ON j.id = c.run_id \
         WHERE substr(c.ts,1,10) >= ",
    );
    qb.push_bind(p.from.clone())
        .push(" AND substr(c.ts,1,10) < ")
        .push_bind(p.to_exclusive.clone())
        .push(" AND COALESCE(c.marked,1) = 1");
    push_all_chain_filters(&mut qb, p);
    if let Some(c) = &p.cursor {
        push_all_chain_keyset(&mut qb, c);
    }
    qb.push(" ORDER BY replace(substr(c.ts,1,19),'T',' ') DESC, c.id DESC LIMIT ")
        .push_bind((p.limit + 1) as i64);
    let rows = qb.build().fetch_all(db).await.api_err()?;
    Ok(rows
        .iter()
        .map(|r| {
            let id: i64 = r.get("id");
            let chain_name: String = r.get("chain_name");
            let ts: String = r.get("ts");
            let since: Option<String> = r.get("since_ts");
            let until: Option<String> = r.get("until_ts");
            let docs: i64 = r.get::<Option<i64>, _>("doc_cnt").unwrap_or(0);
            let window = match (since, until) {
                (Some(a), Some(b)) => format!("{a} → {b}"),
                _ => String::new(),
            };
            let key = AllSortKey {
                started_at_key: started_at_key(&ts),
                rank: 2,
                id,
                name: chain_name.clone(),
                raw_task_id: String::new(),
            };
            let value = serde_json::json!({
                "kind": "chain",
                "id": id,
                "job_id": r.get::<Option<i64>, _>("run_id").unwrap_or(0),
                "name": chain_name,
                "status": r.get::<String, _>("status"),
                "total": docs,
                "ok": docs,
                "failed": 0,
                "started_at": ts,
                "finished_at": serde_json::Value::Null,
                "message": r.get::<Option<String>, _>("message"),
                "job_name": r.get::<String, _>("job_name"),
                "window": window,
            });
            AllItem { key, value }
        })
        .collect())
}

/// 合并三来源候选：按全局键排序 → 去重 → 取前 limit；`has_more` 按合并后候选总数
/// 是否 > limit（不是各来源各自判断，也不是 truncate 后猜测）。
fn merge_all_items(mut candidates: Vec<AllItem>, limit: usize) -> (Vec<AllItem>, bool) {
    candidates.sort_by(|a, b| cmp_all_keys(&a.key, &b.key));
    candidates.dedup_by(|a, b| a.key == b.key);
    let has_more = candidates.len() > limit;
    candidates.truncate(limit);
    (candidates, has_more)
}

async fn all_cursor(
    st: &AppState,
    p: &RunsAllCursorQuery,
    view: &dyn ViewSource,
) -> ListResult<serde_json::Value> {
    let mut candidates: Vec<AllItem> = Vec::new();
    if p.kind.includes_table() {
        candidates.extend(fetch_all_table_items(&st.db, p).await?);
    }
    if p.kind.includes_chain() {
        candidates.extend(fetch_all_chain_items(&st.db, p).await?);
    }
    if p.kind.includes_view() {
        // 需要 view 时 fail-closed：任何无连接/不可达/超时/查询失败都 503，不返回部分页。
        let req = ViewQuery {
            from: p.from.clone(),
            to_exclusive: p.to_exclusive.clone(),
            status: p.status,
            keyword_lower: if p.keyword.is_empty() {
                None
            } else {
                Some(p.keyword.to_ascii_lowercase())
            },
            cursor: p.cursor.clone(),
            limit: p.limit + 1,
        };
        match view.fetch(req).await {
            Ok(rows) => {
                for row in rows {
                    if let Some(item) = view_item(row) {
                        candidates.push(item);
                    }
                }
            }
            Err(e) => {
                tracing::warn!("runs/all cursor：视图来源不可用：{}", e.message);
                return Err(PageError::service_unavailable(
                    "source_unavailable",
                    "视图同步来源不可用（Doris 连接缺失、不可达或查询失败），未返回部分结果，请稍后重试",
                )
                .into());
            }
        }
    }
    let (page, has_more) = merge_all_items(candidates, p.limit);
    let next_cursor = if has_more {
        page.last().map(|it| encode_all_cursor(p, &it.key))
    } else {
        None
    };
    let items: Vec<serde_json::Value> = page.into_iter().map(|it| it.value).collect();
    Ok(serde_json::json!({
        "items": items,
        "next_cursor": next_cursor,
        "has_more": has_more,
        "total": serde_json::Value::Null,
        "from": p.from,
        "to": p.to,
        "kind": p.kind.as_str(),
    }))
}

/// 单测入口：用可注入的 `ViewSource`（例如 fake）跑真实的 cursor 参数解析、
/// SQLite 查询、跨源合并逻辑。生产 handler 只用 `DorisViewSource`。
#[allow(clippy::non_minimal_cfg)]
#[cfg(all(test))]
pub(crate) async fn all_cursor_with_source(
    st: &AppState,
    raw_query: Option<&str>,
    view: &dyn ViewSource,
) -> ListResult<serde_json::Value> {
    let q = QueryPairs::parse(raw_query);
    let p = parse_runs_all_cursor_query(&q)?;
    all_cursor(st, &p, view).await
}

fn parse_legacy_all_query(q: &QueryPairs) -> ListResult<AllQuery> {
    let one = |key: &str| -> ListResult<Option<String>> {
        if q.count(key) > 1 {
            return Err(PageError::bad_request(
                "duplicate_parameter",
                Some(key),
                format!("查询参数重复：{key}"),
            )
            .into());
        }
        Ok(q.get(key).map(str::to_string))
    };
    let limit = match one("limit")? {
        None => None,
        Some(raw) => Some(raw.parse::<i64>().map_err(|_| {
            PageError::bad_request("invalid_limit", Some("limit"), "limit 必须是整数")
        })?),
    };
    let latest = match one("latest")? {
        None => None,
        Some(raw) => Some(match raw.as_str() {
            "true" => true,
            "false" => false,
            _ => {
                return Err(PageError::bad_request(
                    "invalid_query",
                    Some("latest"),
                    "latest 必须是 true 或 false",
                )
                .into());
            }
        }),
    };
    Ok(AllQuery {
        from: one("from")?,
        to: one("to")?,
        kind: one("kind")?,
        limit,
        since: one("since")?,
        latest,
    })
}

async fn all(State(st): State<AppState>, RawQuery(raw): RawQuery) -> ListResult<Response> {
    let q = QueryPairs::parse(raw.as_deref());
    match pagination::pagination_mode(&q)? {
        PaginationMode::Legacy => {
            let aq = parse_legacy_all_query(&q)?;
            Ok(Json(all_legacy(&st, aq).await?).into_response())
        }
        PaginationMode::Cursor => {
            let p = parse_runs_all_cursor_query(&q)?;
            let view = DorisViewSource { db: &st.db };
            Ok(Json(all_cursor(&st, &p, &view).await?).into_response())
        }
    }
}

/// legacy `/api/runs/all`：无 `pagination` 时保持原行为（kind=all 仅 table+view、
/// limit 1..1000、from/to 缺省/非法回退最近 7 天、since/latest、view 失败 warn 留空）。
async fn all_legacy(st: &AppState, q: AllQuery) -> ApiResult<serde_json::Value> {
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
                let inner = legacy_view_inner_sql(lo, &to, cfg.database.as_deref());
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
    Ok(serde_json::json!({
        "from": from, "to": to, "kind": kind, "items": items,
    }))
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/runs", get(list_http))
        .route("/api/runs/all", get(all))
        .route("/api/runs/all/{kind}/{id}", get(one_item))
        .route("/api/runs/{id}", get(detail))
        .route("/api/runs/{id}/stop", post(stop))
        .route("/api/runs/{id}/retry", post(retry_failed))
        .route("/api/runs/tables/{rt_id}/retry", post(retry_table))
}

#[cfg(all(test, feature = "svc_control", feature = "svc_dataapi"))]
mod tests {
    use super::*;
    use crate::state::Settings;
    use std::sync::{Arc, Mutex};

    fn settings(st_url: String) -> Arc<Settings> {
        Arc::new(Settings {
            engine: "seatunnel".into(),
            st_url,
            work_dir: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../../data/_testtmp/be-queue-tests")
                .join("work")
                .to_string_lossy()
                .to_string(),
            retries: 0,
            poll_ms: 100,
            webhook: None,
            webhook_kind: "dingtalk".into(),
            webhook_on: "fail".into(),
            max_runs: 2,
            role: "all".into(),
            internal_token: "test-token-0123456789abcdef0123456789abcdef".into(),
            executor_url: None,
            notify_url: None,
            deps: vec![],
            auth_on: false,
            session_hours: 1,
        })
    }

    async fn build_state(st_url: String, tag: &str) -> (AppState, String) {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../data/_testtmp/be-queue-tests");
        std::fs::create_dir_all(&dir).ok();
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let path = dir.join(format!("runs-{tag}-{}-{}.db", std::process::id(), n));
        let _ = std::fs::remove_file(&path);
        let p = path.to_string_lossy().to_string();
        let db = crate::db::open(&p).await.unwrap();
        let state = AppState {
            db,
            st: crate::engine::seatunnel::StClient::new(st_url.clone()),
            native: Arc::new(crate::engine::native::Hub::new()),
            running: Default::default(),
            sem: Arc::new(tokio::sync::Semaphore::new(2)),
            gate: Arc::new(crate::engine::resource::Gate::new()),
            limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
            cfg: settings(st_url),
        };
        (state, p)
    }

    async fn seed_job(db: &sqlx::SqlitePool) -> i64 {
        let ts = crate::db::now();
        for (id, name, kind, host, port, database) in [
            (1i64, "src-runs", "hana", "127.0.0.1", 1i64, "T"),
            (2i64, "dst-runs", "doris", "127.0.0.1", 1i64, "ODS"),
        ] {
            sqlx::query(
                "INSERT OR IGNORE INTO conn (id, name, kind, host, port, database, username, password, created_at, updated_at) \
                 VALUES (?,?,?,?,?,?, 'u', '', ?, ?)",
            )
            .bind(id)
            .bind(name)
            .bind(kind)
            .bind(host)
            .bind(port)
            .bind(database)
            .bind(&ts)
            .bind(&ts)
            .execute(db)
            .await
            .unwrap();
        }
        sqlx::query_scalar(
            "INSERT INTO job (name, source_conn_id, target_conn_id, target_db, created_at, updated_at) \
             VALUES ('j-runs-stop', 1, 2, 'ODS', ?, ?) RETURNING id",
        )
        .bind(&ts)
        .bind(&ts)
        .fetch_one(db)
        .await
        .unwrap()
    }

    async fn spawn_mock_st() -> (String, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
        let hits: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let h = hits.clone();
        let app = axum::Router::new().route(
            "/stop-job",
            axum::routing::post(move |axum::Json(body): axum::Json<serde_json::Value>| {
                let h = h.clone();
                async move {
                    if let Some(id) = body.get("jobId").and_then(|v| v.as_str()) {
                        h.lock().unwrap().push(id.to_string());
                    }
                    axum::Json(serde_json::json!({"ok": true}))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (format!("http://{addr}"), hits, handle)
    }

    /// BE-07：先把所有非终态 run_table 的 st_job_id 收集起来再下发停止，
    /// 每个 SeaTunnel 作业都真正收到 stop；stopped_jobs 按实际停止计数。
    #[tokio::test]
    async fn be07_stop_calls_seatunnel_stop_for_every_running_table_before_update() {
        let (st_url, hits, server) = spawn_mock_st().await;
        let (state, _path) = build_state(st_url, "be07").await;
        let job = seed_job(&state.db).await;
        let ts = "2026-01-01T00:00:00+08:00";
        let run_id: i64 = sqlx::query_scalar(
            "INSERT INTO run (job_id, trigger, status, total_tables, started_at, queued_at) \
             VALUES (?, 'manual', 'RUNNING', 4, ?, ?) RETURNING id",
        )
        .bind(job)
        .bind(ts)
        .bind(ts)
        .fetch_one(&state.db)
        .await
        .unwrap();
        for (id, status, sid) in [
            (11i64, "RUNNING", Some("sid-1")),
            (12i64, "RUNNING", Some("sid-2")),
            (13i64, "RUNNING", None::<&str>),
            (14i64, "SUCCEEDED", Some("sid-done")),
        ] {
            sqlx::query(
                "INSERT INTO run_table (id, run_id, job_table_id, target_table, status, st_job_id) \
                 VALUES (?, ?, ?, 'TT', ?, ?)",
            )
            .bind(id)
            .bind(run_id)
            .bind(id)
            .bind(status)
            .bind(sid)
            .execute(&state.db)
            .await
            .unwrap();
        }

        let out = stop(State(state.clone()), Path(run_id))
            .await
            .expect("stop handler 应成功");
        let v = out.0;
        assert_eq!(v["ok"], true);
        assert_eq!(
            v["stopped_jobs"], 3,
            "2 个 SeaTunnel 作业 + 1 个原生任务都应计入实际停止"
        );
        let mut got = hits.lock().unwrap().clone();
        got.sort();
        assert_eq!(
            got,
            vec!["sid-1".to_string(), "sid-2".to_string()],
            "每个 st_job_id 都必须调用 stop"
        );
        assert!(!got.contains(&"sid-done".to_string()), "已完成的不再 stop");

        let rows: Vec<(i64, String)> =
            sqlx::query_as("SELECT id, status FROM run_table WHERE run_id = ? ORDER BY id")
                .bind(run_id)
                .fetch_all(&state.db)
                .await
                .unwrap();
        for (id, st) in &rows {
            if *id == 14 {
                assert_eq!(st, "SUCCEEDED", "终态行不得被改写");
            } else {
                assert_eq!(st, "STOPPED", "非终态行统一 STOPPED: {id}");
            }
        }
        let run_st: String = sqlx::query_scalar("SELECT status FROM run WHERE id = ?")
            .bind(run_id)
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(run_st, "STOPPED");
        server.abort();
    }
}
