use crate::api::connections::load_cfg;
use crate::api::pagination::{
    self, CursorToken, ListResult, PageError, PaginationMode, QueryPairs, Scalar,
};
use crate::db::now;
use crate::engine::conf::{self, MappedColumn, RenderInput};
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, RawQuery, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{body::Bytes, Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{QueryBuilder, Row, Sqlite};
use std::collections::HashMap;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct JobTable {
    #[serde(default)]
    pub id: i64,
    pub source_schema: String,
    pub source_table: String,
    pub target_table: String,
    #[serde(default)]
    pub columns: Vec<MappedColumn>,
    #[serde(default)]
    pub all_columns: bool,
    /// 目标表不存在时自动建表。false = 只能选 Doris 里已有的表。
    /// 默认 true：老客户端/老任务没有这个字段，行为要和引入开关之前一致。
    #[serde(default = "default_true")]
    pub create_table: bool,
    pub where_condition: Option<String>,
    #[serde(default = "default_mode")]
    pub load_mode: String,
    pub slice_column: Option<String>,
    #[serde(default = "default_days")]
    pub slice_days: i64,
    /// 单据级同步：写入前先按同一个 WHERE 删掉目标表里的旧行（源端删行/冲销才会生效）
    /// 三态：不传 (=null) 表示「保持原样」—— 界面还没有这个开关，从界面保存任务时
    /// 不能把它悄悄复位成 false，否则单据级同步会静默退化成只 upsert。
    #[serde(default)]
    pub delete_before: Option<bool>,
    /// 关联同步：本表跟着另一张表（`link_table`）的增量走。
    /// 生成的过滤条件是 `link_self IN (SELECT link_col FROM link_table WHERE <那张表的 WHERE>)`，
    /// 所以不需要把主表的键值拿出来再塞回去，也不会撞 IN 的 1024 上限。
    #[serde(default)]
    pub link_table: Option<String>,
    #[serde(default)]
    pub link_col: Option<String>,
    #[serde(default)]
    pub link_self: Option<String>,
    /// 派生列：目标表里多出来的一列，值由源端表达式算出来。
    /// 例：`[{"name":"GJAHR","expr":"SUBSTR(ERDAT,1,4)"}]` —— 分区物化视图必须按
    /// 基表分区列分区，而 `VBAK` 原表没有 `GJAHR`，就在同步时顺手算出来写进去。
    #[serde(default)]
    pub extra_cols: Vec<crate::engine::conf::ExtraCol>,
}

/// 界面上的空字符串等于「没填」
fn blank_to_none(v: &Option<String>) -> Option<String> {
    v.as_ref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn default_true() -> bool {
    true
}

fn default_mode() -> String {
    "full".into()
}
fn default_days() -> i64 {
    2
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct JobIn {
    pub name: String,
    pub source_conn_id: i64,
    pub target_conn_id: i64,
    pub target_db: String,
    pub cron: Option<String>,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_parallelism")]
    pub parallelism: i32,
    #[serde(default)]
    pub verify_rows: bool,
    /// 全量覆盖：每张表写入前先 TRUNCATE 目标表。
    /// 默认 false —— stream load 只做 upsert，源端删掉的行、条件外的旧行都会留在目标表里。
    #[serde(default)]
    pub truncate_before: bool,
    /// NULL/空=跟随全局；fail | all | none
    pub notify: Option<String>,
    /// 单次运行超过这么多分钟就告警（0=不检查）
    #[serde(default)]
    pub sla_minutes: i32,
    /// 连续失败多少次告警
    #[serde(default = "default_alert_after")]
    pub alert_after_fails: i32,
    #[serde(default)]
    pub tables: Vec<JobTable>,
}

fn default_alert_after() -> i32 {
    3
}

fn default_parallelism() -> i32 {
    4
}

#[derive(Debug, Serialize)]
pub struct JobOut {
    pub id: i64,
    pub name: String,
    pub source_conn_id: i64,
    pub target_conn_id: i64,
    pub target_db: String,
    pub cron: Option<String>,
    pub enabled: bool,
    pub parallelism: i32,
    pub verify_rows: bool,
    pub truncate_before: bool,
    pub notify: Option<String>,
    pub sla_minutes: i64,
    pub alert_after_fails: i64,
    /// 非空=这是某个总任务下的子任务
    pub parent_id: Option<i64>,
    pub tables: Vec<JobTable>,
    pub created_at: String,
    /// 加法字段（PAGE-01）：DB 原本就有 `job.updated_at`，cursor 模式默认按它排序。
    pub updated_at: String,
}

fn table_row(r: &sqlx::sqlite::SqliteRow) -> JobTable {
    let raw: Option<String> = r.get("columns");
    let columns: Vec<MappedColumn> = raw
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    JobTable {
        id: r.get("id"),
        source_schema: r.get("source_schema"),
        source_table: r.get("source_table"),
        target_table: r.get("target_table"),
        columns,
        all_columns: r.get::<Option<bool>, _>("all_columns").unwrap_or(false),
        create_table: r.get::<Option<i64>, _>("create_table").unwrap_or(0) != 0,
        where_condition: r.get("where_condition"),
        load_mode: r.get("load_mode"),
        slice_column: r.get("slice_column"),
        slice_days: r.get("slice_days"),
        delete_before: Some(r.get::<Option<i64>, _>("delete_before").unwrap_or(0) != 0),
        link_table: r.get("link_table"),
        link_col: r.get("link_col"),
        link_self: r.get("link_self"),
        extra_cols: r
            .get::<Option<String>, _>("extra_cols")
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default(),
    }
}

async fn load_job(db: &sqlx::SqlitePool, id: i64) -> ApiResult<JobOut> {
    #[cfg(debug_assertions)]
    LOAD_JOB_CALLS.with(|c| c.set(c.get() + 1));
    let r = sqlx::query("SELECT * FROM job WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .api_err()?
        .ok_or_else(|| ApiError::not_found("任务不存在"))?;
    let trows = sqlx::query("SELECT * FROM job_table WHERE job_id = ? ORDER BY id")
        .bind(id)
        .fetch_all(db)
        .await
        .api_err()?;
    Ok(job_out_from_row(&r, trows.iter().map(table_row).collect()))
}

pub(super) fn job_out_from_row(r: &sqlx::sqlite::SqliteRow, tables: Vec<JobTable>) -> JobOut {
    JobOut {
        id: r.get("id"),
        name: r.get("name"),
        source_conn_id: r.get("source_conn_id"),
        target_conn_id: r.get("target_conn_id"),
        target_db: r.get("target_db"),
        cron: r.get("cron"),
        enabled: r.get::<i64, _>("enabled") != 0,
        parallelism: r.get("parallelism"),
        verify_rows: r.get::<Option<i64>, _>("verify_rows").unwrap_or(0) != 0,
        truncate_before: r.get::<Option<i64>, _>("truncate_before").unwrap_or(0) != 0,
        notify: r.get("notify"),
        sla_minutes: r.get::<Option<i64>, _>("sla_minutes").unwrap_or(0),
        alert_after_fails: r.get::<Option<i64>, _>("alert_after_fails").unwrap_or(3),
        parent_id: r.get::<Option<i64>, _>("parent_id"),
        tables,
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
    }
}

/// 旧路径：保持 `id DESC` 全量裸数组不变（新参数在无 `pagination=cursor` 时忽略）。
async fn list_legacy(st: &AppState) -> ApiResult<Vec<JobOut>> {
    let ids: Vec<i64> = sqlx::query_scalar("SELECT id FROM job ORDER BY id DESC")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    let mut out = Vec::new();
    for id in ids {
        out.push(load_job(&st.db, id).await?);
    }
    Ok(out)
}

/// 旧签名保留给内部调用方（`api::mcp` 直接调用它，不走 HTTP 路由）。
pub(crate) async fn list(State(st): State<AppState>) -> ApiResult<Json<Vec<JobOut>>> {
    Ok(Json(list_legacy(&st).await?))
}

pub(crate) async fn list_http(
    State(st): State<AppState>,
    RawQuery(raw): RawQuery,
) -> ListResult<Response> {
    let q = QueryPairs::parse(raw.as_deref());
    match pagination::pagination_mode(&q)? {
        PaginationMode::Legacy => Ok(Json(list_legacy(&st).await?).into_response()),
        PaginationMode::Cursor => Ok(Json(list_cursor(&st, &q).await?).into_response()),
    }
}

/* ------------------------- PAGE-01：/api/jobs cursor 模式 ------------------------- */

const JOBS_CURSOR_PARAMS: [&str; 9] = [
    "pagination",
    "limit",
    "cursor",
    "keyword",
    "status",
    "source_id",
    "mode",
    "sort",
    "order",
];

// debug 构建启用（测试/QA debug 用；release 不编译）的线程局部计数器：统计 cursor
// 路径是否退化为逐条 `load_job`（N+1），以及批量装载次数。`#[tokio::test]` 默认
// current-thread，请求与计数在同一测试线程内完成。用 cfg(debug_assertions) 而不是
// 单条件 cfg(test)：policy.rs 的路由扫描器会按该字面量截断源文件（连注释也会命中）。
#[cfg(debug_assertions)]
thread_local! {
    pub(crate) static LOAD_JOB_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(crate) static JOB_TABLE_BATCH_QUERIES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum JobStatusFilter {
    All,
    Enabled,
    Disabled,
    Failed,
    Running,
}

impl JobStatusFilter {
    pub(super) fn parse(raw: Option<&str>) -> ListResult<Self> {
        match raw {
            None | Some("") | Some("all") => Ok(Self::All),
            Some("enabled") => Ok(Self::Enabled),
            Some("disabled") => Ok(Self::Disabled),
            Some("failed") => Ok(Self::Failed),
            Some("running") => Ok(Self::Running),
            Some(other) => Err(PageError::bad_request(
                "invalid_status",
                Some("status"),
                format!("status 必须是 all|enabled|disabled|failed|running（收到 {other:?}）"),
            )
            .into()),
        }
    }

    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Enabled => "enabled",
            Self::Disabled => "disabled",
            Self::Failed => "failed",
            Self::Running => "running",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum JobModeFilter {
    All,
    Full,
    Slice,
}

impl JobModeFilter {
    pub(super) fn parse(raw: Option<&str>) -> ListResult<Self> {
        match raw {
            None | Some("") | Some("all") => Ok(Self::All),
            Some("full") => Ok(Self::Full),
            Some("slice") => Ok(Self::Slice),
            Some(other) => Err(PageError::bad_request(
                "invalid_mode",
                Some("mode"),
                format!("mode 必须是 all|full|slice（收到 {other:?}）"),
            )
            .into()),
        }
    }

    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Full => "full",
            Self::Slice => "slice",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JobSort {
    UpdatedAt,
    CreatedAt,
    Name,
    Tables,
    Id,
}

impl JobSort {
    fn parse(raw: Option<&str>) -> ListResult<Self> {
        match raw {
            None | Some("") | Some("updated_at") => Ok(Self::UpdatedAt),
            Some("created_at") => Ok(Self::CreatedAt),
            Some("name") => Ok(Self::Name),
            Some("tables") => Ok(Self::Tables),
            Some("id") => Ok(Self::Id),
            Some(other) => Err(PageError::bad_request(
                "invalid_sort",
                Some("sort"),
                format!("sort 必须是 updated_at|created_at|name|tables|id（收到 {other:?}）"),
            )
            .into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::UpdatedAt => "updated_at",
            Self::CreatedAt => "created_at",
            Self::Name => "name",
            Self::Tables => "tables",
            Self::Id => "id",
        }
    }

    /// 排序/keyset 使用的固定 SQL 表达式；用户输入永不进入这里。
    fn expr(self) -> &'static str {
        match self {
            Self::UpdatedAt => "j.updated_at",
            Self::CreatedAt => "j.created_at",
            // 与 ORDER BY 同 collation：仅 ASCII 不区分大小写，不是前端拼音序。
            Self::Name => "j.name COLLATE NOCASE",
            Self::Tables => "(SELECT COUNT(*) FROM job_table ct WHERE ct.job_id = j.id)",
            Self::Id => "j.id",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JobOrder {
    Asc,
    Desc,
}

impl JobOrder {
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

    /// keyset 中「排序值在 cursor 之后」的比较符（主排序与 id tie-break 同向）。
    fn after_op(self) -> &'static str {
        match self {
            Self::Asc => ">",
            Self::Desc => "<",
        }
    }
}

#[derive(Debug, Clone)]
enum JobSortValue {
    Str(String),
    Int(i64),
}

#[derive(Debug, Clone)]
struct JobCursor {
    value: JobSortValue,
    id: i64,
}

#[derive(Debug, Clone)]
struct JobsCursorQuery {
    keyword: String,
    status: JobStatusFilter,
    source_id: Option<i64>,
    mode: JobModeFilter,
    sort: JobSort,
    order: JobOrder,
    limit: usize,
    fp: String,
    cursor: Option<JobCursor>,
}

pub(super) fn parse_source_id(raw: Option<&str>) -> ListResult<Option<i64>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let t = raw.trim();
    if t.is_empty() || t == "all" {
        return Ok(None);
    }
    if !t.bytes().all(|b| b.is_ascii_digit()) || t.starts_with('0') {
        return Err(PageError::bad_request(
            "invalid_source_id",
            Some("source_id"),
            "source_id 必须是正整数连接 id（或 all / 省略）",
        )
        .into());
    }
    match t.parse::<i64>() {
        Ok(n) if n > 0 => Ok(Some(n)),
        _ => Err(PageError::bad_request(
            "invalid_source_id",
            Some("source_id"),
            "source_id 必须是正整数连接 id（或 all / 省略）",
        )
        .into()),
    }
}

fn parse_job_cursor(token: &CursorToken, sort: JobSort) -> ListResult<JobCursor> {
    let bad = || -> ListResult<JobCursor> {
        Err(PageError::bad_request(
            "invalid_cursor",
            Some("cursor"),
            "cursor key 与 jobs 当前排序不匹配或格式非法",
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
        JobSort::UpdatedAt | JobSort::CreatedAt | JobSort::Name => match &token.key[0] {
            Scalar::Str(s) => JobSortValue::Str(s.clone()),
            _ => return bad(),
        },
        JobSort::Tables | JobSort::Id => match &token.key[0] {
            Scalar::Int(n) => JobSortValue::Int(*n),
            _ => return bad(),
        },
    };
    if let JobSortValue::Int(n) = &value {
        if sort == JobSort::Tables && *n < 0 {
            return bad();
        }
        if sort == JobSort::Id && *n != id {
            return bad();
        }
    }
    Ok(JobCursor { value, id })
}

fn parse_jobs_cursor_query(q: &QueryPairs) -> ListResult<JobsCursorQuery> {
    q.validate_strict(&JOBS_CURSOR_PARAMS)?;
    let limit = pagination::parse_limit(q)?;
    let keyword = pagination::parse_keyword(q)?;
    let status = JobStatusFilter::parse(q.get("status"))?;
    let sort = JobSort::parse(q.get("sort"))?;
    let order = JobOrder::parse(q.get("order"))?;
    let source_id = parse_source_id(q.get("source_id"))?;
    let mode = JobModeFilter::parse(q.get("mode"))?;
    let fp = pagination::jobs_fingerprint(
        &keyword,
        status.as_str(),
        source_id,
        mode.as_str(),
        sort.as_str(),
        order.as_str(),
    );
    let cursor = match q.get("cursor") {
        None => None,
        Some(raw) if raw.trim().is_empty() => None,
        Some(raw) => {
            let token = pagination::check_cursor(raw, "jobs", sort.as_str(), order.as_str(), &fp)?;
            Some(parse_job_cursor(&token, sort)?)
        }
    };
    Ok(JobsCursorQuery {
        keyword,
        status,
        source_id,
        mode,
        sort,
        order,
        limit,
        fp,
        cursor,
    })
}

fn push_jobs_from(qb: &mut QueryBuilder<'_, Sqlite>, _status: JobStatusFilter) {
    qb.push(" FROM job j");
    // 最近一次运行状态用相关标量子查询（见 push_jobs_where）。不用 LEFT JOIN：
    // 「LEFT JOIN 后 WHERE lr.status=?」会让 SQLite 在 COUNT(*) 上选择
    // `SEARCH lr(status) → SCAN j → 相关子查询` 的计划（5000 jobs / 1000 failed
    // 时实测 COUNT 慢到 ~10s+，HTTP 28s），而标量子查询走 `SCAN j + SEARCH r(job_id)`
    // 仅 ~0.02s（同一 5000 数据集）。语义完全一致。
}

fn push_jobs_where(qb: &mut QueryBuilder<'_, Sqlite>, p: &JobsCursorQuery) {
    qb.push(" WHERE 1=1");
    match p.status {
        JobStatusFilter::All => {}
        JobStatusFilter::Enabled => {
            qb.push(" AND j.enabled = 1");
        }
        JobStatusFilter::Disabled => {
            qb.push(" AND j.enabled = 0");
        }
        JobStatusFilter::Failed => {
            qb.push(
                " AND (SELECT r.status FROM run r WHERE r.job_id = j.id ORDER BY r.id DESC LIMIT 1) = 'FAILED'",
            );
        }
        JobStatusFilter::Running => {
            qb.push(
                " AND (SELECT r.status FROM run r WHERE r.job_id = j.id ORDER BY r.id DESC LIMIT 1) IN ('RUNNING','PENDING')",
            );
        }
    }
    if let Some(source_id) = p.source_id {
        qb.push(" AND j.source_conn_id = ").push_bind(source_id);
    }
    match p.mode {
        JobModeFilter::All => {}
        JobModeFilter::Slice => {
            qb.push(
                " AND EXISTS (SELECT 1 FROM job_table mt WHERE mt.job_id = j.id AND mt.load_mode = 'slice')",
            );
        }
        JobModeFilter::Full => {
            // 没有 job_table 的总任务容器 / 全部 full 的任务都归 full。
            qb.push(
                " AND NOT EXISTS (SELECT 1 FROM job_table mt WHERE mt.job_id = j.id AND mt.load_mode = 'slice')",
            );
        }
    }
    if !p.keyword.is_empty() {
        // `instr` 是字面子串匹配：`%` / `_` 不是通配符；lower 仅做 ASCII 折叠，
        // 与 SQLite 内建 lower() 的限制一致。所有用户值都走绑定参数。
        let kw = p.keyword.to_ascii_lowercase();
        qb.push(" AND (instr(lower(j.name), ")
            .push_bind(kw.clone())
            .push(") > 0");
        qb.push(" OR instr(CAST(j.id AS TEXT), ")
            .push_bind(kw.clone())
            .push(") > 0");
        qb.push(" OR instr('#' || CAST(j.id AS TEXT), ")
            .push_bind(kw.clone())
            .push(") > 0");
        qb.push(" OR instr(lower(j.target_db), ")
            .push_bind(kw.clone())
            .push(") > 0");
        qb.push(" OR EXISTS (SELECT 1 FROM job_table kt WHERE kt.job_id = j.id AND (");
        qb.push("instr(lower(kt.source_schema), ")
            .push_bind(kw.clone())
            .push(") > 0");
        qb.push(" OR instr(lower(kt.source_table), ")
            .push_bind(kw.clone())
            .push(") > 0");
        qb.push(" OR instr(lower(kt.target_table), ")
            .push_bind(kw)
            .push(") > 0)))");
    }
}

fn push_jobs_keyset(qb: &mut QueryBuilder<'_, Sqlite>, p: &JobsCursorQuery, cursor: &JobCursor) {
    let op = p.order.after_op();
    if p.sort == JobSort::Id {
        // parse_job_cursor 已保证 value == id；按 id 单键定位。
        qb.push(" AND j.id ")
            .push(op)
            .push(" ")
            .push_bind(cursor.id);
        return;
    }
    let expr = p.sort.expr();
    qb.push(" AND (").push(expr).push(" ").push(op).push(" ");
    match &cursor.value {
        JobSortValue::Str(s) => {
            qb.push_bind(s.clone());
        }
        JobSortValue::Int(n) => {
            qb.push_bind(*n);
        }
    }
    qb.push(" OR (").push(expr).push(" = ");
    match &cursor.value {
        JobSortValue::Str(s) => {
            qb.push_bind(s.clone());
        }
        JobSortValue::Int(n) => {
            qb.push_bind(*n);
        }
    }
    qb.push(" AND j.id ")
        .push(op)
        .push(" ")
        .push_bind(cursor.id)
        .push("))");
}

fn encode_jobs_cursor(p: &JobsCursorQuery, job: &JobOut) -> String {
    let sort_value = match p.sort {
        JobSort::UpdatedAt => Scalar::Str(job.updated_at.clone()),
        JobSort::CreatedAt => Scalar::Str(job.created_at.clone()),
        JobSort::Name => Scalar::Str(job.name.clone()),
        JobSort::Tables => Scalar::Int(job.tables.len() as i64),
        JobSort::Id => Scalar::Int(job.id),
    };
    let token = CursorToken {
        v: pagination::CURSOR_VERSION,
        endpoint: "jobs".into(),
        sort: p.sort.as_str().into(),
        order: p.order.as_str().into(),
        fp: p.fp.clone(),
        key: vec![sort_value, Scalar::Int(job.id)],
    };
    pagination::encode_cursor(&token)
}

/// 一次查询批量装载当页所有 job 的 tables（替代逐条 `job_table` 的 N+1）。
pub(super) async fn load_tables_for_jobs(
    db: &sqlx::SqlitePool,
    ids: &[i64],
) -> ApiResult<HashMap<i64, Vec<JobTable>>> {
    #[cfg(debug_assertions)]
    JOB_TABLE_BATCH_QUERIES.with(|c| c.set(c.get() + 1));
    let mut by_job: HashMap<i64, Vec<JobTable>> = HashMap::new();
    if ids.is_empty() {
        return Ok(by_job);
    }
    let mut qb = QueryBuilder::<Sqlite>::new("SELECT * FROM job_table WHERE job_id IN (");
    {
        let mut sep = qb.separated(", ");
        for id in ids {
            sep.push_bind(*id);
        }
        sep.push_unseparated(")");
    }
    qb.push(" ORDER BY job_id, id");
    let rows = qb.build().fetch_all(db).await.api_err()?;
    for r in &rows {
        let job_id: i64 = r.get("job_id");
        by_job.entry(job_id).or_default().push(table_row(r));
    }
    Ok(by_job)
}

async fn list_cursor(st: &AppState, q: &QueryPairs) -> ListResult<serde_json::Value> {
    let p = parse_jobs_cursor_query(q)?;

    // total：与 page 同一 FROM/WHERE，去掉 keyset/order/limit，不数 job_table（避免重复）。
    let mut count_qb = QueryBuilder::<Sqlite>::new("SELECT COUNT(*)");
    push_jobs_from(&mut count_qb, p.status);
    push_jobs_where(&mut count_qb, &p);
    let total: i64 = count_qb
        .build_query_scalar::<i64>()
        .fetch_one(&st.db)
        .await
        .api_err()?;

    let mut qb = QueryBuilder::<Sqlite>::new("SELECT j.*");
    push_jobs_from(&mut qb, p.status);
    push_jobs_where(&mut qb, &p);
    if let Some(cursor) = &p.cursor {
        push_jobs_keyset(&mut qb, &p, cursor);
    }
    qb.push(" ORDER BY ")
        .push(p.sort.expr())
        .push(" ")
        .push(p.order.sql());
    if p.sort != JobSort::Id {
        qb.push(", j.id ").push(p.order.sql());
    }
    qb.push(" LIMIT ").push_bind((p.limit + 1) as i64);
    let mut rows = qb.build().fetch_all(&st.db).await.api_err()?;

    let has_more = rows.len() > p.limit;
    rows.truncate(p.limit);
    let ids: Vec<i64> = rows.iter().map(|r| r.get::<i64, _>("id")).collect();
    let mut tables = load_tables_for_jobs(&st.db, &ids).await?;
    let mut items: Vec<JobOut> = Vec::with_capacity(rows.len());
    for r in &rows {
        let id: i64 = r.get("id");
        let job_tables = tables.remove(&id).unwrap_or_default();
        items.push(job_out_from_row(r, job_tables));
    }
    let next_cursor = if has_more {
        // has_more => rows.len() == limit + 1 > limit >= 1 => items 非空。
        items.last().map(|job| encode_jobs_cursor(&p, job))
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

pub(crate) async fn get_one(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<JobOut>> {
    Ok(Json(load_job(&st.db, id).await?))
}

/// 与 `engine::precheck::ident_ok` 同口径的 Doris 标识符校验：
/// 只放行字母/数字/下划线，不能为空或以数字开头，最长 64。
/// （precheck 里的同名函数是私有的；本任务只改 jobs.rs，按同一口径就地实现。）
fn ident_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !s.chars().next().is_some_and(|c| c.is_ascii_digit())
}

/// 源端库名/表名/列名：允许 SAP 命名空间常见的 `/ $ # -`，
/// 拒绝空白、引号、反引号、分号、控制字符、点，最长 128。
fn source_ident_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '/' | '$' | '#' | '-'))
}

/// 目标库名：在 fill_target_db 之后调用；留空维持原行为，非空按 target 标识符规则校验。
fn validate_target_db(db: &str) -> ApiResult<()> {
    let db = db.trim();
    if db.is_empty() || ident_ok(db) {
        return Ok(());
    }
    Err(ApiError::bad_request(format!(
        "目标库名只能是字母/数字/下划线、不能以数字开头且最长 64：{db}"
    )))
}

/// 保存任务前的全部纯内存校验（不碰数据库）。
/// create/update 在开事务前调用；save_tables 开头再兜底，保证校验失败时旧子表一条都不动。
fn validate_tables(tables: &[JobTable]) -> ApiResult<()> {
    let source_tables: std::collections::HashSet<String> = tables
        .iter()
        .map(|t| t.source_table.trim().to_ascii_lowercase())
        .collect();
    let mut seen_targets: std::collections::HashSet<String> = std::collections::HashSet::new();
    for t in tables {
        check_extra_cols(t)?;
        if !source_ident_ok(&t.source_schema) {
            return Err(ApiError::bad_request(format!(
                "源库名不合法（只允许字母/数字/下划线及 / $ # -，不含空白、引号、分号、点，最长 128）：{}",
                t.source_schema
            )));
        }
        if !source_ident_ok(&t.source_table) {
            return Err(ApiError::bad_request(format!(
                "源表名不合法（只允许字母/数字/下划线及 / $ # -，不含空白、引号、分号、点，最长 128）：{}",
                t.source_table
            )));
        }
        if !ident_ok(&t.target_table) {
            return Err(ApiError::bad_request(format!(
                "目标表名只能是字母/数字/下划线、不能以数字开头且最长 64：{}",
                t.target_table
            )));
        }
        let target_key = t.target_table.trim().to_ascii_lowercase();
        if !seen_targets.insert(target_key) {
            return Err(ApiError::bad_request(format!(
                "目标表「{}」在任务里重复出现（不区分大小写）",
                t.target_table.trim()
            )));
        }
        // 派生列重名（check_extra_cols 已查空名/命名规则/表达式禁词/与映射 dst 冲突）
        let mut seen_extra: std::collections::HashSet<String> = std::collections::HashSet::new();
        for e in &t.extra_cols {
            if !seen_extra.insert(e.name.trim().to_ascii_lowercase()) {
                return Err(ApiError::bad_request(format!(
                    "派生列 {} 重复定义（不区分大小写）",
                    e.name.trim()
                )));
            }
        }
        // 映射列：目标列严格（Doris）；源列按源端命名规则；同表内 src/dst 均不可重复
        let mut seen_dst: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut seen_src: std::collections::HashSet<String> = std::collections::HashSet::new();
        for c in &t.columns {
            if !ident_ok(&c.dst) {
                return Err(ApiError::bad_request(format!(
                    "目标列名只能是字母/数字/下划线、不能以数字开头且最长 64：{}",
                    c.dst
                )));
            }
            if !source_ident_ok(&c.src) {
                return Err(ApiError::bad_request(format!(
                    "源列名不合法（只允许字母/数字/下划线及 / $ # -，不含空白、引号、分号、点，最长 128）：{}",
                    c.src
                )));
            }
            if !seen_dst.insert(c.dst.trim().to_ascii_lowercase()) {
                return Err(ApiError::bad_request(format!(
                    "目标列 {} 重复映射（不区分大小写）",
                    c.dst.trim()
                )));
            }
            if !seen_src.insert(c.src.trim().to_ascii_lowercase()) {
                return Err(ApiError::bad_request(format!(
                    "源列 {} 重复映射（不区分大小写）",
                    c.src.trim()
                )));
            }
        }
        if let Some(sc) = blank_to_none(&t.slice_column) {
            if !source_ident_ok(&sc) {
                return Err(ApiError::bad_request(format!(
                    "切片列名不合法（只允许字母/数字/下划线及 / $ # -，不含空白、引号、分号、点，最长 128）：{sc}"
                )));
            }
        }
        // 关联同步三件套：要么三个都填，要么都不填（空白视同没填）。
        let lt = blank_to_none(&t.link_table);
        let lc = blank_to_none(&t.link_col);
        let ls = blank_to_none(&t.link_self);
        let filled =
            usize::from(lt.is_some()) + usize::from(lc.is_some()) + usize::from(ls.is_some());
        if filled != 0 && filled != 3 {
            let mut missing = Vec::new();
            if lt.is_none() {
                missing.push("link_table");
            }
            if lc.is_none() {
                missing.push("link_col");
            }
            if ls.is_none() {
                missing.push("link_self");
            }
            return Err(ApiError::bad_request(format!(
                "表 {} 的关联同步配置不完整：link_table / link_col / link_self 必须三项都填或都不填，缺少 {}",
                t.target_table.trim(),
                missing.join("、")
            )));
        }
        if let (Some(lt), Some(lc), Some(ls)) = (lt.as_deref(), lc.as_deref(), ls.as_deref()) {
            if !source_ident_ok(lt) {
                return Err(ApiError::bad_request(format!(
                    "关联主表名不合法（只允许字母/数字/下划线及 / $ # -，不含空白、引号、分号、点，最长 128）：{lt}"
                )));
            }
            if !ident_ok(lc) {
                return Err(ApiError::bad_request(format!(
                    "关联主表列名只能是字母/数字/下划线、不能以数字开头且最长 64：{lc}"
                )));
            }
            if !ident_ok(ls) {
                return Err(ApiError::bad_request(format!(
                    "关联本表列名只能是字母/数字/下划线、不能以数字开头且最长 64：{ls}"
                )));
            }
            if lt.eq_ignore_ascii_case(t.source_table.trim()) {
                return Err(ApiError::bad_request(format!(
                    "表 {} 的关联主表 {lt} 不能是本表自己",
                    t.target_table.trim()
                )));
            }
            if !source_tables.contains(&lt.to_ascii_lowercase()) {
                return Err(ApiError::bad_request(format!(
                    "表 {} 的关联主表 {lt} 不在本任务的表清单里（link_table 必须是同任务内某张表的 source_table）",
                    t.target_table.trim()
                )));
            }
        }
    }
    Ok(())
}

async fn save_tables(
    conn: &mut sqlx::SqliteConnection,
    job_id: i64,
    tables: &[JobTable],
) -> ApiResult<()> {
    // 兜底：校验必须在读取/删除旧子表之前全部完成
    validate_tables(tables)?;
    let ts = now();
    // 旧行里的 delete_before：请求里没带这一个字段时沿用它
    let old = sqlx::query(
        "SELECT id, source_schema, source_table, target_table, delete_before FROM job_table WHERE job_id = ?",
    )
    .bind(job_id)
    .fetch_all(&mut *conn)
    .await
    .api_err()?;
    let mut keep: std::collections::HashMap<(String, String), bool> =
        std::collections::HashMap::new();
    // 保存会重建 job_table，但此前的 run_table.job_table_id 仍指向旧行；
    // 旧运行点「重跑失败表」时就找不到表。删除前记下同身份旧 id，插入新行后
    // 把历史 run_table 的引用改指新行（仅同 source_schema/source/target）。
    let mut old_ids: std::collections::HashMap<(String, String, String), Vec<i64>> =
        std::collections::HashMap::new();
    for r in &old {
        old_ids
            .entry((
                r.get::<String, _>("source_schema"),
                r.get::<String, _>("source_table"),
                r.get::<String, _>("target_table"),
            ))
            .or_default()
            .push(r.get::<i64, _>("id"));
        keep.insert(
            (
                r.get::<String, _>("source_table"),
                r.get::<String, _>("target_table"),
            ),
            r.get::<Option<i64>, _>("delete_before").unwrap_or(0) != 0,
        );
    }
    sqlx::query("DELETE FROM job_table WHERE job_id = ?")
        .bind(job_id)
        .execute(&mut *conn)
        .await
        .api_err()?;
    for t in tables {
        let cols = serde_json::to_string(&t.columns)
            .map_err(|e| ApiError::internal(format!("序列化列映射失败：{e}")))?;
        let extra = serde_json::to_string(&t.extra_cols)
            .map_err(|e| ApiError::internal(format!("序列化派生列失败：{e}")))?;
        let inserted = sqlx::query(
            "INSERT INTO job_table (job_id, source_schema, source_table, target_table, columns, all_columns, create_table, where_condition, load_mode, slice_column, slice_days, delete_before, link_table, link_col, link_self, extra_cols, created_at, updated_at) \
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(job_id)
        .bind(&t.source_schema)
        .bind(&t.source_table)
        .bind(&t.target_table)
        .bind(cols)
        .bind(t.all_columns as i64)
        .bind(t.create_table as i64)
        .bind(&t.where_condition)
        .bind(&t.load_mode)
        .bind(&t.slice_column)
        .bind(t.slice_days)
        .bind(
            t.delete_before.unwrap_or_else(|| {
                *keep
                    .get(&(t.source_table.clone(), t.target_table.clone()))
                    .unwrap_or(&false)
            }) as i64,
        )
        // 关联三件套：要么三个都填，要么都不填（只填一半会生成注定报错的 SQL）
        .bind(blank_to_none(&t.link_table))
        .bind(blank_to_none(&t.link_col))
        .bind(blank_to_none(&t.link_self))
        .bind(&extra)
        .bind(&ts)
        .bind(&ts)
        .execute(&mut *conn)
        .await
        .api_err()?;
        let new_id = inserted.last_insert_rowid();
        if let Some(old_for_table) = old_ids.get(&(
            t.source_schema.clone(),
            t.source_table.clone(),
            t.target_table.clone(),
        )) {
            for old_id in old_for_table {
                sqlx::query("UPDATE run_table SET job_table_id = ? WHERE job_table_id = ?")
                    .bind(new_id)
                    .bind(old_id)
                    .execute(&mut *conn)
                    .await
                    .api_err()?;
            }
        }
    }
    Ok(())
}

/// 派生列校验：名字要能当列名、表达式只许「列名/函数/字面量」。
///
/// 表达式是直接拼进 SELECT 的，所以这里必须挡住 `;`、注释符之类的东西，
/// 否则一个任务的配置就能在源库上多跑一句 SQL。
fn check_extra_cols(t: &JobTable) -> ApiResult<()> {
    for e in &t.extra_cols {
        let name = e.name.trim();
        if name.is_empty() {
            return Err(ApiError::bad_request("派生列名不能为空"));
        }
        if name.len() > 64
            || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            || name.chars().next().is_some_and(|c| c.is_ascii_digit())
        {
            return Err(ApiError::bad_request(format!(
                "派生列名只能是字母/数字/下划线且不能以数字开头：{name}"
            )));
        }
        let expr = e.expr.trim();
        if expr.is_empty() {
            return Err(ApiError::bad_request(format!(
                "派生列 {name} 的表达式不能为空"
            )));
        }
        if expr.len() > 512
            || expr.contains(';')
            || expr.contains("--")
            || expr.contains("/*")
            || expr.contains('#')
        {
            return Err(ApiError::bad_request(format!(
                "派生列 {name} 的表达式含有不允许的字符（; -- /* #）"
            )));
        }
        // 和已映射的目标列重名会拼出两列同名，Doris 直接报错
        if t.columns.iter().any(|c| c.dst.eq_ignore_ascii_case(name)) {
            return Err(ApiError::bad_request(format!(
                "派生列 {name} 与已映射的目标列重名"
            )));
        }
    }
    Ok(())
}

/// cron 写错要在保存时就报错，而不是等到调度时静默不跑
fn check_cron(inp: &JobIn) -> ApiResult<()> {
    let c = inp.cron.as_deref().unwrap_or("").trim();
    if c.is_empty() || !inp.enabled {
        return Ok(());
    }
    if crate::engine::scheduler::parse_cron(c).is_none() {
        return Err(ApiError::bad_request(format!(
            "cron 表达式无法解析：{c}（示例：*/10 * * * * 或 0 2 * * *）"
        )));
    }
    Ok(())
}

/// 目标库留空时填成目标连接里配的默认库。
/// 留空会拼出 `/api//表名/_stream_load`（双斜杠），Doris 直接 400；
/// 早期版本又把这条错误盖成「已取消」，表现就是「一直运行中、Doris 没数据」。
async fn fill_target_db(st: &AppState, inp: &mut JobIn) -> ApiResult<()> {
    if !inp.target_db.trim().is_empty() {
        return Ok(());
    }
    // 读连接配置失败必须上报；以前 `if let Ok` 把 DB 错误/不存在的连接吞成「留空」
    let c = load_cfg(&st.db, inp.target_conn_id).await?;
    if let Some(d) = c.database {
        if !d.trim().is_empty() {
            inp.target_db = d;
        }
    }
    Ok(())
}

pub(crate) async fn create(
    State(st): State<AppState>,
    Json(mut inp): Json<JobIn>,
) -> ApiResult<Json<JobOut>> {
    check_cron(&inp)?;
    validate_tables(&inp.tables)?;
    fill_target_db(&st, &mut inp).await?;
    validate_target_db(&inp.target_db)?;
    let ts = now();
    let mut tx = st.db.begin().await.api_err()?;
    let res = sqlx::query(
        "INSERT INTO job (name, source_conn_id, target_conn_id, target_db, cron, enabled, parallelism, verify_rows, truncate_before, notify, sla_minutes, alert_after_fails, created_at, updated_at) \
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&inp.name)
    .bind(inp.source_conn_id)
    .bind(inp.target_conn_id)
    .bind(&inp.target_db)
    .bind(&inp.cron)
    .bind(inp.enabled as i64)
    .bind(inp.parallelism)
    .bind(inp.verify_rows as i64)
    .bind(inp.truncate_before as i64)
    .bind(&inp.notify)
    .bind(inp.sla_minutes)
    .bind(inp.alert_after_fails)
    .bind(&ts)
    .bind(&ts)
    .execute(&mut *tx)
    .await
    .api_err()?;
    let id = res.last_insert_rowid();
    save_tables(&mut tx, id, &inp.tables).await?;
    tx.commit().await.api_err()?;
    Ok(Json(load_job(&st.db, id).await?))
}

pub(crate) async fn update(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(mut inp): Json<JobIn>,
) -> ApiResult<Json<JobOut>> {
    check_cron(&inp)?;
    validate_tables(&inp.tables)?;
    fill_target_db(&st, &mut inp).await?;
    validate_target_db(&inp.target_db)?;
    let ts = now();
    let mut tx = st.db.begin().await.api_err()?;
    let res = sqlx::query(
        "UPDATE job SET name=?, source_conn_id=?, target_conn_id=?, target_db=?, cron=?, enabled=?, parallelism=?, verify_rows=?, truncate_before=?, notify=?, sla_minutes=?, alert_after_fails=?, updated_at=? WHERE id=?",
    )
    .bind(&inp.name).bind(inp.source_conn_id).bind(inp.target_conn_id).bind(&inp.target_db)
    .bind(&inp.cron).bind(inp.enabled as i64).bind(inp.parallelism)
    .bind(inp.verify_rows as i64).bind(inp.truncate_before as i64).bind(&inp.notify)
    .bind(inp.sla_minutes).bind(inp.alert_after_fails).bind(&ts).bind(id)
    .execute(&mut *tx).await.api_err()?;
    if res.rows_affected() == 0 {
        return Err(ApiError::not_found("任务不存在"));
    }
    save_tables(&mut tx, id, &inp.tables).await?;
    // 总任务启停联动子任务：否则「停掉总任务」只是停了个空壳
    sqlx::query("UPDATE job SET enabled = ?, updated_at = ? WHERE parent_id = ?")
        .bind(inp.enabled as i64)
        .bind(&ts)
        .bind(id)
        .execute(&mut *tx)
        .await
        .api_err()?;
    tx.commit().await.api_err()?;
    Ok(Json(load_job(&st.db, id).await?))
}

pub(crate) async fn remove(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<serde_json::Value>> {
    let mut tx = st.db.begin().await.api_err()?;
    // 删的是总任务就只解散，不连坐子任务
    sqlx::query("UPDATE job SET parent_id = NULL WHERE parent_id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await
        .api_err()?;
    // 显式清掉本任务的表清单：表上虽有 ON DELETE CASCADE，但不依赖连接级 foreign_keys 开关
    sqlx::query("DELETE FROM job_table WHERE job_id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await
        .api_err()?;
    sqlx::query("DELETE FROM job WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await
        .api_err()?;
    tx.commit().await.api_err()?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct GroupIn {
    pub name: String,
    #[serde(default)]
    pub ids: Vec<i64>,
}

#[derive(Deserialize)]
pub struct ChildrenIn {
    #[serde(default)]
    pub ids: Vec<i64>,
}

/// 把一批子任务挂到某个总任务下面（覆盖式：先全部摘掉，再挂这批）
async fn assign_children(
    conn: &mut sqlx::SqliteConnection,
    parent: i64,
    ids: &[i64],
) -> ApiResult<()> {
    // 第二轮复审 P2：旧实现先清空旧子任务，再边遍历边校验；`cid == parent` 直接
    // `continue`、不存在的 ID / 0 / 负数被静默忽略、UPDATE 也不看 rows_affected，调用方
    // 以为改成功实际没改。这里改为「先全量校验，全部通过后才动数据」：
    //   - 父任务必须存在，且自身不能是别的总任务的子任务（只允许一层：总任务 -> 子任务）；
    //   - 子任务 ID 不允许重复、不允许等于 parent（自引用）、必须存在；
    //   - 子任务自己不能已经有子任务（否则会变成两层嵌套）。
    // 任一校验失败都在任何 UPDATE 之前返回 400；外层事务随后回滚。
    let parent_parent: Option<Option<i64>> =
        sqlx::query_scalar("SELECT parent_id FROM job WHERE id = ?")
            .bind(parent)
            .fetch_optional(&mut *conn)
            .await
            .api_err()?;
    let Some(parent_parent) = parent_parent else {
        return Err(ApiError::bad_request(format!("任务 #{parent} 不存在")));
    };
    if parent_parent.is_some() {
        return Err(ApiError::bad_request(format!(
            "任务 #{parent} 自己是其他总任务的子任务，不能再挂子任务（只允许一层分组）"
        )));
    }
    let mut seen = std::collections::HashSet::with_capacity(ids.len());
    for &cid in ids {
        if cid == parent {
            return Err(ApiError::bad_request(format!(
                "任务 #{parent} 不能作为自己的子任务"
            )));
        }
        if !seen.insert(cid) {
            return Err(ApiError::bad_request(format!(
                "子任务 #{cid} 重复出现，请去掉重复项"
            )));
        }
        let child: Option<Option<i64>> =
            sqlx::query_scalar("SELECT parent_id FROM job WHERE id = ?")
                .bind(cid)
                .fetch_optional(&mut *conn)
                .await
                .api_err()?;
        if child.is_none() {
            return Err(ApiError::bad_request(format!("子任务 #{cid} 不存在")));
        }
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job WHERE parent_id = ?")
            .bind(cid)
            .fetch_one(&mut *conn)
            .await
            .api_err()?;
        if n > 0 {
            return Err(ApiError::bad_request(format!(
                "任务 #{cid} 自己是一个总任务，不能再挂到别的总任务下面"
            )));
        }
    }
    // 全部校验通过后才执行变更；仍按旧语义「整体替换」该父任务的子任务集合。
    sqlx::query("UPDATE job SET parent_id = NULL WHERE parent_id = ?")
        .bind(parent)
        .execute(&mut *conn)
        .await
        .api_err()?;
    for &cid in ids {
        let res = sqlx::query("UPDATE job SET parent_id = ?, updated_at = ? WHERE id = ?")
            .bind(parent)
            .bind(now())
            .bind(cid)
            .execute(&mut *conn)
            .await
            .api_err()?;
        if res.rows_affected() != 1 {
            return Err(ApiError::bad_request(format!("子任务 #{cid} 不存在")));
        }
    }
    Ok(())
}

/// 建一个「总任务」：它自己不搬数据（tables 为空、cron 为空），
/// 只是把若干子任务收在一起，便于统管（一起启停、一键全部运行）。
async fn create_group(
    State(st): State<AppState>,
    Json(inp): Json<GroupIn>,
) -> ApiResult<Json<JobOut>> {
    let name = inp.name.trim();
    if name.is_empty() {
        return Err(ApiError::bad_request("总任务要有名字"));
    }
    // 不在这里静默过滤 <=0：非法 ID 交给 assign_children 统一报 400（复审 P2）。
    let ids: Vec<i64> = inp.ids;
    let mut tx = st.db.begin().await.api_err()?;
    // 连接信息继承第一个子任务，保证编辑页/建表语句这些按钮点开不会因为空值报错
    let (src, dst, tdb) = if let Some(fid) = ids.first().copied() {
        let r =
            sqlx::query("SELECT source_conn_id, target_conn_id, target_db FROM job WHERE id = ?")
                .bind(fid)
                .fetch_optional(&mut *tx)
                .await
                .api_err()?
                .ok_or_else(|| ApiError::bad_request("要归组的任务不存在"))?;
        (
            r.get::<i64, _>("source_conn_id"),
            r.get::<i64, _>("target_conn_id"),
            r.get::<String, _>("target_db"),
        )
    } else {
        let d: i64 =
            sqlx::query_scalar("SELECT id FROM conn WHERE kind='doris' ORDER BY id LIMIT 1")
                .fetch_optional(&mut *tx)
                .await
                .api_err()?
                .ok_or_else(|| ApiError::bad_request("还没有 Doris 连接"))?;
        (d, d, String::new())
    };
    let ts = now();
    let res = sqlx::query(
        "INSERT INTO job (name, source_conn_id, target_conn_id, target_db, cron, enabled, parallelism, verify_rows, truncate_before, notify, created_at, updated_at) \
         VALUES (?,?,?,?,NULL,0,4,0,0,NULL,?,?)",
    )
    .bind(name)
    .bind(src)
    .bind(dst)
    .bind(&tdb)
    .bind(&ts)
    .bind(&ts)
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        if e.to_string().contains("UNIQUE") {
            ApiError::bad_request(format!("任务名「{name}」已经被占用"))
        } else {
            ApiError::internal(format!("建总任务失败：{e}"))
        }
    })?;
    let id = res.last_insert_rowid();
    assign_children(&mut tx, id, &ids).await?;
    tx.commit().await.api_err()?;
    Ok(Json(load_job(&st.db, id).await?))
}

async fn set_children(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(inp): Json<ChildrenIn>,
) -> ApiResult<Json<JobOut>> {
    let mut tx = st.db.begin().await.api_err()?;
    let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job WHERE id = ?")
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .api_err()?;
    if exists == 0 {
        return Err(ApiError::not_found("任务不存在"));
    }
    // 不在这里静默过滤 <=0：非法 ID 交给 assign_children 统一报 400（复审 P2）。
    let ids: Vec<i64> = inp.ids;
    assign_children(&mut tx, id, &ids).await?;
    tx.commit().await.api_err()?;
    Ok(Json(load_job(&st.db, id).await?))
}

#[derive(Serialize)]
pub struct PreviewOut {
    pub table: String,
    pub config: String,
}

async fn preview(
    State(st): State<AppState>,
    Json(inp): Json<JobIn>,
) -> ApiResult<Json<Vec<PreviewOut>>> {
    let src = load_cfg(&st.db, inp.source_conn_id).await?;
    let dst = load_cfg(&st.db, inp.target_conn_id).await?;
    let run_label = "preview".to_string();
    let mut out = Vec::new();
    for t in &inp.tables {
        let all = t.all_columns;
        let slicing = t.load_mode == "slice";
        let ri = RenderInput {
            job_name: inp.name.clone(),
            run_label: run_label.clone(),
            parallelism: inp.parallelism,
            src_kind: src.kind.clone(),
            src_host: src.host.clone(),
            src_port: src.port,
            src_user: src.username.clone(),
            src_password: src.password.clone(),
            src_schema: t.source_schema.clone(),
            src_table: t.source_table.clone(),
            dst_host: dst.host.clone(),
            dst_port: dst.port,
            dst_http_port: crate::meta::doris_http_port(&dst),
            dst_user: dst.username.clone(),
            dst_password: dst.password.clone(),
            dst_db: inp.target_db.clone(),
            dst_table: t.target_table.clone(),
            columns: t.columns.clone(),
            where_condition: t.where_condition.clone(),
            all_columns: all,
            create_table: t.create_table,
            slice_column: if slicing {
                t.slice_column.clone()
            } else {
                None
            },
            slice_days: t.slice_days,
            extra_cols: t.extra_cols.clone(),
        };
        out.push(PreviewOut {
            table: t.target_table.clone(),
            config: conf::render(&ri),
        });
    }
    Ok(Json(out))
}

#[derive(Serialize)]
pub struct DdlOut {
    pub table: String,
    pub ddl: String,
    pub notes: Vec<String>,
}

/// 一张表的元数据：字段清单 + 主键
type TableMeta = (Vec<crate::meta::ColumnInfo>, Vec<String>);

/// 给设计器里“还没保存”的任务生成建表语句
pub(crate) async fn ddl_preview(
    State(st): State<AppState>,
    Json(inp): Json<JobIn>,
) -> ApiResult<Json<Vec<DdlOut>>> {
    let src = load_cfg(&st.db, inp.source_conn_id).await?;
    // 每张表的元数据读取互相独立，串行做 10 张表要 3 秒；这里并发跑，单表约 150ms
    let mut set: tokio::task::JoinSet<(usize, Result<TableMeta, String>)> =
        tokio::task::JoinSet::new();
    for (i, t) in inp.tables.iter().enumerate() {
        let src = src.clone();
        let schema = t.source_schema.clone();
        let table = t.source_table.clone();
        set.spawn(async move {
            let cols = match crate::meta::columns(&src, &schema, &table).await {
                Ok(c) => c,
                Err(e) => return (i, Err(format!("读取 {schema}.{table} 字段失败: {e:#}"))),
            };
            // meta::columns 已经把主键标在 key 上（HANA 走 columns_with_pk），
            // 只有拿不到时才回退再查一次
            let mut pk: Vec<String> = cols
                .iter()
                .filter(|c| c.key == Some(true))
                .map(|c| c.name.clone())
                .collect();
            if pk.is_empty() {
                pk = crate::meta::primary_key(&src, &schema, &table)
                    .await
                    .unwrap_or_default();
            }
            (i, Ok((cols, pk)))
        });
    }
    let mut loaded: Vec<Option<(Vec<crate::meta::ColumnInfo>, Vec<String>)>> =
        (0..inp.tables.len()).map(|_| None).collect();
    let mut failure: Option<String> = None;
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok((i, Ok(v))) => loaded[i] = Some(v),
            Ok((_, Err(e))) => failure = Some(e),
            Err(e) => failure = Some(format!("元数据读取任务失败: {e}")),
        }
    }
    if let Some(e) = failure {
        return Err(ApiError::bad_request(e));
    }
    let mut out = Vec::new();
    for (t, data) in inp.tables.iter().zip(loaded) {
        let Some((cols, pk)) = data else { continue };
        // 只保留用户勾选的字段（全选时就是全部）
        let picked: Vec<crate::meta::ColumnInfo> = if t.all_columns || t.columns.is_empty() {
            cols
        } else {
            let mut picked = Vec::new();
            for mapping in &t.columns {
                let source = cols
                    .iter()
                    .find(|c| c.name.eq_ignore_ascii_case(&mapping.src));
                if let Some(source) = source {
                    let mut target = source.clone();
                    target.name = mapping.dst.clone();
                    picked.push(target);
                }
            }
            picked
        };
        // 派生列也要出现在预览的建表语句里，否则人按预览手工建表会缺列
        let mut picked = picked;
        let mut pos = picked.len() as i32 + 1;
        for e in &t.extra_cols {
            let name = e.name.trim();
            if name.is_empty() {
                continue;
            }
            picked.push(crate::meta::ColumnInfo {
                name: name.to_string(),
                data_type: "VARCHAR".into(),
                nullable: false,
                position: pos,
                length: Some(16),
                scale: None,
                key: None,
                comment: Some("DATA2X 派生列".into()),
            });
            pos += 1;
        }
        let mapped_keys: Vec<String> = pk
            .iter()
            .map(|key| {
                t.columns
                    .iter()
                    .find(|mapping| mapping.src.eq_ignore_ascii_case(key))
                    .map(|mapping| mapping.dst.clone())
                    .unwrap_or_else(|| key.clone())
            })
            .collect();
        let (ddl, notes) = crate::ddl::build(&crate::ddl::DdlInput {
            src_kind: &src.kind,
            target_db: &inp.target_db,
            target_table: &t.target_table,
            columns: &picked,
            key_columns: &mapped_keys,
            buckets: 8,
        });
        out.push(DdlOut {
            table: t.target_table.clone(),
            ddl,
            notes,
        });
    }
    Ok(Json(out))
}

/// 给已保存的任务生成建表语句
pub(crate) async fn ddl_for_job(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<Vec<DdlOut>>> {
    let job = load_job(&st.db, id).await?;
    let inp = JobIn {
        name: job.name,
        source_conn_id: job.source_conn_id,
        target_conn_id: job.target_conn_id,
        target_db: job.target_db,
        cron: job.cron,
        enabled: job.enabled,
        parallelism: job.parallelism,
        verify_rows: job.verify_rows,
        truncate_before: job.truncate_before,
        notify: job.notify,
        sla_minutes: job.sla_minutes as i32,
        alert_after_fails: job.alert_after_fails as i32,
        tables: job.tables,
    };
    ddl_preview(State(st), Json(inp)).await
}

/// 手动触发一次运行
#[derive(Deserialize, Default)]
pub struct RunBody {
    /// WHERE 里 :name 的取值：{"docs": ["A","B"]} 或 {"docs": "A"}
    #[serde(default)]
    pub params: Option<serde_json::Value>,
    /// 只跑这几张表（job_table.id）；补数脚本按单表重跑窗口任务时用
    #[serde(default)]
    pub tables: Option<Vec<i64>>,
    /// 资源队列优先级：0 普通，100 维护/补数（维护窗口内也放行）
    #[serde(default)]
    pub priority: Option<i64>,
}

/// 立刻跑一次。带 params 时用它渲染 WHERE 里的 :name（变更队列就是这么触发的）。
pub(crate) async fn run_now(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    body: Bytes,
) -> ApiResult<Json<serde_json::Value>> {
    let kids: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job WHERE parent_id = ?")
        .bind(id)
        .fetch_one(&st.db)
        .await
        .api_err()?;
    if kids > 0 {
        return match crate::engine::remote::start_group(&st, id, "manual").await {
            Ok(n) => Ok(Json(serde_json::json!({
                "ok": true, "group": true, "children": n
            }))),
            Err(e) => Err(ApiError::bad_request(format!("{e:#}"))),
        };
    }
    // 请求体可选：脚本 / 页面点「运行」常常不带 body，空 body 是合法的（等价于不带参数）。
    // 2026-11-24 之前这里是 Option<Json<RunBody>>，空 body 被 axum 判成
    // 400「Failed to parse the request body as JSON: EOF while parsing a value at line 1 column 0」，
    // 把真正的原因（「没有可运行的表」「排队中…」）盖掉了——用户只看到一行 HTTP 400。
    let rb: Option<RunBody> = if body.is_empty() {
        None
    } else {
        Some(serde_json::from_slice(&body).map_err(|e| {
            ApiError::bad_request(format!(
                "请求体不是合法 JSON：{e}（不带参数时可以不传 body）"
            ))
        })?)
    };
    let (params, tables, priority) = match rb {
        Some(b) => (
            b.params
                .map(|v| crate::engine::params::from_json(&v))
                .filter(|p| !p.is_empty()),
            b.tables,
            b.priority.unwrap_or(0).clamp(0, 1000),
        ),
        None => (None, None, 0),
    };
    let retry_params = params.clone();
    let retry_tables = tables.clone();
    match crate::engine::remote::start_sync_priority(&st, id, "manual", tables, params, priority)
        .await
    {
        Ok(run_id) => Ok(Json(serde_json::json!({ "ok": true, "run_id": run_id }))),
        // 上一次刚跑完的那一瞬间还会有个尾巴：状态已经 SUCCEEDED，
        // 内存里的「在跑」标记晚一步才清。这里等它清干净再重试一次，
        // 免得界面 / 脚本 / 变更队列在同一秒里再点一次就被拒。
        // BE-04：按结构化错误（job_active）分支，wait_idle 查共享 DB + 本进程标记。
        // CR-002：只有 existing 为 RUNNING（刚结束的尾部竞态）才做 ≤5s 短等待并重试；
        // PENDING（可能排队数小时）直接返回 409 + existing_run_id，不阻塞 HTTP 请求。
        Err(e) if crate::engine::queue::is_job_active(&e) => {
            let se = crate::engine::queue::start_error(&e);
            let existing = se.and_then(|s| s.existing_run_id).unwrap_or(0);
            let status = se.and_then(|s| s.existing_status.as_deref()).unwrap_or("");
            if status != "RUNNING" {
                return Err(crate::engine::queue::start_error_to_api(e));
            }
            crate::engine::runner::wait_idle_for(
                &st,
                existing,
                id,
                std::time::Duration::from_secs(5),
            )
            .await;
            // 重试一次：若原 RUNNING 仍未结束（长任务）或已有新活动运行，会立即再拿到
            // 结构化 job_active（新鲜的 existing_run_id），映射为 409；不再进行等待。
            match crate::engine::remote::start_sync_priority(
                &st,
                id,
                "manual",
                retry_tables,
                retry_params,
                priority,
            )
            .await
            {
                Ok(run_id) => Ok(Json(serde_json::json!({ "ok": true, "run_id": run_id }))),
                Err(e2) => Err(crate::engine::queue::start_error_to_api(e2)),
            }
        }
        Err(e) => Err(crate::engine::queue::start_error_to_api(e)),
    }
}

#[derive(serde::Deserialize)]
pub struct EnabledIn {
    pub enabled: bool,
}

/// 单个任务启停（2026-11-17 加）。
///
/// 之前只能进编辑页改 `enabled`，列表上（尤其是总任务卡片里的子任务）没有按钮，
/// 想单独停掉「兜底·BSEG」这种必须开编辑页保存一次——用户反馈后补的这个端点。
/// 总任务调用时连带子任务一起改，行为和保存总任务一致。
pub(crate) async fn set_enabled(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(inp): Json<EnabledIn>,
) -> ApiResult<Json<serde_json::Value>> {
    let ts = now();
    let mut tx = st.db.begin().await.api_err()?;
    let n = sqlx::query("UPDATE job SET enabled = ?, updated_at = ? WHERE id = ?")
        .bind(inp.enabled as i64)
        .bind(&ts)
        .bind(id)
        .execute(&mut *tx)
        .await
        .api_err()?;
    if n.rows_affected() == 0 {
        return Err(crate::error::ApiError::not_found("任务不存在"));
    }
    let kids = sqlx::query("UPDATE job SET enabled = ?, updated_at = ? WHERE parent_id = ?")
        .bind(inp.enabled as i64)
        .bind(&ts)
        .bind(id)
        .execute(&mut *tx)
        .await
        .api_err()?;
    tx.commit().await.api_err()?;
    Ok(Json(serde_json::json!({
        "ok": true,
        "enabled": inp.enabled,
        "children": kids.rows_affected(),
    })))
}

#[derive(Debug, Deserialize)]
pub struct ColumnMapIn {
    pub source_conn_id: i64,
    pub source_schema: String,
    pub source_table: String,
}

#[derive(Serialize)]
pub struct ColumnMapRow {
    pub name: String,
    pub source_type: String,
    pub doris_type: String,
    pub nullable: bool,
    pub key: bool,
    pub comment: Option<String>,
}

#[derive(Serialize)]
pub struct ColumnMapOut {
    pub columns: Vec<ColumnMapRow>,
    pub key_columns: Vec<String>,
}

/// 设计器里「自动建表」时给字段勾选器用的类型映射预览。
///
/// 一张表的列清单 + 每列的「源类型 → Doris 类型」+ 主键。主键决定建表走 Unique 还是
/// Duplicate 模型，所以字段勾选界面必须能同时看到它，不能只列字段名。
pub(crate) async fn column_map(
    State(st): State<AppState>,
    Json(inp): Json<ColumnMapIn>,
) -> ApiResult<Json<ColumnMapOut>> {
    let cfg = load_cfg(&st.db, inp.source_conn_id).await?;
    let cols = crate::meta::columns(&cfg, &inp.source_schema, &inp.source_table)
        .await
        .map_err(|e| {
            ApiError::bad_request(format!(
                "读取 {}.{} 字段失败: {e:#}",
                inp.source_schema, inp.source_table
            ))
        })?;
    let mut key_columns: Vec<String> = cols
        .iter()
        .filter(|c| c.key == Some(true))
        .map(|c| c.name.clone())
        .collect();
    if key_columns.is_empty() {
        key_columns = crate::meta::primary_key(&cfg, &inp.source_schema, &inp.source_table)
            .await
            .unwrap_or_default();
    }
    let columns = cols
        .into_iter()
        .map(|c| ColumnMapRow {
            doris_type: crate::ddl::doris_type_for(&c, &cfg.kind),
            key: key_columns.contains(&c.name),
            name: c.name,
            source_type: c.data_type,
            nullable: c.nullable,
            comment: c.comment,
        })
        .collect();
    Ok(Json(ColumnMapOut {
        columns,
        key_columns,
    }))
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/jobs", get(list_http).post(create))
        .route("/api/jobs/preview", post(preview))
        .route("/api/jobs/column-map", post(column_map))
        .route("/api/jobs/{id}", get(get_one).put(update).delete(remove))
        .route("/api/jobs/{id}/run", post(run_now))
        .route("/api/jobs/{id}/children", axum::routing::put(set_children))
        .route("/api/jobs/{id}/enabled", axum::routing::put(set_enabled))
        .route(
            "/api/jobs/groups",
            get(crate::api::jobs_groups::list_groups).post(create_group),
        )
        .route("/api/jobs/{id}/ddl", get(ddl_for_job))
        .route("/api/jobs/ddl", post(ddl_preview))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use sqlx::SqlitePool;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static DB_SEQ: AtomicU64 = AtomicU64::new(0);

    fn test_settings() -> crate::state::Settings {
        crate::state::Settings {
            engine: "native".into(),
            st_url: "http://127.0.0.1:1".into(),
            work_dir: "data/_testtmp/jobs-tx-none".into(),
            retries: 0,
            poll_ms: 1000,
            webhook: None,
            webhook_kind: "dingtalk".into(),
            webhook_on: "fail".into(),
            max_runs: 1,
            role: "all".into(),
            internal_token: "jobs-tx-test-token".into(),
            executor_url: None,
            notify_url: None,
            deps: vec![],
            auth_on: false,
            session_hours: 1,
        }
    }

    /// 临时 SQLite + 最小 AppState：只插两条连接（id=1 hana 源、id=2 doris 目标），不碰用户 data2x.db。
    async fn test_state(tag: &str) -> (AppState, PathBuf) {
        let n = DB_SEQ.fetch_add(1, Ordering::SeqCst);
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../data/_testtmp/jobs-tx");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join(format!(
            "data2x-jobs-tx-{}-{}-{}.db",
            std::process::id(),
            tag,
            n
        ));
        let _ = std::fs::remove_file(&path);
        let db = crate::db::open(path.to_str().expect("临时库路径须为 UTF-8"))
            .await
            .expect("打开临时 SQLite 失败");
        let ts = now();
        for (name, kind, database) in [
            (format!("jobs-tx-src-{n}"), "hana", Option::<&str>::None),
            (format!("jobs-tx-dst-{n}"), "doris", Some("dwd")),
        ] {
            sqlx::query(
                "INSERT INTO conn (name, kind, host, port, database, username, password, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
            )
            .bind(&name)
            .bind(kind)
            .bind("127.0.0.1")
            .bind(30015i64)
            .bind(database)
            .bind("tester")
            .bind("")
            .bind(&ts)
            .bind(&ts)
            .execute(&db)
            .await
            .expect("插入测试连接失败");
        }
        let state = AppState {
            db,
            st: crate::engine::seatunnel::StClient::new("http://127.0.0.1:1"),
            native: std::sync::Arc::new(crate::engine::native::Hub::new()),
            running: Default::default(),
            sem: std::sync::Arc::new(tokio::sync::Semaphore::new(1)),
            gate: std::sync::Arc::new(crate::engine::resource::Gate::new()),
            limiter: std::sync::Arc::new(crate::engine::ratelimit::Limiter::default()),
            cfg: std::sync::Arc::new(test_settings()),
        };
        (state, path)
    }

    async fn cleanup(st: &AppState, path: PathBuf) {
        st.db.close().await;
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
    }

    fn mapped(src: &str, dst: &str) -> MappedColumn {
        MappedColumn {
            src: src.into(),
            dst: dst.into(),
            data_type: None,
        }
    }

    fn table(schema: &str, source: &str, target: &str) -> JobTable {
        JobTable {
            id: 0,
            source_schema: schema.into(),
            source_table: source.into(),
            target_table: target.into(),
            columns: vec![mapped("MANDT", "MANDT"), mapped("VBELN", "VBELN")],
            all_columns: false,
            create_table: false,
            where_condition: None,
            load_mode: "full".into(),
            slice_column: None,
            slice_days: 2,
            delete_before: None,
            link_table: None,
            link_col: None,
            link_self: None,
            extra_cols: vec![],
        }
    }

    fn job_in(name: &str, tables: Vec<JobTable>) -> JobIn {
        JobIn {
            name: name.into(),
            source_conn_id: 1,
            target_conn_id: 2,
            target_db: "dwd".into(),
            cron: None,
            enabled: false,
            parallelism: 4,
            verify_rows: false,
            truncate_before: false,
            notify: None,
            sla_minutes: 0,
            alert_after_fails: 3,
            tables,
        }
    }

    async fn create_ok(st: &AppState, inp: JobIn) -> JobOut {
        create(State(st.clone()), Json(inp))
            .await
            .expect("create 应成功")
            .0
    }

    async fn update_res(st: &AppState, id: i64, inp: JobIn) -> ApiResult<JobOut> {
        update(State(st.clone()), Path(id), Json(inp))
            .await
            .map(|j| j.0)
    }

    async fn job_snapshot(db: &SqlitePool, id: i64) -> Option<serde_json::Value> {
        let r = sqlx::query("SELECT * FROM job WHERE id = ?")
            .bind(id)
            .fetch_optional(db)
            .await
            .expect("读 job 快照失败")?;
        Some(serde_json::json!({
            "id": r.get::<i64, _>("id"),
            "name": r.get::<String, _>("name"),
            "source_conn_id": r.get::<i64, _>("source_conn_id"),
            "target_conn_id": r.get::<i64, _>("target_conn_id"),
            "target_db": r.get::<String, _>("target_db"),
            "cron": r.get::<Option<String>, _>("cron"),
            "enabled": r.get::<i64, _>("enabled"),
            "parallelism": r.get::<i64, _>("parallelism"),
            "verify_rows": r.get::<i64, _>("verify_rows"),
            "truncate_before": r.get::<i64, _>("truncate_before"),
            "notify": r.get::<Option<String>, _>("notify"),
            "sla_minutes": r.get::<Option<i64>, _>("sla_minutes"),
            "alert_after_fails": r.get::<Option<i64>, _>("alert_after_fails"),
            "parent_id": r.get::<Option<i64>, _>("parent_id"),
            "created_at": r.get::<String, _>("created_at"),
            "updated_at": r.get::<String, _>("updated_at"),
        }))
    }

    async fn tables_snapshot(db: &SqlitePool, job_id: i64) -> Vec<serde_json::Value> {
        let rows = sqlx::query("SELECT * FROM job_table WHERE job_id = ? ORDER BY id")
            .bind(job_id)
            .fetch_all(db)
            .await
            .expect("读 job_table 快照失败");
        rows.iter()
            .map(|r| {
                serde_json::json!({
                    "id": r.get::<i64, _>("id"),
                    "job_id": r.get::<i64, _>("job_id"),
                    "source_schema": r.get::<String, _>("source_schema"),
                    "source_table": r.get::<String, _>("source_table"),
                    "target_table": r.get::<String, _>("target_table"),
                    "columns": r.get::<Option<String>, _>("columns"),
                    "all_columns": r.get::<Option<i64>, _>("all_columns"),
                    "create_table": r.get::<Option<i64>, _>("create_table"),
                    "where_condition": r.get::<Option<String>, _>("where_condition"),
                    "load_mode": r.get::<String, _>("load_mode"),
                    "slice_column": r.get::<Option<String>, _>("slice_column"),
                    "slice_days": r.get::<i64, _>("slice_days"),
                    "delete_before": r.get::<i64, _>("delete_before"),
                    "link_table": r.get::<Option<String>, _>("link_table"),
                    "link_col": r.get::<Option<String>, _>("link_col"),
                    "link_self": r.get::<Option<String>, _>("link_self"),
                    "extra_cols": r.get::<Option<String>, _>("extra_cols"),
                    "created_at": r.get::<String, _>("created_at"),
                    "updated_at": r.get::<String, _>("updated_at"),
                })
            })
            .collect()
    }

    #[tokio::test]
    async fn create_persists_job_and_all_tables_in_one_transaction() {
        let (st, path) = test_state("create").await;
        let mut a = table("SAPHANADB", "VBAK", "dwd_vbak");
        a.delete_before = Some(true);
        a.extra_cols = vec![crate::engine::conf::ExtraCol {
            name: "GJAHR".into(),
            expr: "SUBSTR(ERDAT,1,4)".into(),
        }];
        let mut b = table("SAPHANADB", "/BIC/ZTAB", "dwd_ztab");
        b.columns.clear();
        b.all_columns = true;
        b.link_table = Some("VBAK".into());
        b.link_col = Some("VBELN".into());
        b.link_self = Some("VBELN".into());
        let out = create_ok(&st, job_in("job-create", vec![a, b])).await;
        assert_eq!(out.name, "job-create");
        assert_eq!(out.tables.len(), 2);
        assert_eq!(out.tables[0].delete_before, Some(true));
        assert_eq!(out.tables[0].extra_cols.len(), 1);
        assert_eq!(out.tables[1].source_table, "/BIC/ZTAB");
        assert_eq!(out.tables[1].link_table.as_deref(), Some("VBAK"));
        assert_eq!(out.tables[1].link_self.as_deref(), Some("VBELN"));
        assert_eq!(out.tables[1].delete_before, Some(false));
        let jobs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job")
            .fetch_one(&st.db)
            .await
            .unwrap();
        let tables_n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job_table WHERE job_id = ?")
            .bind(out.id)
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!((jobs, tables_n), (1, 2));
        cleanup(&st, path).await;
    }

    #[tokio::test]
    async fn create_rejects_late_invalid_extra_col_without_orphan_job() {
        let (st, path) = test_state("create-invalid").await;
        let mut bad = table("SAPHANADB", "BSEG", "dwd_bseg");
        bad.extra_cols = vec![crate::engine::conf::ExtraCol {
            name: "BAD".into(),
            expr: "1; DROP TABLE job".into(),
        }];
        let err = create(
            State(st.clone()),
            Json(job_in(
                "job-bad-create",
                vec![table("SAPHANADB", "VBAK", "dwd_vbak"), bad],
            )),
        )
        .await
        .expect_err("非法派生列应 400");
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert!(err.message.contains("派生列"), "{}", err.message);
        let jobs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job")
            .fetch_one(&st.db)
            .await
            .unwrap();
        let tables_n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job_table")
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!((jobs, tables_n), (0, 0), "校验失败不能残留主任务");
        cleanup(&st, path).await;
    }

    #[tokio::test]
    async fn create_rolls_back_job_when_a_child_insert_fails() {
        let (st, path) = test_state("create-rollback").await;
        sqlx::raw_sql(
            "CREATE TRIGGER fail_job_table_insert BEFORE INSERT ON job_table WHEN NEW.source_table = 'BSEG' \
             BEGIN SELECT RAISE(ABORT, 'simulated child insert failure'); END;",
        )
        .execute(&st.db)
        .await
        .unwrap();
        let err = create(
            State(st.clone()),
            Json(job_in(
                "job-create-rollback",
                vec![
                    table("SAPHANADB", "VBAK", "dwd_vbak"),
                    table("SAPHANADB", "BSEG", "dwd_bseg"),
                ],
            )),
        )
        .await
        .expect_err("子表插入失败应报错");
        assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
        let jobs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job")
            .fetch_one(&st.db)
            .await
            .unwrap();
        let tables_n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job_table")
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!((jobs, tables_n), (0, 0), "子表失败后主任务必须回滚");
        cleanup(&st, path).await;
    }

    #[tokio::test]
    async fn update_replaces_tables_and_preserves_legacy_delete_before() {
        let (st, path) = test_state("delete-before").await;
        let mut a = table("SAPHANADB", "VBAK", "dwd_vbak");
        a.delete_before = Some(true);
        let mut b = table("SAPHANADB", "BSEG", "dwd_bseg");
        b.delete_before = Some(true);
        let mut gone = table("SAPHANADB", "LIKP", "dwd_likp");
        gone.delete_before = Some(true);
        let created = create_ok(&st, job_in("job-db", vec![a, b, gone])).await;
        assert!(created.tables.iter().all(|t| t.delete_before == Some(true)));
        // A 未传→沿用旧 true；B 显式 false→覆盖；新表 D 未传→默认 false；旧 C 被整体替换
        let a2 = table("SAPHANADB", "VBAK", "dwd_vbak");
        let mut b2 = table("SAPHANADB", "BSEG", "dwd_bseg");
        b2.delete_before = Some(false);
        let d2 = table("SAPHANADB", "MARA", "dwd_mara");
        let mut inp = job_in("job-db-renamed", vec![a2, b2, d2]);
        inp.enabled = true;
        let updated = update_res(&st, created.id, inp)
            .await
            .expect("update 应成功");
        assert_eq!(updated.name, "job-db-renamed");
        assert!(updated.enabled);
        let flags: Vec<(String, bool)> = updated
            .tables
            .iter()
            .map(|t| (t.target_table.clone(), t.delete_before.unwrap()))
            .collect();
        assert_eq!(
            flags,
            vec![
                ("dwd_vbak".to_string(), true),
                ("dwd_bseg".to_string(), false),
                ("dwd_mara".to_string(), false),
            ]
        );
        // 显式 true 覆盖旧 false 也要生效
        let a3 = table("SAPHANADB", "VBAK", "dwd_vbak");
        let mut b3 = table("SAPHANADB", "BSEG", "dwd_bseg");
        b3.delete_before = Some(true);
        let updated2 = update_res(&st, created.id, job_in("job-db-renamed", vec![a3, b3]))
            .await
            .expect("第二次 update 应成功");
        let flags2: Vec<(String, bool)> = updated2
            .tables
            .iter()
            .map(|t| (t.target_table.clone(), t.delete_before.unwrap()))
            .collect();
        assert_eq!(
            flags2,
            vec![
                ("dwd_vbak".to_string(), true),
                ("dwd_bseg".to_string(), true),
            ],
            "显式 delete_before=true 应覆盖旧 false；缺席的 A 仍沿用旧 true"
        );
        assert_eq!(updated2.tables.len(), 2, "旧 LIKP 应被整体替换掉");
        cleanup(&st, path).await;
    }

    #[tokio::test]
    async fn update_late_invalid_extra_col_leaves_job_and_tables_untouched() {
        let (st, path) = test_state("update-invalid").await;
        let created = create_ok(
            &st,
            job_in(
                "job-u",
                vec![
                    table("SAPHANADB", "VBAK", "dwd_vbak"),
                    table("SAPHANADB", "BSEG", "dwd_bseg"),
                ],
            ),
        )
        .await;
        let job_before = job_snapshot(&st.db, created.id).await;
        let tables_before = tables_snapshot(&st.db, created.id).await;
        let mut first = table("SAPHANADB", "VBAK", "dwd_vbak2");
        first.delete_before = Some(true);
        let mut second = table("SAPHANADB", "BSEG", "dwd_bseg");
        second.extra_cols = vec![crate::engine::conf::ExtraCol {
            name: "BAD".into(),
            expr: "1; DROP TABLE job".into(),
        }];
        let mut inp = job_in("job-u-changed", vec![first, second]);
        inp.enabled = true;
        let err = update_res(&st, created.id, inp)
            .await
            .expect_err("后段非法派生列应失败");
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert_eq!(job_snapshot(&st.db, created.id).await, job_before);
        assert_eq!(tables_snapshot(&st.db, created.id).await, tables_before);
        let jobs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job")
            .fetch_one(&st.db)
            .await
            .unwrap();
        let tables_n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job_table")
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!((jobs, tables_n), (1, 2));
        cleanup(&st, path).await;
    }

    #[tokio::test]
    async fn update_rolls_back_main_and_old_tables_when_new_table_insert_fails() {
        let (st, path) = test_state("update-rollback").await;
        let created = create_ok(
            &st,
            job_in(
                "job-r",
                vec![
                    table("SAPHANADB", "VBAK", "dwd_vbak"),
                    table("SAPHANADB", "BSEG", "dwd_bseg"),
                ],
            ),
        )
        .await;
        let job_before = job_snapshot(&st.db, created.id).await;
        let tables_before = tables_snapshot(&st.db, created.id).await;
        sqlx::raw_sql(
            "CREATE TRIGGER fail_job_table_insert BEFORE INSERT ON job_table WHEN NEW.source_table = 'LIKP' \
             BEGIN SELECT RAISE(ABORT, 'simulated child insert failure'); END;",
        )
        .execute(&st.db)
        .await
        .unwrap();
        let new_a = table("SAPHANADB", "VBAK2", "dwd_vbak2");
        let bad = table("SAPHANADB", "LIKP", "dwd_likp");
        let mut inp = job_in("job-r-changed", vec![new_a, bad]);
        inp.enabled = true;
        let err = update_res(&st, created.id, inp)
            .await
            .expect_err("子表插入失败应报错");
        assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(job_snapshot(&st.db, created.id).await, job_before);
        assert_eq!(tables_snapshot(&st.db, created.id).await, tables_before);
        cleanup(&st, path).await;
    }

    #[test]
    fn validate_tables_enforces_link_completeness_and_references() {
        let base = || vec![table("SAPHANADB", "VBAK", "dwd_vbak")];
        // 缺 link_col（空白视同没填）
        let mut child = table("SAPHANADB", "VBAP", "dwd_vbap");
        child.link_table = Some("VBAK".into());
        child.link_col = Some("   ".into());
        child.link_self = Some("VBELN".into());
        let mut tables = base();
        tables.push(child);
        let err = validate_tables(&tables).expect_err("缺 link_col 应 400");
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert!(
            err.message.contains("link_col"),
            "缺字段要指明 link_col：{}",
            err.message
        );
        // 缺 link_table / link_self
        let mut child = table("SAPHANADB", "VBAP", "dwd_vbap");
        child.link_col = Some("VBELN".into());
        let mut tables = base();
        tables.push(child);
        let err = validate_tables(&tables).expect_err("缺两项应 400");
        assert!(
            err.message.contains("link_table") && err.message.contains("link_self"),
            "应列出缺少的两个字段：{}",
            err.message
        );
        // link_table 不在本任务
        let mut child = table("SAPHANADB", "VBAP", "dwd_vbap");
        child.link_table = Some("NOPE".into());
        child.link_col = Some("VBELN".into());
        child.link_self = Some("VBELN".into());
        let mut tables = base();
        tables.push(child);
        let err = validate_tables(&tables).expect_err("link_table 不在任务内应 400");
        assert!(err.message.contains("不在本任务"), "{}", err.message);
        // 自引用
        let mut selfref = table("SAPHANADB", "VBAK", "dwd_vbak");
        selfref.link_table = Some("vbak".into());
        selfref.link_col = Some("VBELN".into());
        selfref.link_self = Some("VBELN".into());
        let err = validate_tables(&[selfref]).expect_err("自引用应 400");
        assert!(err.message.contains("不能是本表自己"), "{}", err.message);
        // 非法 link_col / link_self 标识符
        let mut child = table("SAPHANADB", "VBAP", "dwd_vbap");
        child.link_table = Some("VBAK".into());
        child.link_col = Some("bad-col".into());
        child.link_self = Some("VBELN".into());
        let mut tables = base();
        tables.push(child);
        let err = validate_tables(&tables).expect_err("非法 link_col 应 400");
        assert!(err.message.contains("关联主表列名"), "{}", err.message);
        let mut child = table("SAPHANADB", "VBAP", "dwd_vbap");
        child.link_table = Some("VBAK".into());
        child.link_col = Some("VBELN".into());
        child.link_self = Some("bad self".into());
        let mut tables = base();
        tables.push(child);
        let err = validate_tables(&tables).expect_err("非法 link_self 应 400");
        assert!(err.message.contains("关联本表列名"), "{}", err.message);
        // 合法关联 + SAP 命名空间 + all_columns：link_col/link_self 不在显式 columns 也允许
        let mut parent = table("SAPHANADB", "/BIC/ZTAB", "dwd_ztab");
        parent.columns.clear();
        parent.all_columns = true;
        let mut child = table("SAPHANADB", "VBAP", "dwd_vbap");
        child.columns.clear();
        child.all_columns = true;
        child.link_table = Some("/bic/ztab".into());
        child.link_col = Some("VBELN".into());
        child.link_self = Some("VBELN".into());
        validate_tables(&[parent, child]).expect("合法关联应通过");
        // 空白三件套视为都没填
        let mut blank = table("SAPHANADB", "LIKP", "dwd_likp");
        blank.link_table = Some(" ".into());
        blank.link_col = Some("".into());
        blank.link_self = None;
        validate_tables(&[blank]).expect("空白关联字段应视同缺省");
    }

    #[test]
    fn validate_tables_enforces_names_and_duplicates() {
        // target 重复（忽略大小写）
        let a = table("SAPHANADB", "VBAK", "dwd_same");
        let b = table("SAPHANADB", "BSEG", "DWD_SAME");
        let err = validate_tables(&[a, b]).expect_err("重复目标表应 400");
        assert!(err.message.contains("重复出现"), "{}", err.message);
        // dst 重复
        let mut t = table("SAPHANADB", "VBAK", "dwd_vbak");
        t.columns = vec![mapped("MANDT", "COL"), mapped("VBELN", "col")];
        let err = validate_tables(&[t]).expect_err("重复 dst 应 400");
        assert!(err.message.contains("目标列"), "{}", err.message);
        // src 重复
        let mut t = table("SAPHANADB", "VBAK", "dwd_vbak");
        t.columns = vec![mapped("MANDT", "A"), mapped("mandt", "B")];
        let err = validate_tables(&[t]).expect_err("重复 src 应 400");
        assert!(err.message.contains("源列"), "{}", err.message);
        // 派生列重名（trim + 忽略大小写）
        let mut t = table("SAPHANADB", "VBAK", "dwd_vbak");
        t.extra_cols = vec![
            crate::engine::conf::ExtraCol {
                name: "GJAHR".into(),
                expr: "SUBSTR(ERDAT,1,4)".into(),
            },
            crate::engine::conf::ExtraCol {
                name: " gjahr ".into(),
                expr: "SUBSTR(ERDAT,1,4)".into(),
            },
        ];
        let err = validate_tables(&[t]).expect_err("重复派生列应 400");
        assert!(err.message.contains("重复定义"), "{}", err.message);
        // 派生列与映射 dst 冲突（既有 check_extra_cols 规则）
        let mut t = table("SAPHANADB", "VBAK", "dwd_vbak");
        t.extra_cols = vec![crate::engine::conf::ExtraCol {
            name: "mandt".into(),
            expr: "'X'".into(),
        }];
        let err = validate_tables(&[t]).expect_err("派生列与 dst 重名应 400");
        assert!(err.message.contains("重名"), "{}", err.message);
        // 非法目标列名（严格）/ 非法源列名（放宽规则仍拒空白）
        let mut t = table("SAPHANADB", "VBAK", "dwd_vbak");
        t.columns = vec![mapped("MANDT", "bad-name")];
        let err = validate_tables(&[t]).expect_err("非法目标列应 400");
        assert!(err.message.contains("目标列名"), "{}", err.message);
        let mut t = table("SAPHANADB", "VBAK", "dwd_vbak");
        t.columns = vec![mapped("bad name", "MANDT")];
        let err = validate_tables(&[t]).expect_err("非法源列应 400");
        assert!(err.message.contains("源列名"), "{}", err.message);
        // 非法目标表 / 源表名；SAP 允许字符通过
        let t = table("SAPHANADB", "VBAK", "bad-target");
        let err = validate_tables(&[t]).expect_err("非法目标表应 400");
        assert!(err.message.contains("目标表名"), "{}", err.message);
        let mut t = table("SAPHANADB", "VBAK", "dwd_vbak");
        t.source_table = "BAD TABLE".into();
        let err = validate_tables(&[t]).expect_err("非法源表应 400");
        assert!(err.message.contains("源表名"), "{}", err.message);
        let mut ok = table("SAPHANADB", "/BIC/ZTAB", "dwd_ztab");
        ok.columns = vec![mapped("MATNR", "MATNR")];
        validate_tables(&[ok]).expect("SAP 命名空间源表应允许");
        // target_db 规则：空保持兼容，非空须为 target 标识符
        validate_target_db("dwd").unwrap();
        validate_target_db("").unwrap();
        let err = validate_target_db("bad-db").expect_err("非法目标库应拒绝");
        assert!(err.message.contains("目标库名"), "{}", err.message);
        // 现有派生列表达式禁词保持
        let mut t = table("SAPHANADB", "VBAK", "dwd_vbak");
        t.extra_cols = vec![crate::engine::conf::ExtraCol {
            name: "X".into(),
            expr: "1;DROP".into(),
        }];
        let err = validate_tables(&[t]).expect_err("旧表达式规则应保持");
        assert!(err.message.contains("不允许的字符"), "{}", err.message);
    }

    #[tokio::test]
    async fn group_enabled_sync_and_set_enabled_rollback_are_atomic() {
        let (st, path) = test_state("enable").await;
        let c1 = create_ok(
            &st,
            job_in("child-1", vec![table("SAPHANADB", "VBAK", "dwd_vbak")]),
        )
        .await;
        let c2 = create_ok(
            &st,
            job_in("child-2", vec![table("SAPHANADB", "BSEG", "dwd_bseg")]),
        )
        .await;
        let grp = create_group(
            State(st.clone()),
            Json(GroupIn {
                name: "grp".into(),
                ids: vec![c1.id, c2.id],
            }),
        )
        .await
        .expect("create_group 应成功")
        .0;
        // update 总任务 enabled=true：主任务 + 两个子任务同事务联动
        let mut upd = job_in("grp", vec![]);
        upd.enabled = true;
        let got = update_res(&st, grp.id, upd).await.expect("update group");
        assert!(got.enabled);
        let child_enabled: Vec<i64> =
            sqlx::query_scalar("SELECT enabled FROM job WHERE parent_id = ? ORDER BY id")
                .bind(grp.id)
                .fetch_all(&st.db)
                .await
                .unwrap();
        assert_eq!(child_enabled, vec![1, 1]);
        // 让某个子任务 UPDATE enabled 失败：主任务 + 子任务的本次业务更新都必须回滚
        sqlx::raw_sql(&format!(
            "CREATE TRIGGER fail_child_enable BEFORE UPDATE OF enabled ON job WHEN NEW.id = {} \
             BEGIN SELECT RAISE(ABORT, 'simulated child enable failure'); END;",
            c2.id
        ))
        .execute(&st.db)
        .await
        .unwrap();
        let mut upd2 = job_in("grp-renamed", vec![]);
        upd2.enabled = false;
        let err = update_res(&st, grp.id, upd2)
            .await
            .expect_err("子任务更新失败时 update 应报错");
        assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
        let grp_row = load_job(&st.db, grp.id).await.unwrap();
        assert_eq!(grp_row.name, "grp", "主任务 name 必须随事务回滚");
        assert!(grp_row.enabled, "主任务 enabled 必须随事务回滚");
        let child_enabled: Vec<i64> =
            sqlx::query_scalar("SELECT enabled FROM job WHERE parent_id = ? ORDER BY id")
                .bind(grp.id)
                .fetch_all(&st.db)
                .await
                .unwrap();
        assert_eq!(child_enabled, vec![1, 1]);
        // set_enabled 同样：子任务更新失败时主任务状态不能已提交
        let err = set_enabled(
            State(st.clone()),
            Path(grp.id),
            Json(EnabledIn { enabled: false }),
        )
        .await
        .expect_err("子任务更新失败时 set_enabled 应报错");
        assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(load_job(&st.db, grp.id).await.unwrap().enabled);
        let child_enabled: Vec<i64> =
            sqlx::query_scalar("SELECT enabled FROM job WHERE parent_id = ? ORDER BY id")
                .bind(grp.id)
                .fetch_all(&st.db)
                .await
                .unwrap();
        assert_eq!(child_enabled, vec![1, 1]);
        // 去掉触发器后正常停用总任务：主任务 + 子任务全 false，children 数量正确
        sqlx::raw_sql("DROP TRIGGER fail_child_enable")
            .execute(&st.db)
            .await
            .unwrap();
        let out = set_enabled(
            State(st.clone()),
            Path(grp.id),
            Json(EnabledIn { enabled: false }),
        )
        .await
        .expect("set_enabled 应成功")
        .0;
        assert_eq!(out["enabled"].as_bool(), Some(false));
        assert_eq!(out["children"].as_u64(), Some(2));
        let all: Vec<i64> =
            sqlx::query_scalar("SELECT enabled FROM job WHERE id = ? OR parent_id = ? ORDER BY id")
                .bind(grp.id)
                .bind(grp.id)
                .fetch_all(&st.db)
                .await
                .unwrap();
        assert_eq!(all, vec![0, 0, 0]);
        // 不存在的 id 仍保持 404（既有语义）
        let err = set_enabled(
            State(st.clone()),
            Path(999_999),
            Json(EnabledIn { enabled: true }),
        )
        .await
        .expect_err("不存在的任务应 404");
        assert_eq!(err.status, StatusCode::NOT_FOUND);
        cleanup(&st, path).await;
    }

    #[tokio::test]
    async fn group_parent_changes_and_remove_are_atomic() {
        let (st, path) = test_state("group").await;
        let a = create_ok(
            &st,
            job_in("a", vec![table("SAPHANADB", "VBAK", "dwd_vbak")]),
        )
        .await;
        let b = create_ok(
            &st,
            job_in("b", vec![table("SAPHANADB", "BSEG", "dwd_bseg")]),
        )
        .await;
        let c = create_ok(
            &st,
            job_in("c", vec![table("SAPHANADB", "LIKP", "dwd_likp")]),
        )
        .await;
        // create_group 成功：A、B 归入 G1
        let g1 = create_group(
            State(st.clone()),
            Json(GroupIn {
                name: "g1".into(),
                ids: vec![a.id, b.id],
            }),
        )
        .await
        .expect("create_group g1 应成功")
        .0;
        assert_eq!(load_job(&st.db, a.id).await.unwrap().parent_id, Some(g1.id));
        // 嵌套总任务：ids 含已有子任务的 G1 → 既有 400；新组不能残留、A/B 不能脱离 G1
        let err = create_group(
            State(st.clone()),
            Json(GroupIn {
                name: "g2".into(),
                ids: vec![c.id, g1.id],
            }),
        )
        .await
        .expect_err("嵌套总任务应 400");
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert!(err.message.contains("自己是一个总任务"), "{}", err.message);
        let names: Vec<String> = sqlx::query_scalar("SELECT name FROM job ORDER BY id")
            .fetch_all(&st.db)
            .await
            .unwrap();
        assert!(!names.iter().any(|n| n == "g2"), "失败的新总任务不能残留");
        assert_eq!(load_job(&st.db, c.id).await.unwrap().parent_id, None);
        assert_eq!(load_job(&st.db, a.id).await.unwrap().parent_id, Some(g1.id));
        assert_eq!(load_job(&st.db, b.id).await.unwrap().parent_id, Some(g1.id));
        // 建 G2 含 C 作为「另一个总任务」
        let g2 = create_group(
            State(st.clone()),
            Json(GroupIn {
                name: "g2".into(),
                ids: vec![c.id],
            }),
        )
        .await
        .expect("create_group g2 应成功")
        .0;
        // 给 G2 再挂一个 D：这样把 C 抢过来之后，G2 仍是总任务（有 D 这个子任务）。
        let d = create_ok(
            &st,
            job_in("d", vec![table("SAPHANADB", "MARA", "dwd_mara")]),
        )
        .await;
        let _ = set_children(
            State(st.clone()),
            Path(g2.id),
            Json(ChildrenIn {
                ids: vec![c.id, d.id],
            }),
        )
        .await
        .expect("C、D 挂到 G2");
        // set_children 失败回滚：先拆 A/B，挂 C 成功后遇到 G2 仍是总任务而报错；旧的父子关系必须全部恢复
        let err = set_children(
            State(st.clone()),
            Path(g1.id),
            Json(ChildrenIn {
                ids: vec![c.id, g2.id],
            }),
        )
        .await
        .expect_err("set_children 嵌套应 400");
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert_eq!(load_job(&st.db, a.id).await.unwrap().parent_id, Some(g1.id));
        assert_eq!(load_job(&st.db, b.id).await.unwrap().parent_id, Some(g1.id));
        assert_eq!(load_job(&st.db, c.id).await.unwrap().parent_id, Some(g2.id));
        assert_eq!(load_job(&st.db, d.id).await.unwrap().parent_id, Some(g2.id));
        // ---- 第二轮复审 P2：非法子任务 ID 必须报错，且不得改动任何既有关系 ----
        // 先只验证「自引用」单独出现：不能靠后面的 0/-3/重复掩盖。
        let err = set_children(
            State(st.clone()),
            Path(g1.id),
            Json(ChildrenIn {
                ids: vec![a.id, g1.id],
            }),
        )
        .await
        .expect_err("自引用应 400");
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert!(err.message.contains("自己"), "{}", err.message);
        let err = set_children(
            State(st.clone()),
            Path(g1.id),
            Json(ChildrenIn {
                ids: vec![a.id, 999_999],
            }),
        )
        .await
        .expect_err("不存在的子任务应 400");
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert!(err.message.contains("999999"), "{}", err.message);
        let err = set_children(
            State(st.clone()),
            Path(g1.id),
            Json(ChildrenIn {
                ids: vec![a.id, a.id],
            }),
        )
        .await
        .expect_err("重复子任务应 400");
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert!(err.message.contains("重复"), "{}", err.message);
        for bad in [0i64, -3i64] {
            let err = set_children(
                State(st.clone()),
                Path(g1.id),
                Json(ChildrenIn {
                    ids: vec![a.id, bad],
                }),
            )
            .await
            .expect_err("非法 ID 应 400");
            assert_eq!(err.status, StatusCode::BAD_REQUEST);
            assert!(err.message.contains("不存在"), "{}", err.message);
        }
        // 父任务自己已是别人的子任务（A 挂在 G1 下）→ 不能再给 A 挂子任务。
        let err = set_children(
            State(st.clone()),
            Path(a.id),
            Json(ChildrenIn { ids: vec![c.id] }),
        )
        .await
        .expect_err("子任务不能再当父任务");
        assert_eq!(err.status, StatusCode::BAD_REQUEST, "{}", err.message);
        assert!(
            err.message.contains("其他总任务的子任务"),
            "{}",
            err.message
        );
        // 所有失败调用之后，原关系必须原封不动（校验在清空之前完成）。
        assert_eq!(load_job(&st.db, a.id).await.unwrap().parent_id, Some(g1.id));
        assert_eq!(load_job(&st.db, b.id).await.unwrap().parent_id, Some(g1.id));
        assert_eq!(load_job(&st.db, c.id).await.unwrap().parent_id, Some(g2.id));
        assert_eq!(load_job(&st.db, d.id).await.unwrap().parent_id, Some(g2.id));
        // create_group 同样不能静默吞掉非法 ID：失败后新组不能残留、旧关系不变。
        for (label, bad_ids) in [
            ("zero", vec![a.id, 0]),
            ("negative", vec![a.id, -3]),
            ("missing", vec![a.id, 999_999]),
            ("duplicate", vec![a.id, a.id]),
            ("nested-group", vec![a.id, g2.id]),
        ] {
            let err = create_group(
                State(st.clone()),
                Json(GroupIn {
                    name: format!("g-bad-{label}"),
                    ids: bad_ids,
                }),
            )
            .await
            .expect_err("create_group 非法子任务应 400");
            assert_eq!(
                err.status,
                StatusCode::BAD_REQUEST,
                "{label}: {}",
                err.message
            );
            let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job WHERE name = ?")
                .bind(format!("g-bad-{label}"))
                .fetch_one(&st.db)
                .await
                .unwrap();
            assert_eq!(left, 0, "{label}: 失败的新总任务不能残留");
        }
        assert_eq!(load_job(&st.db, a.id).await.unwrap().parent_id, Some(g1.id));
        assert_eq!(load_job(&st.db, b.id).await.unwrap().parent_id, Some(g1.id));
        assert_eq!(load_job(&st.db, c.id).await.unwrap().parent_id, Some(g2.id));
        assert_eq!(load_job(&st.db, d.id).await.unwrap().parent_id, Some(g2.id));
        // 正常整体替换：只把 C 挂到 G1；A/B 被摘出，D 留在 G2。
        let _ = set_children(
            State(st.clone()),
            Path(g1.id),
            Json(ChildrenIn { ids: vec![c.id] }),
        )
        .await
        .expect("set_children 合法替换应成功");
        assert_eq!(load_job(&st.db, c.id).await.unwrap().parent_id, Some(g1.id));
        assert_eq!(load_job(&st.db, a.id).await.unwrap().parent_id, None);
        assert_eq!(load_job(&st.db, b.id).await.unwrap().parent_id, None);
        assert_eq!(load_job(&st.db, d.id).await.unwrap().parent_id, Some(g2.id));
        // 带自有表清单的父任务 P：先挂 C，再验证 remove 的原子性
        let p = create_ok(
            &st,
            job_in("parent-p", vec![table("SAPHANADB", "MARA", "dwd_mara")]),
        )
        .await;
        let _ = set_children(
            State(st.clone()),
            Path(p.id),
            Json(ChildrenIn { ids: vec![c.id] }),
        )
        .await
        .expect("C 挂到 P");
        assert_eq!(load_job(&st.db, c.id).await.unwrap().parent_id, Some(p.id));
        let p_before = job_snapshot(&st.db, p.id).await;
        let p_tables_before = tables_snapshot(&st.db, p.id).await;
        let c_tables_before = tables_snapshot(&st.db, c.id).await;
        // remove 失败回滚：触发器让 DELETE job 失败；detach 与删 job_table 都必须回滚
        sqlx::raw_sql(&format!(
            "CREATE TRIGGER fail_job_delete BEFORE DELETE ON job WHEN OLD.id = {} \
             BEGIN SELECT RAISE(ABORT, 'simulated delete failure'); END;",
            p.id
        ))
        .execute(&st.db)
        .await
        .unwrap();
        let err = remove(State(st.clone()), Path(p.id))
            .await
            .expect_err("删除失败应报错");
        assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(job_snapshot(&st.db, p.id).await, p_before);
        assert_eq!(tables_snapshot(&st.db, p.id).await, p_tables_before);
        assert_eq!(load_job(&st.db, c.id).await.unwrap().parent_id, Some(p.id));
        // 去掉触发器后成功删除：子任务仍在且 parent_id=NULL；P 的表清单清除，子任务各自表保留
        sqlx::raw_sql("DROP TRIGGER fail_job_delete")
            .execute(&st.db)
            .await
            .unwrap();
        let out = remove(State(st.clone()), Path(p.id))
            .await
            .expect("remove 应成功")
            .0;
        assert_eq!(out["ok"].as_bool(), Some(true));
        assert!(job_snapshot(&st.db, p.id).await.is_none());
        assert!(tables_snapshot(&st.db, p.id).await.is_empty());
        assert_eq!(load_job(&st.db, c.id).await.unwrap().parent_id, None);
        assert_eq!(tables_snapshot(&st.db, c.id).await, c_tables_before);
        // 不存在 id 保持 {ok:true} 幂等
        let out = remove(State(st.clone()), Path(999_999))
            .await
            .expect("remove 不存在 id 应保持幂等")
            .0;
        assert_eq!(out["ok"].as_bool(), Some(true));
        cleanup(&st, path).await;
    }

    #[tokio::test]
    async fn fill_target_db_propagates_conn_read_errors() {
        let (st, path) = test_state("fill").await;
        let mut missing = job_in("fill-missing", vec![]);
        missing.target_db = String::new();
        missing.target_conn_id = 999_999;
        let err = fill_target_db(&st, &mut missing)
            .await
            .expect_err("连接不存在不能再被吞成留空");
        assert_eq!(err.status, StatusCode::NOT_FOUND);
        let mut inp = job_in("fill", vec![]);
        inp.target_db = String::new();
        sqlx::raw_sql("ALTER TABLE conn RENAME TO conn_bak")
            .execute(&st.db)
            .await
            .unwrap();
        let err = fill_target_db(&st, &mut inp)
            .await
            .expect_err("conn 读取失败必须上报");
        assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(inp.target_db.is_empty());
        cleanup(&st, path).await;
    }

    #[tokio::test]
    async fn run_now_propagates_group_lookup_db_error() {
        let (st, path) = test_state("runnow").await;
        let j = create_ok(
            &st,
            job_in("runnow", vec![table("SAPHANADB", "VBAK", "dwd_vbak")]),
        )
        .await;
        sqlx::raw_sql("ALTER TABLE job RENAME TO job_bak")
            .execute(&st.db)
            .await
            .unwrap();
        let err = run_now(State(st.clone()), Path(j.id), Bytes::new())
            .await
            .expect_err("总任务计数读取失败必须上报");
        assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
        cleanup(&st, path).await;
    }

    /// CR-002：目标任务已有 PENDING 运行时，手动触发必须快速返回 409 + job_active +
    /// existing_run_id，不得阻塞等待 60s。
    #[tokio::test]
    async fn cr002_run_now_pending_conflict_returns_409_without_blocking() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| std::env::set_var("DATA2X_PRECHECK", "off"));
        let (st, path) = test_state("cr002-pending").await;
        let j = create_ok(
            &st,
            job_in(
                "cr002-pending",
                vec![table("SAPHANADB", "VBAK", "dwd_vbak")],
            ),
        )
        .await;
        let ts = now();
        let old = sqlx::query_scalar::<_, i64>(
            "INSERT INTO run (job_id, trigger, status, total_tables, started_at, queued_at, priority) \
             VALUES (?, 'cron', 'PENDING', 1, ?, ?, 0) RETURNING id",
        )
        .bind(j.id)
        .bind(&ts)
        .bind(&ts)
        .fetch_one(&st.db)
        .await
        .unwrap();

        let t0 = std::time::Instant::now();
        let err = run_now(State(st.clone()), Path(j.id), Bytes::new())
            .await
            .expect_err("PENDING 应直接返回 409");
        let elapsed = t0.elapsed();
        assert_eq!(err.status, StatusCode::CONFLICT, "msg={}", err.message);
        assert_eq!(err.code.as_deref(), Some("job_active"));
        assert_eq!(err.existing_run_id, Some(old));
        assert_eq!(err.existing_status.as_deref(), Some("PENDING"));
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "PENDING 冲突不得阻塞等待（实测 {elapsed:?}）"
        );
        cleanup(&st, path).await;
    }

    /// CR-002：existing 为 RUNNING 的“刚结束尾巴”仍做 ≤5s 短等待并重试成功；
    /// RUNNING 长任务则最多等短时间后返回 409，不出现 60s 阻塞。
    #[tokio::test]
    async fn cr002_run_now_running_tail_still_retries_and_succeeds() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| std::env::set_var("DATA2X_PRECHECK", "off"));
        let (st, path) = test_state("cr002-running").await;
        let j = create_ok(
            &st,
            job_in(
                "cr002-running",
                vec![table("SAPHANADB", "VBAK", "dwd_vbak")],
            ),
        )
        .await;
        let ts = now();
        let old = sqlx::query_scalar::<_, i64>(
            "INSERT INTO run (job_id, trigger, status, total_tables, started_at, queued_at, priority) \
             VALUES (?, 'cron', 'RUNNING', 1, ?, ?, 0) RETURNING id",
        )
        .bind(j.id)
        .bind(&ts)
        .bind(&ts)
        .fetch_one(&st.db)
        .await
        .unwrap();
        let db2 = st.db.clone();
        let bg = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            sqlx::query("UPDATE run SET status='SUCCEEDED', finished_at=? WHERE id=?")
                .bind(now())
                .bind(old)
                .execute(&db2)
                .await
                .unwrap();
        });
        let t0 = std::time::Instant::now();
        let out = run_now(State(st.clone()), Path(j.id), Bytes::new())
            .await
            .expect("RUNNING 尾巴结束后应重试成功");
        let elapsed = t0.elapsed();
        bg.await.unwrap();
        let new_id = out.0["run_id"].as_i64().expect("应返回新 run_id");
        assert_ne!(new_id, old);
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "RUNNING 尾部重试应很快成功（实测 {elapsed:?}）"
        );
        let st_new: String = sqlx::query_scalar("SELECT status FROM run WHERE id = ?")
            .bind(new_id)
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!(st_new, "PENDING");
        cleanup(&st, path).await;
    }
}
