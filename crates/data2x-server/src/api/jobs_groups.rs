//! R4-JOBS-BACKEND：任务组级 Jobs cursor 分页 `GET /api/jobs/groups`。
//!
//! 语义对齐 `web/src/lib/jobsList.ts` 的 `buildJobsView`：
//! - groups（有子任务的父任务）在前，loose（无父无子）在后；
//! - `sort=default`：groups 父 id DESC，loose id DESC（旧 UI 顺序）；
//! - `sort=name`：name 按 SQLite `COLLATE NOCASE` ASC（**不是**旧 UI 的
//!   `localeCompare('zh-Hans-CN')` 拼音序），同 NOCASE 同名时 id ASC；
//! - `sort=tables`：groups 按「该组通过筛选的可见 kids 表数之和」DESC（与旧
//!   `buildJobsView` 的 `n(g)` 一致，不是父任务自身表数），loose 按自身表数
//!   DESC；随后 name NOCASE ASC、id DESC 作为稳定 tie-break（旧 UI 的 name tie
//!   是拼音序；同 NOCASE 同名时旧 UI 稳定排序保留 id DESC 原顺序）；
//! - status/source_id/mode 只作用于 kids 与 loose，不作用于组容器本身；
//! - keyword 命中父任务 `name` / `#id` / 纯 `id`（groupQHit）→ 保留该组全部
//!   通过 nonQ 的 kids；否则 kids 需 nonQ + keyword（jobSearchText 字段）；
//!   loose 需 nonQ + keyword；组仅在有可见 kid 时出现。
//!
//! Cursor token 是本端点私有的不透明格式（endpoint=`jobs-groups`，sort=
//! `default|name|tables`，order 由 sort 派生；客户端不得用旧
//! `listPagination.decodeCursor` 校验它）。`limit`/`cursor`/`pagination` 不进
//! 指纹；keyword/status/source_id/mode/sort 全部进指纹。
//!
//! 不访问 Doris；只读 SQLite。所有用户输入走绑定参数，排序片段仅来自枚举。

use crate::api::jobs::{
    self, job_out_from_row, parse_source_id, JobModeFilter, JobOut, JobStatusFilter,
};
use crate::api::pagination::{
    self, CursorToken, ListResult, PageError, PaginationMode, QueryPairs, Scalar,
};
use crate::error::{ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{RawQuery, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use sqlx::{QueryBuilder, Row, Sqlite};
use std::collections::HashMap;

const GROUPS_CURSOR_PARAMS: [&str; 8] = [
    "pagination",
    "limit",
    "cursor",
    "keyword",
    "status",
    "source_id",
    "mode",
    "sort",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GroupSort {
    Default,
    Name,
    Tables,
}

impl GroupSort {
    fn parse(raw: Option<&str>) -> ListResult<Self> {
        match raw {
            None | Some("") | Some("default") => Ok(Self::Default),
            Some("name") => Ok(Self::Name),
            Some("tables") => Ok(Self::Tables),
            Some(other) => Err(PageError::bad_request(
                "invalid_sort",
                Some("sort"),
                format!("sort 必须是 default|name|tables（收到 {other:?}）"),
            )
            .into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Name => "name",
            Self::Tables => "tables",
        }
    }

    /// 排序方向由 sort 固定；token `order` 与该值不一致 → invalid_cursor。
    fn order(self) -> &'static str {
        match self {
            Self::Name => "asc",
            Self::Default | Self::Tables => "desc",
        }
    }
}

/// 归一化后的 cursor 位置。`name`/`tables` 只对相应 sort 有意义。
#[derive(Debug, Clone)]
struct GroupCursor {
    rank: u8,
    id: i64,
    name: String,
    tables: i64,
}

#[derive(Debug, Clone)]
struct GroupsQuery {
    keyword_lower: String,
    status: JobStatusFilter,
    source_id: Option<i64>,
    mode: JobModeFilter,
    sort: GroupSort,
    limit: usize,
    fp: String,
    cursor: Option<GroupCursor>,
}

#[derive(Debug, Clone, Copy, Default)]
struct GroupStats {
    tasks: i64,
    enabled: i64,
    failed: i64,
    running: i64,
}

fn parse_group_cursor(token: &CursorToken, sort: GroupSort) -> ListResult<GroupCursor> {
    let bad = || -> crate::api::pagination::ListError {
        PageError::bad_request(
            "invalid_cursor",
            Some("cursor"),
            "cursor key 与 jobs-groups 当前排序不匹配或格式非法",
        )
        .into()
    };
    let expect_len = match sort {
        GroupSort::Default => 2,
        GroupSort::Name => 3,
        GroupSort::Tables => 4,
    };
    if token.key.len() != expect_len {
        return Err(bad());
    }
    let rank = match &token.key[0] {
        Scalar::Int(n) if (0..=1).contains(n) => *n as u8,
        _ => return Err(bad()),
    };
    match sort {
        GroupSort::Default => {
            let id = match &token.key[1] {
                Scalar::Int(n) => *n,
                _ => return Err(bad()),
            };
            Ok(GroupCursor {
                rank,
                id,
                name: String::new(),
                tables: 0,
            })
        }
        GroupSort::Name => {
            let name = match &token.key[1] {
                Scalar::Str(s) => s.clone(),
                _ => return Err(bad()),
            };
            let id = match &token.key[2] {
                Scalar::Int(n) => *n,
                _ => return Err(bad()),
            };
            Ok(GroupCursor {
                rank,
                id,
                name,
                tables: 0,
            })
        }
        GroupSort::Tables => {
            let tables = match &token.key[1] {
                Scalar::Int(n) if *n >= 0 => *n,
                _ => return Err(bad()),
            };
            let name = match &token.key[2] {
                Scalar::Str(s) => s.clone(),
                _ => return Err(bad()),
            };
            let id = match &token.key[3] {
                Scalar::Int(n) => *n,
                _ => return Err(bad()),
            };
            Ok(GroupCursor {
                rank,
                id,
                name,
                tables,
            })
        }
    }
}

fn parse_groups_query(q: &QueryPairs) -> ListResult<GroupsQuery> {
    q.validate_strict(&GROUPS_CURSOR_PARAMS)?;
    let limit = pagination::parse_limit(q)?;
    let keyword = pagination::parse_keyword(q)?;
    let status = JobStatusFilter::parse(q.get("status"))?;
    let source_id = parse_source_id(q.get("source_id"))?;
    let mode = JobModeFilter::parse(q.get("mode"))?;
    let sort = GroupSort::parse(q.get("sort"))?;
    let order = sort.order();
    let fp = pagination::jobs_groups_fingerprint(
        &keyword,
        status.as_str(),
        source_id,
        mode.as_str(),
        sort.as_str(),
        order,
    );
    let cursor = match q.get("cursor") {
        None => None,
        Some(raw) if raw.trim().is_empty() => None,
        Some(raw) => {
            let token = pagination::check_cursor(raw, "jobs-groups", sort.as_str(), order, &fp)?;
            Some(parse_group_cursor(&token, sort)?)
        }
    };
    Ok(GroupsQuery {
        keyword_lower: keyword.to_ascii_lowercase(),
        status,
        source_id,
        mode,
        sort,
        limit,
        fp,
        cursor,
    })
}

/* ------------------------------ SQL 片段（绑定参数） ------------------------------ */

/// nonQ（status/source_id/mode）谓词，作用于单个 job 别名（`k`/`j`）。每个片段以 ` AND ` 开头。
fn push_nonq(qb: &mut QueryBuilder<'_, Sqlite>, alias: &str, p: &GroupsQuery) {
    if let Some(sid) = p.source_id {
        qb.push(" AND ")
            .push(alias)
            .push(".source_conn_id = ")
            .push_bind(sid);
    }
    match p.mode {
        JobModeFilter::All => {}
        JobModeFilter::Slice => {
            qb.push(" AND EXISTS (SELECT 1 FROM job_table mt WHERE mt.job_id = ")
                .push(alias)
                .push(".id AND mt.load_mode = 'slice')");
        }
        JobModeFilter::Full => {
            qb.push(" AND NOT EXISTS (SELECT 1 FROM job_table mt WHERE mt.job_id = ")
                .push(alias)
                .push(".id AND mt.load_mode = 'slice')");
        }
    }
    match p.status {
        JobStatusFilter::All => {}
        JobStatusFilter::Enabled => {
            qb.push(" AND ").push(alias).push(".enabled = 1");
        }
        JobStatusFilter::Disabled => {
            qb.push(" AND ").push(alias).push(".enabled = 0");
        }
        JobStatusFilter::Failed => {
            qb.push(" AND (SELECT r.status FROM run r WHERE r.job_id = ")
                .push(alias)
                .push(".id ORDER BY r.id DESC LIMIT 1) = 'FAILED'");
        }
        JobStatusFilter::Running => {
            qb.push(" AND (SELECT r.status FROM run r WHERE r.job_id = ")
                .push(alias)
                .push(".id ORDER BY r.id DESC LIMIT 1) = 'RUNNING'");
        }
    }
}

/// jobSearchText 等价匹配：name / #id / id / target_db / 表 schema·source_table·target_table。
/// 全部 `instr(lower(..), kw)`；`%`/`_` 是字面量。
fn push_kw_match(qb: &mut QueryBuilder<'_, Sqlite>, alias: &str, kw: &str) {
    qb.push("(instr(lower(")
        .push(alias)
        .push(".name), ")
        .push_bind(kw.to_string())
        .push(") > 0");
    qb.push(" OR instr(CAST(")
        .push(alias)
        .push(".id AS TEXT), ")
        .push_bind(kw.to_string())
        .push(") > 0");
    qb.push(" OR instr('#' || CAST(")
        .push(alias)
        .push(".id AS TEXT), ")
        .push_bind(kw.to_string())
        .push(") > 0");
    qb.push(" OR instr(lower(")
        .push(alias)
        .push(".target_db), ")
        .push_bind(kw.to_string())
        .push(") > 0");
    qb.push(" OR EXISTS (SELECT 1 FROM job_table kt WHERE kt.job_id = ")
        .push(alias)
        .push(".id AND (");
    qb.push("instr(lower(kt.source_schema), ")
        .push_bind(kw.to_string())
        .push(") > 0");
    qb.push(" OR instr(lower(kt.source_table), ")
        .push_bind(kw.to_string())
        .push(") > 0");
    qb.push(" OR instr(lower(kt.target_table), ")
        .push_bind(kw.to_string())
        .push(") > 0)))");
}

/// 旧 `groupQHit`：只匹配父任务的 name / #id / 纯 id。
fn push_group_qhit(qb: &mut QueryBuilder<'_, Sqlite>, alias: &str, kw: &str) {
    qb.push("(instr(lower(")
        .push(alias)
        .push(".name), ")
        .push_bind(kw.to_string())
        .push(") > 0");
    qb.push(" OR instr(CAST(")
        .push(alias)
        .push(".id AS TEXT), ")
        .push_bind(kw.to_string())
        .push(") > 0");
    qb.push(" OR instr('#' || CAST(")
        .push(alias)
        .push(".id AS TEXT), ")
        .push_bind(kw.to_string())
        .push(") > 0)");
}

/// kid 可见性：nonQ(kid) AND (groupQHit(parent) OR kw(kid))；keyword 为空时只需 nonQ。
/// 以 ` AND 1=1` 开头，方便接在 `WHERE k.parent_id = g.id` 后。
fn push_kid_condition(
    qb: &mut QueryBuilder<'_, Sqlite>,
    kid_alias: &str,
    parent_alias: &str,
    p: &GroupsQuery,
) {
    qb.push(" AND 1=1");
    push_nonq(qb, kid_alias, p);
    if !p.keyword_lower.is_empty() {
        qb.push(" AND (");
        push_group_qhit(qb, parent_alias, &p.keyword_lower);
        qb.push(" OR ");
        push_kw_match(qb, kid_alias, &p.keyword_lower);
        qb.push(")");
    }
}

fn push_group_entry_branch(qb: &mut QueryBuilder<'_, Sqlite>, p: &GroupsQuery) {
    qb.push("SELECT 0 AS kind_rank, g.*, ");
    if p.sort == GroupSort::Tables {
        // 组排序值 = 可见 kids（已应用 nonQ/keyword 规则）的表数之和（旧 n(g)）。
        qb.push(
            "(SELECT COUNT(*) FROM job_table t JOIN job k ON k.id = t.job_id WHERE k.parent_id = g.id",
        );
        push_kid_condition(qb, "k", "g", p);
        qb.push(")");
    } else {
        qb.push("0");
    }
    qb.push(
        " AS sort_tables FROM job g WHERE EXISTS (SELECT 1 FROM job k WHERE k.parent_id = g.id",
    );
    push_kid_condition(qb, "k", "g", p);
    qb.push(")");
}

fn push_loose_entry_branch(qb: &mut QueryBuilder<'_, Sqlite>, p: &GroupsQuery) {
    qb.push("SELECT 1 AS kind_rank, j.*, ");
    if p.sort == GroupSort::Tables {
        qb.push("(SELECT COUNT(*) FROM job_table t WHERE t.job_id = j.id)");
    } else {
        qb.push("0");
    }
    qb.push(" AS sort_tables FROM job j WHERE j.parent_id IS NULL AND NOT EXISTS (SELECT 1 FROM job c WHERE c.parent_id = j.id)");
    qb.push(" AND 1=1");
    push_nonq(qb, "j", p);
    if !p.keyword_lower.is_empty() {
        qb.push(" AND ");
        push_kw_match(qb, "j", &p.keyword_lower);
    }
}

/// 外层 keyset 条件（`entries` 子查询列：kind_rank/id/name/sort_tables）。
fn push_group_keyset(qb: &mut QueryBuilder<'_, Sqlite>, p: &GroupsQuery, c: &GroupCursor) {
    let rank = i64::from(c.rank);
    match p.sort {
        GroupSort::Default => {
            // 排序：kind_rank ASC, id DESC。
            qb.push(" AND (kind_rank > ")
                .push_bind(rank)
                .push(" OR (kind_rank = ")
                .push_bind(rank)
                .push(" AND id < ")
                .push_bind(c.id)
                .push("))");
        }
        GroupSort::Name => {
            // 排序：kind_rank ASC, name COLLATE NOCASE ASC, id ASC。
            qb.push(" AND (kind_rank > ")
                .push_bind(rank)
                .push(" OR (kind_rank = ")
                .push_bind(rank)
                .push(" AND (name COLLATE NOCASE > ")
                .push_bind(c.name.clone())
                .push(" OR (name COLLATE NOCASE = ")
                .push_bind(c.name.clone())
                .push(" AND id > ")
                .push_bind(c.id)
                .push("))))");
        }
        GroupSort::Tables => {
            // 排序：kind_rank ASC, sort_tables DESC, name COLLATE NOCASE ASC, id DESC。
            qb.push(" AND (kind_rank > ")
                .push_bind(rank)
                .push(" OR (kind_rank = ")
                .push_bind(rank)
                .push(" AND (sort_tables < ")
                .push_bind(c.tables)
                .push(" OR (sort_tables = ")
                .push_bind(c.tables)
                .push(" AND (name COLLATE NOCASE > ")
                .push_bind(c.name.clone())
                .push(" OR (name COLLATE NOCASE = ")
                .push_bind(c.name.clone())
                .push(" AND id < ")
                .push_bind(c.id)
                .push("))))))");
        }
    }
}

fn push_group_order_by(qb: &mut QueryBuilder<'_, Sqlite>, p: &GroupsQuery) {
    match p.sort {
        GroupSort::Default => qb.push("kind_rank ASC, id DESC"),
        GroupSort::Name => qb.push("kind_rank ASC, name COLLATE NOCASE ASC, id ASC"),
        GroupSort::Tables => {
            qb.push("kind_rank ASC, sort_tables DESC, name COLLATE NOCASE ASC, id DESC")
        }
    };
}

fn encode_group_cursor(p: &GroupsQuery, rank: u8, sort_tables: i64, name: &str, id: i64) -> String {
    let key = match p.sort {
        GroupSort::Default => vec![Scalar::Int(i64::from(rank)), Scalar::Int(id)],
        GroupSort::Name => vec![
            Scalar::Int(i64::from(rank)),
            Scalar::Str(name.to_string()),
            Scalar::Int(id),
        ],
        GroupSort::Tables => vec![
            Scalar::Int(i64::from(rank)),
            Scalar::Int(sort_tables),
            Scalar::Str(name.to_string()),
            Scalar::Int(id),
        ],
    };
    let token = CursorToken {
        v: pagination::CURSOR_VERSION,
        endpoint: "jobs-groups".into(),
        sort: p.sort.as_str().into(),
        order: p.sort.order().into(),
        fp: p.fp.clone(),
        key,
    };
    pagination::encode_cursor(&token)
}

/* ---------------------------------- COUNT / stats ---------------------------------- */

async fn count_groups(db: &sqlx::SqlitePool, p: &GroupsQuery) -> ApiResult<i64> {
    let mut qb = QueryBuilder::<Sqlite>::new(
        "SELECT COUNT(*) FROM job g WHERE EXISTS (SELECT 1 FROM job k WHERE k.parent_id = g.id",
    );
    push_kid_condition(&mut qb, "k", "g", p);
    qb.push(")");
    qb.build_query_scalar::<i64>().fetch_one(db).await.api_err()
}

async fn count_loose(db: &sqlx::SqlitePool, p: &GroupsQuery) -> ApiResult<i64> {
    let mut qb = QueryBuilder::<Sqlite>::new(
        "SELECT COUNT(*) FROM job j WHERE j.parent_id IS NULL AND NOT EXISTS (SELECT 1 FROM job c WHERE c.parent_id = j.id)",
    );
    qb.push(" AND 1=1");
    push_nonq(&mut qb, "j", p);
    if !p.keyword_lower.is_empty() {
        qb.push(" AND ");
        push_kw_match(&mut qb, "j", &p.keyword_lower);
    }
    qb.build_query_scalar::<i64>().fetch_one(db).await.api_err()
}

/// 所有命中组内可见 kids 的总数（= sum over included groups of kids.len()）。
/// `JOIN job g ON g.id = k.parent_id` 自动排除 parent 不存在的孤儿 kid（旧 UI 也不显示）。
async fn count_matched_kids(db: &sqlx::SqlitePool, p: &GroupsQuery) -> ApiResult<i64> {
    let mut qb = QueryBuilder::<Sqlite>::new(
        "SELECT COUNT(*) FROM job k JOIN job g ON g.id = k.parent_id WHERE 1=1",
    );
    push_nonq(&mut qb, "k", p);
    if !p.keyword_lower.is_empty() {
        qb.push(" AND (");
        push_group_qhit(&mut qb, "g", &p.keyword_lower);
        qb.push(" OR ");
        push_kw_match(&mut qb, "k", &p.keyword_lower);
        qb.push(")");
    }
    qb.build_query_scalar::<i64>().fetch_one(db).await.api_err()
}

/// 全库「叶子任务」统计（不受筛选影响，对齐旧 Jobs.vue stats 口径：非任何任务父级）。
async fn fetch_stats(db: &sqlx::SqlitePool) -> ApiResult<GroupStats> {
    let row = sqlx::query(
        "SELECT COUNT(*) AS tasks, \
                COALESCE(SUM(CASE WHEN j.enabled = 1 THEN 1 ELSE 0 END), 0) AS enabled, \
                COALESCE(SUM(CASE WHEN (SELECT r.status FROM run r WHERE r.job_id = j.id ORDER BY r.id DESC LIMIT 1) = 'FAILED' THEN 1 ELSE 0 END), 0) AS failed, \
                COALESCE(SUM(CASE WHEN (SELECT r.status FROM run r WHERE r.job_id = j.id ORDER BY r.id DESC LIMIT 1) = 'RUNNING' THEN 1 ELSE 0 END), 0) AS running \
         FROM job j WHERE NOT EXISTS (SELECT 1 FROM job c WHERE c.parent_id = j.id)",
    )
    .fetch_one(db)
    .await
    .api_err()?;
    Ok(GroupStats {
        tasks: row.get("tasks"),
        enabled: row.get("enabled"),
        failed: row.get("failed"),
        running: row.get("running"),
    })
}

/* ------------------------------------ handler ------------------------------------ */

pub(crate) async fn list_groups(
    State(st): State<AppState>,
    RawQuery(raw): RawQuery,
) -> ListResult<Response> {
    let q = QueryPairs::parse(raw.as_deref());
    if pagination::pagination_mode(&q)? != PaginationMode::Cursor {
        return Err(PageError::bad_request(
            "invalid_pagination_mode",
            Some("pagination"),
            "GET /api/jobs/groups 仅支持显式 pagination=cursor",
        )
        .into());
    }
    let p = parse_groups_query(&q)?;

    let group_count = count_groups(&st.db, &p).await?;
    let loose_count = count_loose(&st.db, &p).await?;
    let matched_kids = count_matched_kids(&st.db, &p).await?;
    let stats = fetch_stats(&st.db).await?;
    let total = group_count + loose_count;
    let matched_tasks = matched_kids + loose_count;

    // 分页 entries：groups(rank0) UNION ALL loose(rank1) → 外层 keyset/ORDER/LIMIT limit+1。
    let mut qb = QueryBuilder::<Sqlite>::new("SELECT * FROM (");
    push_group_entry_branch(&mut qb, &p);
    qb.push(" UNION ALL ");
    push_loose_entry_branch(&mut qb, &p);
    qb.push(") AS entries WHERE 1=1");
    if let Some(c) = &p.cursor {
        push_group_keyset(&mut qb, &p, c);
    }
    qb.push(" ORDER BY ");
    push_group_order_by(&mut qb, &p);
    qb.push(" LIMIT ").push_bind((p.limit + 1) as i64);
    let mut rows = qb.build().fetch_all(&st.db).await.api_err()?;
    let has_more = rows.len() > p.limit;
    rows.truncate(p.limit);

    let next_cursor = if has_more {
        rows.last().map(|r| {
            let rank = r.get::<i64, _>("kind_rank") as u8;
            let id: i64 = r.get("id");
            let name: String = r.get("name");
            let sort_tables: i64 = r.get("sort_tables");
            encode_group_cursor(&p, rank, sort_tables, &name, id)
        })
    } else {
        None
    };

    // 当页 groups 的可见 kids：一次批量查询（按 parent_id, id DESC），不逐组查询。
    let group_ids: Vec<i64> = rows
        .iter()
        .filter(|r| r.get::<i64, _>("kind_rank") == 0)
        .map(|r| r.get::<i64, _>("id"))
        .collect();
    let mut kids_rows_by_group: HashMap<i64, Vec<sqlx::sqlite::SqliteRow>> = HashMap::new();
    if !group_ids.is_empty() {
        let mut kq = QueryBuilder::<Sqlite>::new(
            "SELECT k.* FROM job k JOIN job g ON g.id = k.parent_id WHERE k.parent_id IN (",
        );
        {
            let mut sep = kq.separated(", ");
            for id in &group_ids {
                sep.push_bind(*id);
            }
            sep.push_unseparated(")");
        }
        kq.push(" AND 1=1");
        push_nonq(&mut kq, "k", &p);
        if !p.keyword_lower.is_empty() {
            kq.push(" AND (");
            push_group_qhit(&mut kq, "g", &p.keyword_lower);
            kq.push(" OR ");
            push_kw_match(&mut kq, "k", &p.keyword_lower);
            kq.push(")");
        }
        kq.push(" ORDER BY k.parent_id, k.id DESC");
        let kid_rows = kq.build().fetch_all(&st.db).await.api_err()?;
        for r in kid_rows {
            let pid: i64 = r.get("parent_id");
            kids_rows_by_group.entry(pid).or_default().push(r);
        }
    }

    // 当页 entries + 所有 kids 的 tables：一次 IN 批量装载（无 N+1）。
    let mut table_ids: Vec<i64> = Vec::new();
    for r in &rows {
        table_ids.push(r.get("id"));
    }
    for r in kids_rows_by_group.values().flatten() {
        table_ids.push(r.get("id"));
    }
    table_ids.sort_unstable();
    table_ids.dedup();
    let tables = jobs::load_tables_for_jobs(&st.db, &table_ids).await?;

    let mut kids_map: HashMap<i64, Vec<JobOut>> = HashMap::new();
    for (pid, krows) in &kids_rows_by_group {
        let mut kids: Vec<JobOut> = Vec::with_capacity(krows.len());
        for r in krows {
            let id: i64 = r.get("id");
            let ts = tables.get(&id).cloned().unwrap_or_default();
            kids.push(job_out_from_row(r, ts));
        }
        kids_map.insert(*pid, kids);
    }

    let mut items: Vec<serde_json::Value> = Vec::with_capacity(rows.len());
    for r in &rows {
        let rank: i64 = r.get("kind_rank");
        let id: i64 = r.get("id");
        let ts = tables.get(&id).cloned().unwrap_or_default();
        let job = job_out_from_row(r, ts);
        if rank == 0 {
            let kids = kids_map.remove(&id).unwrap_or_default();
            items.push(json!({ "kind": "group", "job": job, "kids": kids }));
        } else {
            items.push(json!({ "kind": "job", "job": job }));
        }
    }

    Ok(Json(json!({
        "items": items,
        "limit": p.limit,
        "has_more": has_more,
        "next_cursor": next_cursor,
        "total": total,
        "matched_tasks": matched_tasks,
        "counts": {
            "groups": group_count,
            "loose": loose_count,
            "entries": total,
        },
        "stats": {
            "tasks": stats.tasks,
            "enabled": stats.enabled,
            "failed": stats.failed,
            "running": stats.running,
        },
    }))
    .into_response())
}
