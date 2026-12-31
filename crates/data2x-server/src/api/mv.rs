//! 物化视图监控：直接读 Doris 的 `mv_infos()` / `tasks()` / `jobs()`。
//!
//! 这些视图是 Doris 侧的对象，DATA2X 自己的 job/run 表里没有它们，
//! 所以这里做一层只读代理，让界面能显示「刷新状态 / 上次耗时 / 下次计划 / 行数」。
//!
//! ## 为什么必须缓存（2026-11-17）
//!
//! 最初这个接口每次请求都对着 17 张 MV 各跑一次 `count(*)`。安静时单张几毫秒，
//! 但同步正在灌数时实测：`ZTBI_FICO_INVENTORY`（682 个分区）单张 **78 秒**、
//! `ZTBI_FICO_FIDOC` 10 秒、`ZTBI_MM_MATDOC` 8.7 秒，一次请求合计 **135 秒**；
//! 前端每 30 秒轮询一次，请求只会越堆越多，全压在 Doris 上，同步和界面一起卡。
//!
//! 现在的做法：整个结果做快照缓存（超过 20 秒就在后台刷新），请求永远立刻返回缓存，
//! 行数的有效期更长（15 分钟，MV 行数本来变化就慢），刷新在后台串行进行，
//! 每个 `count(*)` 带 60 秒超时。第一次请求（还没有快照）才会同步算一次。

use crate::api::connections::load_cfg;
use crate::error::{ApiResult, ErrExt};
use crate::meta::mysql;
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/mv", get(list))
        .route("/api/mv/base", get(base))
        // —— 以下为「管理」动作：之前只读，MV 的调度只能在 Doris 侧改，界面上看不见也管不了。
        //    Doris 4.1.5 支持 `ALTER MATERIALIZED VIEW ... REFRESH AUTO ON SCHEDULE ...`（亲测），
        //    所以这里直接把 Doris 的原生调度当成唯一调度源，DATA2X 只做代理与展示。
        .route("/api/mv/{name}/refresh", post(refresh_now))
        .route("/api/mv/{name}/pause", post(pause))
        .route("/api/mv/{name}/resume", post(resume))
        .route("/api/mv/{name}/schedule", put(set_schedule))
        .route("/api/mv/{name}/settings", put(update_settings))
        .route("/api/mv/{name}/tasks", get(task_history))
}

#[derive(Deserialize)]
struct ListQ {
    #[serde(default)]
    conn_id: Option<i64>,
    #[serde(default)]
    db: Option<String>,
}

/// 只放行字母数字下划线，防止把库名拼进 `mv_infos('database'='…')` 时被注入。
fn safe_ident(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// `MvProperties` 在 Doris 里的形态是 `{workload_group=wg_sync, enable_nondeterministic_function=true}`，
/// 值里不含逗号/等号；这里只做展示与默认值解析，不参与任何 SQL 拼接。
fn mv_property_map(raw: &str) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    let body = raw.trim().trim_start_matches('{').trim_end_matches('}');
    for part in body.split(',') {
        if let Some((k, v)) = part.split_once('=') {
            let k = k.trim();
            if !k.is_empty() {
                out.insert(k.to_string(), v.trim().to_string());
            }
        }
    }
    out
}

fn prop_bool(map: &std::collections::HashMap<String, String>, key: &str, default: bool) -> bool {
    map.get(key)
        .map(|v| v.eq_ignore_ascii_case("true") || v == "1")
        .unwrap_or(default)
}

fn prop_i64(map: &std::collections::HashMap<String, String>, key: &str, default: i64) -> i64 {
    map.get(key)
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(default)
}

/// 从 `BUILD IMMEDIATE REFRESH AUTO ON SCHEDULE EVERY 1 HOUR STARTS ...` 取刷新方式。
fn refresh_method_of(info: &str) -> String {
    let up = info.to_ascii_uppercase();
    if let Some(p) = up.find("REFRESH ") {
        let rest = &up[p + "REFRESH ".len()..];
        let raw = rest.split_whitespace().next().unwrap_or("");
        let m: String = raw.chars().filter(|c| c.is_ascii_alphabetic()).collect();
        match m.as_str() {
            "AUTO" => return "AUTO".to_string(),
            "COMPLETE" => return "COMPLETE".to_string(),
            "PARTITIONS" => return "PARTITIONS".to_string(),
            "INCREMENTAL" => return "INCREMENTAL".to_string(),
            _ => {}
        }
    }
    "AUTO".to_string()
}

/// `MTMVPartitionInfo{partitionType=SELF_MANAGE, ...}` → SELF_MANAGE / FOLLOW_BASE_TABLE。
fn partition_type_of(raw: &str) -> String {
    if let Some(p) = raw.find("partitionType=") {
        let rest = &raw[p + "partitionType=".len()..];
        let t: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
            .collect();
        if !t.is_empty() {
            return t;
        }
    }
    String::new()
}

#[derive(Serialize, Clone)]
struct MvView {
    name: String,
    state: String,
    refresh_state: String,
    in_sync: bool,
    schedule: String,
    job_status: String,
    /// `RefreshInfo` 里的刷新方式：AUTO / COMPLETE / PARTITIONS / INCREMENTAL
    refresh_method: String,
    /// Doris 原始 RefreshInfo（供设置弹层解释当前计划）
    refresh_info: String,
    /// SELF_MANAGE / FOLLOW_BASE_TABLE；重建 MV 才能改，只读展示
    partition_type: String,
    /// MvProperties 的常用项：workload_group / refresh_partition_num / grace_period / use_for_rewrite
    workload_group: String,
    refresh_partition_num: i64,
    grace_period: i64,
    use_for_rewrite: bool,
    enable_nondeterministic_function: bool,
    rows: i64,
    last_status: String,
    last_duration_ms: i64,
    last_start: String,
    last_finish: String,
    error: String,
}

#[derive(Serialize, Clone)]
struct Out {
    conn_id: i64,
    database: String,
    at: String,
    views: Vec<MvView>,
}

/// 快照：整份结果 + 生成时刻。
struct Snap {
    at: Instant,
    key: (i64, String),
    out: Out,
}

fn snap() -> &'static Mutex<Option<Snap>> {
    static S: OnceLock<Mutex<Option<Snap>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(None))
}

/// 快照代际：每次主动失效（pause/resume/schedule/settings）递增。后台刷新在开始时记住代际，
/// 收集完成时代际已变就丢弃结果，避免「设置保存后，旧的 in-flight 刷新把旧值写回缓存」。
fn snap_gen() -> &'static AtomicU64 {
    static G: OnceLock<AtomicU64> = OnceLock::new();
    G.get_or_init(|| AtomicU64::new(0))
}

/// 后台刷新的单飞开关，避免轮询把刷新任务叠起来。
fn refreshing() -> &'static AtomicBool {
    static R: AtomicBool = AtomicBool::new(false);
    &R
}

/// 行数缓存单独一份，有效期比整份快照长得多。
fn rows_cache() -> &'static Mutex<std::collections::HashMap<String, (Instant, i64)>> {
    static C: OnceLock<Mutex<std::collections::HashMap<String, (Instant, i64)>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

const SNAP_TTL: Duration = Duration::from_secs(20);
const ROWS_TTL: Duration = Duration::from_secs(900);
const COUNT_TIMEOUT: Duration = Duration::from_secs(60);

/// 取行数：缓存命中就用缓存；过期与否都不阻塞请求（过期就交给后台换）。
fn cached_rows(name: &str) -> i64 {
    let g = rows_cache().lock().unwrap_or_else(|e| e.into_inner());
    g.get(name).map(|(_, v)| *v).unwrap_or(-1)
}

async fn list(State(st): State<AppState>, Query(q): Query<ListQ>) -> ApiResult<Json<Out>> {
    let id = match q.conn_id {
        Some(i) => i,
        None => sqlx::query("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
            .fetch_optional(&st.db)
            .await
            .api_err()?
            .ok_or_else(|| {
                crate::error::ApiError::bad_request("还没有 Doris 连接，先去「连接管理」建一个")
            })?
            .get::<i64, _>("id"),
    };
    let db =
        q.db.unwrap_or_else(|| crate::meta::DEFAULT_DORIS_DB.to_string());
    if !safe_ident(&db) {
        return Err(crate::error::ApiError::bad_request(
            "库名只能包含字母、数字、下划线",
        ));
    }

    let key = (id, db.clone());
    let list_gen = snap_gen().load(Ordering::SeqCst);
    if let Some(s) = snap().lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        if s.key == key {
            let out = s.out.clone();
            let stale = s.at.elapsed() >= SNAP_TTL;
            if stale && !refreshing().swap(true, Ordering::SeqCst) {
                let st2 = st.clone();
                let db2 = db.clone();
                tokio::spawn(async move {
                    // 后台刷新失败也不影响读缓存，只记一条日志
                    if let Err(e) = refresh(st2, id, db2).await {
                        tracing::warn!("物化视图快照刷新失败：{e:#}");
                    }
                    refreshing().store(false, Ordering::SeqCst);
                });
            }
            return Ok(Json(out));
        }
    }

    // 还没有快照（服务刚起来）：先只算元数据（几百毫秒到 8 秒，不含 count(*)），
    // 立刻返回；行数交给后台去补，界面先显示「—」。
    let out = collect(&st, id, &db, false).await?;
    if snap_gen().load(Ordering::SeqCst) == list_gen {
        *snap().lock().unwrap_or_else(|e| e.into_inner()) = Some(Snap {
            at: Instant::now(),
            key: key.clone(),
            out: out.clone(),
        });
    }
    if !refreshing().swap(true, Ordering::SeqCst) {
        let st2 = st.clone();
        let db2 = db.clone();
        tokio::spawn(async move {
            if let Err(e) = refresh(st2, id, db2).await {
                tracing::warn!("物化视图快照刷新失败：{e:#}");
            }
            refreshing().store(false, Ordering::SeqCst);
        });
    }
    Ok(Json(out))
}

/// 后台刷新：拿元数据 + 把过期的行数补上，最后替换快照。
async fn refresh(st: AppState, id: i64, db: String) -> anyhow::Result<()> {
    let started_gen = snap_gen().load(Ordering::SeqCst);
    let out = collect(&st, id, &db, true)
        .await
        .map_err(|e| anyhow::anyhow!("{e:?}"))?;
    // 收集期间有主动失效（设置/调度/暂停变化）→ 丢弃旧结果，交给下一次读取重新采集。
    if snap_gen().load(Ordering::SeqCst) != started_gen {
        return Ok(());
    }
    *snap().lock().unwrap_or_else(|e| e.into_inner()) = Some(Snap {
        at: Instant::now(),
        key: (id, db),
        out,
    });
    Ok(())
}

async fn collect(st: &AppState, id: i64, db: &str, with_counts: bool) -> ApiResult<Out> {
    let cfg = load_cfg(&st.db, id).await?;

    // 1) 视图本身的状态
    let info = mysql::query_rows(
        &cfg,
        &format!(
            "SELECT Name, State, RefreshState, SyncWithBaseTables \
             , RefreshInfo, MvProperties, MvPartitionInfo \
             FROM mv_infos('database'='{db}')"
        ),
    )
    .await
    .api_err()?;

    // 2) 最近 200 条刷新任务（按时间倒序，下面取每张视图的第一条）
    let tasks = mysql::query_rows(
        &cfg,
        "SELECT MvName, Status, DurationMs, CreateTime, FinishTime, ErrorMsg \
         FROM tasks('type'='mv') ORDER BY CreateTime DESC LIMIT 200",
    )
    .await
    .unwrap_or_default();

    // 3) 调度计划（jobs 里的 Database 是保留字，不要选它）
    let jobs = mysql::query_rows(
        &cfg,
        "SELECT MvName, RecurringStrategy, Status FROM jobs('type'='mv')",
    )
    .await
    .unwrap_or_default();

    let mut views = Vec::new();
    // 这一轮需要补行数的视图（缓存过期或没有）
    let mut todo: Vec<String> = Vec::new();
    for r in &info {
        let name = r.first().cloned().unwrap_or_default();
        if name.is_empty() {
            continue;
        }
        let fresh = {
            let g = rows_cache().lock().unwrap_or_else(|e| e.into_inner());
            g.get(&name)
                .map(|(at, _)| at.elapsed() < ROWS_TTL)
                .unwrap_or(false)
        };
        if with_counts && !fresh {
            todo.push(name.clone());
        }
        views.push((name, r.clone()));
    }

    // 补行数：只补这一轮真正需要的，逐个带超时，失败保留旧值
    for name in todo {
        let sql = format!("SELECT count(*) FROM `{}`.`{}`", db, name);
        let n = match tokio::time::timeout(COUNT_TIMEOUT, mysql::query_rows(&cfg, &sql)).await {
            Ok(Ok(v)) => v
                .first()
                .and_then(|x| x.first())
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(-1),
            Ok(Err(e)) => {
                tracing::debug!("count(*) {name} 失败：{e:#}");
                continue;
            }
            Err(_) => {
                tracing::warn!(
                    "count(*) {name} 超时（{}s），本轮跳过",
                    COUNT_TIMEOUT.as_secs()
                );
                continue;
            }
        };
        if n >= 0 {
            rows_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(name, (Instant::now(), n));
        }
    }

    let out_views = views
        .into_iter()
        .map(|(name, r)| {
            let last = tasks
                .iter()
                .find(|t| t.first().map(|s| s == &name).unwrap_or(false));
            let job = jobs
                .iter()
                .find(|j| j.first().map(|s| s == &name).unwrap_or(false));
            let refresh_info = r.get(4).cloned().unwrap_or_default();
            let props = mv_property_map(r.get(5).map(String::as_str).unwrap_or(""));
            MvView {
                rows: cached_rows(&name),
                state: r.get(1).cloned().unwrap_or_default(),
                refresh_state: r.get(2).cloned().unwrap_or_default(),
                in_sync: r.get(3).map(|s| s == "1" || s == "true").unwrap_or(false),
                schedule: job
                    .map(|j| j.get(1).cloned().unwrap_or_default())
                    .unwrap_or_default(),
                job_status: job
                    .map(|j| j.get(2).cloned().unwrap_or_default())
                    .unwrap_or_default(),
                refresh_method: refresh_method_of(&refresh_info),
                refresh_info,
                partition_type: partition_type_of(r.get(6).map(String::as_str).unwrap_or("")),
                workload_group: props.get("workload_group").cloned().unwrap_or_default(),
                refresh_partition_num: prop_i64(&props, "refresh_partition_num", 1),
                grace_period: prop_i64(&props, "grace_period", 0),
                use_for_rewrite: prop_bool(&props, "use_for_rewrite", true),
                enable_nondeterministic_function: prop_bool(
                    &props,
                    "enable_nondeterministic_function",
                    false,
                ),
                last_status: last
                    .map(|t| t.get(1).cloned().unwrap_or_default())
                    .unwrap_or_default(),
                last_duration_ms: last
                    .and_then(|t| t.get(2))
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(0),
                last_start: last
                    .map(|t| t.get(3).cloned().unwrap_or_default())
                    .unwrap_or_default(),
                last_finish: last
                    .map(|t| t.get(4).cloned().unwrap_or_default())
                    .unwrap_or_default(),
                error: last
                    .map(|t| t.get(5).cloned().unwrap_or_default())
                    .unwrap_or_default(),
                name,
            }
        })
        .collect();

    let mut views: Vec<MvView> = out_views;
    views.sort_by(|a, b| a.name.cmp(&b.name));

    Ok(Out {
        conn_id: id,
        database: db.to_string(),
        at: chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string(),
        views,
    })
}

/// 视图同步穿透：每张 MV 依赖哪些表，以及这些表有没有正在跑的表同步任务。
///
/// 为什么单独一个接口：`/api/mv` 走快照缓存，这里要现算「哪些表有任务」，
/// 而且只在建模台打开时调一次，压力很小。
#[derive(Serialize)]
struct BaseTable {
    table: String,
    /// 这张表自己是不是也是 MV（`fidoc_base` 这种）
    is_view: bool,
    job_id: Option<i64>,
    job_name: Option<String>,
    enabled: Option<bool>,
    last_status: Option<String>,
    last_at: Option<String>,
}

#[derive(Serialize)]
struct DetailRow {
    name: String,
    schedule: String,
    bases: Vec<BaseTable>,
}

/// 从 `mv_infos().QuerySql` 里抠出 `` `warehouses`.`X` `` 形式的基础表名。
///
/// 我们自己的 DDL 一律写全限定名，所以只认这一种；遇到不带库前缀的
/// （手工建的 MV）就退回「所有反引号标识符里的第一个非 warehouses」，
/// 反正这个方法只用于展示，宁可少列也不要列错。
fn parse_bases(sql: &str) -> Vec<String> {
    // Doris 会把 MV 的 QuerySql 规范化成 `internal`.`warehouses`.`T`.`COL` 这种三段全限定名，
    // 所以「第 3 段」既可能是表名，也可能是别名（`M`、`ORGT`）。只认紧跟在
    // FROM / JOIN 后面的那一个，别名就不会被当成表。
    let mut out: Vec<String> = Vec::new();
    // 库名改过一次（warehouses → SAPDATA），所以 tag 跟常量走，不要写死。
    let tag = format!("`{}`", crate::meta::DEFAULT_DORIS_DB);
    let tag = tag.as_str();
    let mut pos = 0usize;
    while let Some(off) = sql[pos..].find(tag) {
        let p = pos + off;
        // 前缀必须是「FROM `internal`.」或「JOIN `internal`.」——只看尾巴 48 字符会把
        // 上一段 join 的列引用也算进来（第一版就这么漏进了一个别名 `N`）。
        let pre = sql[..p].trim_end();
        let pre = pre.strip_suffix("`internal`.").unwrap_or(pre);
        // 允许中间夹左括号：Doris 会把写成一行的 join 括号化，
        // 变成 `FROM ( \`internal\`.\`warehouses\`.\`MCHA\` \`M\` INNER JOIN ...`。
        let pre = pre
            .trim_end_matches(|c: char| c.is_whitespace() || c == '(')
            .to_lowercase();
        let is_ref = pre.ends_with("from") || pre.ends_with("join");
        if is_ref {
            let after = sql[p + tag.len()..].trim_start();
            if let Some(rest2) = after.strip_prefix('.') {
                let rest2 = rest2.trim_start();
                if let Some(rest3) = rest2.strip_prefix('`') {
                    if let Some(end) = rest3.find('`') {
                        let name = &rest3[..end];
                        if !name.is_empty()
                            && name.len() <= 64
                            && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                        {
                            let up = name.to_uppercase();
                            if !out.contains(&up) {
                                out.push(up);
                            }
                        }
                    }
                }
            }
        }
        pos = p + tag.len();
    }
    out
}

async fn base(
    State(st): State<AppState>,
    Query(q): Query<ListQ>,
) -> ApiResult<Json<serde_json::Value>> {
    let id = match q.conn_id {
        Some(i) => i,
        None => sqlx::query("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
            .fetch_optional(&st.db)
            .await
            .api_err()?
            .ok_or_else(|| {
                crate::error::ApiError::bad_request("还没有 Doris 连接，先去「连接管理」建一个")
            })?
            .get::<i64, _>("id"),
    };
    let db =
        q.db.unwrap_or_else(|| crate::meta::DEFAULT_DORIS_DB.to_string());
    if !safe_ident(&db) {
        return Err(crate::error::ApiError::bad_request(
            "库名只能包含字母、数字、下划线",
        ));
    }
    let cfg = load_cfg(&st.db, id).await?;
    let rows = mysql::query_rows(
        &cfg,
        &format!("SELECT Name, QuerySql FROM mv_infos('database'='{db}')"),
    )
    .await
    .api_err()?;

    // 刷新计划在 jobs 里（mv_infos 没有 RecurringStrategy 这一列，选它会直接报错）
    let jb = mysql::query_rows(
        &cfg,
        "SELECT MvName, RecurringStrategy FROM jobs('type'='mv')",
    )
    .await
    .unwrap_or_default();
    let mut sched: std::collections::HashMap<String, String> = Default::default();
    for r in &jb {
        if let (Some(n), Some(v)) = (r.first(), r.get(1)) {
            sched.insert(n.to_uppercase(), v.clone());
        }
    }

    // 表 → 任务（一个目标表可能被多个任务写，取 id 最大的那个）
    let jt = sqlx::query(
        "SELECT jt.target_table AS t, j.id AS id, j.name AS name, j.enabled AS en \
         FROM job_table jt JOIN job j ON j.id = jt.job_id ORDER BY j.id",
    )
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let mut owner: std::collections::HashMap<String, (i64, String, bool)> = Default::default();
    for r in &jt {
        let t: String = r.get("t");
        let id: i64 = r.get("id");
        let name: String = r.get("name");
        let en: i64 = r.get("en");
        owner.insert(t.to_uppercase(), (id, name, en != 0));
    }

    // 每个任务最近一次运行
    let lr = sqlx::query(
        "SELECT job_id, status, started_at FROM run WHERE id IN \
         (SELECT MAX(id) FROM run GROUP BY job_id)",
    )
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let mut last: std::collections::HashMap<i64, (String, String)> = Default::default();
    for r in &lr {
        last.insert(r.get("job_id"), (r.get("status"), r.get("started_at")));
    }

    let mvs: Vec<String> = rows
        .iter()
        .filter_map(|r| r.first().cloned())
        .filter(|n| !n.is_empty())
        .collect();
    let mut out: Vec<DetailRow> = Vec::new();
    for r in &rows {
        let name = r.first().cloned().unwrap_or_default();
        if name.is_empty() {
            continue;
        }
        let sql = r.get(1).cloned().unwrap_or_default();
        let sched = sched.get(&name.to_uppercase()).cloned().unwrap_or_default();
        let bases = parse_bases(&sql)
            .into_iter()
            .map(|t| {
                let own = owner.get(&t);
                let is_view = mvs.iter().any(|m| m.eq_ignore_ascii_case(&t));
                BaseTable {
                    table: t.clone(),
                    is_view,
                    job_id: own.map(|o| o.0),
                    job_name: own.map(|o| o.1.clone()),
                    enabled: own.map(|o| o.2),
                    last_status: own.and_then(|o| last.get(&o.0)).map(|(s, _)| s.clone()),
                    last_at: own.and_then(|o| last.get(&o.0)).map(|(_, a)| a.clone()),
                }
            })
            .collect();
        out.push(DetailRow {
            name,
            schedule: sched,
            bases,
        });
    }
    Ok(Json(serde_json::json!({
        "database": db,
        "views": out,
    })))
}

// ————————————————————————————————————————————————————————————————
// 管理动作：刷新 / 暂停 / 恢复 / 改调度 / 任务历史
//
// 设计取舍：
// - 调度仍然放在 Doris（原生 `EVERY n HOUR`），DATA2X 只做代理。
//   理由：Doris 的原生调度是持久化在元数据里的、重启不丢、也不依赖主机 crontab；
//   之前用「主机 cron + PAUSE 原生作业」的土办法，界面里什么也看不到，正是这次要修的问题。
// - 每次动作都清掉快照缓存，前端下一次轮询立刻看到新状态。
// ————————————————————————————————————————————————————————————————

#[derive(Deserialize)]
struct DbQ {
    #[serde(default)]
    db: Option<String>,
    #[serde(default)]
    conn_id: Option<i64>,
}

async fn pick_conn(st: &AppState, conn_id: Option<i64>) -> ApiResult<(i64, crate::meta::ConnCfg)> {
    let id = match conn_id {
        Some(i) => i,
        None => sqlx::query("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
            .fetch_optional(&st.db)
            .await
            .api_err()?
            .ok_or_else(|| {
                crate::error::ApiError::bad_request("还没有 Doris 连接，先去「连接管理」建一个")
            })?
            .get::<i64, _>("id"),
    };
    let cfg = load_cfg(&st.db, id).await?;
    Ok((id, cfg))
}

fn pick_db(q: &DbQ) -> ApiResult<String> {
    let db =
        q.db.clone()
            .unwrap_or_else(|| crate::meta::DEFAULT_DORIS_DB.to_string());
    if !safe_ident(&db) {
        return Err(crate::error::ApiError::bad_request(
            "库名只能包含字母、数字、下划线",
        ));
    }
    Ok(db)
}

/// 视图名同样只允许字母数字下划线，避免拼进 SQL 时被注入。
fn check_name(name: &str) -> ApiResult<()> {
    if !safe_ident(name) {
        return Err(crate::error::ApiError::bad_request(
            "物化视图名只能包含字母、数字、下划线",
        ));
    }
    Ok(())
}

/// 物化视图的变更（刷新/暂停/恢复/改调度）按任务书收紧为**仅 admin**：
/// 这些动作直接改 Doris 侧对象并可能触发大查询，editor 也不再允许。
/// 集中策略表已把这 4 条路由标成 Admin（并覆盖 viewer/未知角色），这里调用
/// `require_admin` 作第二道闸门：AUTH=off 放行；未登录 401；非 admin 403；
/// 会话查询失败 500（fail-closed）。
async fn check_writable(st: &AppState, h: &HeaderMap) -> ApiResult<()> {
    crate::api::auth::require_admin(st, h).await
}

fn drop_snapshot() {
    snap_gen().fetch_add(1, Ordering::SeqCst);
    *snap().lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// 所有动作执行后统一回一份「当前状态」，省得前端再查一次。
async fn status_of(
    st: &AppState,
    cfg: &crate::meta::ConnCfg,
    db: &str,
    name: &str,
) -> serde_json::Value {
    let jobs = mysql::query_rows(
        cfg,
        &format!(
            "SELECT MvName, Status, RecurringStrategy FROM jobs('type'='mv') \
             WHERE MvDatabaseName='{db}' AND MvName='{name}'"
        ),
    )
    .await
    .unwrap_or_default();
    let info = mysql::query_rows(
        cfg,
        &format!(
            "SELECT Name, State, RefreshState, SyncWithBaseTables FROM mv_infos('database'='{db}') \
             WHERE Name='{name}'"
        ),
    )
    .await
    .unwrap_or_default();
    let _ = st;
    serde_json::json!({
        "name": name,
        "job_status": jobs.first().and_then(|r| r.get(1)).cloned().unwrap_or_default(),
        "schedule": jobs.first().and_then(|r| r.get(2)).cloned().unwrap_or_default(),
        "state": info.first().and_then(|r| r.get(1)).cloned().unwrap_or_default(),
        "refresh_state": info.first().and_then(|r| r.get(2)).cloned().unwrap_or_default(),
        "in_sync": info.first().and_then(|r| r.get(3)).map(|v| v == "1" || v.eq_ignore_ascii_case("true")).unwrap_or(false),
    })
}

/// `POST /api/mv/{name}/refresh` —— 立刻刷新一次（异步提交，Doris 内部排队）。
#[derive(Deserialize, Default)]
struct RefreshBody {
    /// auto（默认，跟随基表变化决定 PARTIAL 还是 COMPLETE）/ complete / partition
    #[serde(default)]
    mode: Option<String>,
}

async fn refresh_now(
    State(st): State<AppState>,
    Path(name): Path<String>,
    Query(q): Query<DbQ>,
    headers: HeaderMap,
    body: Option<Json<RefreshBody>>,
) -> ApiResult<Json<serde_json::Value>> {
    check_name(&name)?;
    check_writable(&st, &headers).await?;
    let db = pick_db(&q)?;
    let (_, cfg) = pick_conn(&st, q.conn_id).await?;
    let mode = body
        .and_then(|b| b.0.mode)
        .map(|m| m.to_ascii_uppercase())
        .unwrap_or_else(|| "AUTO".to_string());
    let mode = match mode.as_str() {
        "AUTO" | "COMPLETE" | "PARTITION" => mode,
        _ => {
            return Err(crate::error::ApiError::bad_request(
                "mode 只能是 auto / complete / partition",
            ))
        }
    };
    let sql = format!("REFRESH MATERIALIZED VIEW `{db}`.`{name}` {mode}");
    mysql::exec(&cfg, &sql).await.api_err()?;
    drop_snapshot();
    Ok(Json(serde_json::json!({
        "ok": true,
        "action": "refresh",
        "mode": mode,
        "status": status_of(&st, &cfg, &db, &name).await,
    })))
}

async fn pause(
    State(st): State<AppState>,
    Path(name): Path<String>,
    Query(q): Query<DbQ>,
    headers: HeaderMap,
) -> ApiResult<Json<serde_json::Value>> {
    check_name(&name)?;
    check_writable(&st, &headers).await?;
    let db = pick_db(&q)?;
    let (_, cfg) = pick_conn(&st, q.conn_id).await?;
    mysql::exec(
        &cfg,
        &format!("PAUSE MATERIALIZED VIEW JOB ON `{db}`.`{name}`"),
    )
    .await
    .api_err()?;
    drop_snapshot();
    Ok(Json(serde_json::json!({
        "ok": true, "action": "pause",
        "status": status_of(&st, &cfg, &db, &name).await,
    })))
}

async fn resume(
    State(st): State<AppState>,
    Path(name): Path<String>,
    Query(q): Query<DbQ>,
    headers: HeaderMap,
) -> ApiResult<Json<serde_json::Value>> {
    check_name(&name)?;
    check_writable(&st, &headers).await?;
    let db = pick_db(&q)?;
    let (_, cfg) = pick_conn(&st, q.conn_id).await?;
    mysql::exec(
        &cfg,
        &format!("RESUME MATERIALIZED VIEW JOB ON `{db}`.`{name}`"),
    )
    .await
    .api_err()?;
    drop_snapshot();
    Ok(Json(serde_json::json!({
        "ok": true, "action": "resume",
        "status": status_of(&st, &cfg, &db, &name).await,
    })))
}

/// `PUT /api/mv/{name}/schedule`
/// body 二选一：`{"every_minutes": 60}` 或 `{"every": "2 HOUR"}` / `{"every": "30 MINUTE"}`
#[derive(Deserialize, Default)]
struct ScheduleBody {
    #[serde(default)]
    every_minutes: Option<i64>,
    #[serde(default)]
    every: Option<String>,
}

/// 把 "n MINUTE/HOUR/DAY" 解析成分钟数；返回 (分钟数, Doris 用的字面量)。
fn parse_every(s: &str) -> Option<(i64, String)> {
    let mut it = s.split_whitespace();
    let n: i64 = it.next()?.parse().ok()?;
    let unit = it.next()?.to_ascii_uppercase();
    let mult = match unit.as_str() {
        "MINUTE" | "MINUTES" => 1,
        "HOUR" | "HOURS" => 60,
        "DAY" | "DAYS" => 1440,
        _ => return None,
    };
    let mins = n * mult;
    if !(5..=10_080).contains(&mins) {
        return None;
    }
    let lit = if mins % 60 == 0 {
        format!("{} HOUR", mins / 60)
    } else {
        format!("{mins} MINUTE")
    };
    Some((mins, lit))
}

async fn set_schedule(
    State(st): State<AppState>,
    Path(name): Path<String>,
    Query(q): Query<DbQ>,
    headers: HeaderMap,
    Json(body): Json<ScheduleBody>,
) -> ApiResult<Json<serde_json::Value>> {
    check_name(&name)?;
    check_writable(&st, &headers).await?;
    let db = pick_db(&q)?;
    let (_, cfg) = pick_conn(&st, q.conn_id).await?;

    let every = match (body.every_minutes, body.every.as_deref()) {
        (Some(m), _) => {
            if !(5..=10_080).contains(&m) {
                return Err(crate::error::ApiError::bad_request(
                    "every_minutes 必须在 5..10080（5 分钟到 7 天）之间",
                ));
            }
            if m % 60 == 0 {
                format!("{} HOUR", m / 60)
            } else {
                format!("{m} MINUTE")
            }
        }
        (None, Some(s)) => match parse_every(s) {
            Some((_, lit)) => lit,
            None => return Err(crate::error::ApiError::bad_request(
                "every 的格式是 \"n MINUTE\" / \"n HOUR\" / \"n DAY\"，且必须在 5 分钟到 7 天之间",
            )),
        },
        (None, None) => {
            return Err(crate::error::ApiError::bad_request(
                "要么给 every_minutes，要么给 every（例如 \"1 HOUR\"）",
            ))
        }
    };

    // 这条语句同时把作业从 PAUSED 拉回 RUNNING（Doris 4.1.5 实测行为）。
    let sql =
        format!("ALTER MATERIALIZED VIEW `{db}`.`{name}` REFRESH AUTO ON SCHEDULE EVERY {every}");
    mysql::exec(&cfg, &sql).await.api_err()?;
    drop_snapshot();
    Ok(Json(serde_json::json!({
        "ok": true, "action": "schedule", "every": every,
        "status": status_of(&st, &cfg, &db, &name).await,
    })))
}

/// 从 RefreshInfo 里读 `EVERY n MINUTE/HOUR/DAY` 的分钟数（用于设置保存时判断是否真的需要改调度）。
fn every_minutes_of(info: &str) -> Option<i64> {
    let up = info.to_ascii_uppercase();
    let p = up.find("EVERY ")?;
    let mut it = up[p + "EVERY ".len()..].split_whitespace();
    let n: i64 = it.next()?.parse().ok()?;
    let mult = match it.next()? {
        "MINUTE" | "MINUTES" => 1,
        "HOUR" | "HOURS" => 60,
        "DAY" | "DAYS" => 1440,
        _ => return None,
    };
    Some(n * mult)
}

/// `PUT /api/mv/{name}/settings` —— 设置物化视图作业的功能参数。
///
/// 只做 Doris 支持在线 ALTER 的参数；分区方式 / Query SQL / 列定义 / 增量 IVM 等重建级参数不动，
/// 在 `Mv.vue` 设置弹层里明确标注「需重建」。
/// - refresh_method: auto | complete → `ALTER ... REFRESH <方法> ON SCHEDULE EVERY <n>`
/// - every_minutes: 同时改调度周期（沿用原 set_schedule 的行为；只有变化时才执行 ALTER）
/// - refresh_partition_num: 每次 INSERT 刷新的分区数（1..64，默认 1）
/// - grace_period: 查询改写宽限期（秒，0..86400）
/// - use_for_rewrite: 是否参与 Doris 透明改写（bool）
///
/// 各 ALTER 依次执行；Doris 没有跨语句事务，若部分成功返回 500 时会带上已执行步骤，前端刷新后显示真实值。
#[derive(Deserialize, Default)]
struct SettingsBody {
    #[serde(default)]
    refresh_method: Option<String>,
    #[serde(default)]
    every_minutes: Option<i64>,
    #[serde(default)]
    refresh_partition_num: Option<i64>,
    #[serde(default)]
    grace_period: Option<i64>,
    #[serde(default)]
    use_for_rewrite: Option<bool>,
}

async fn update_settings(
    State(st): State<AppState>,
    Path(name): Path<String>,
    Query(q): Query<DbQ>,
    headers: HeaderMap,
    Json(body): Json<SettingsBody>,
) -> ApiResult<Json<serde_json::Value>> {
    check_name(&name)?;
    check_writable(&st, &headers).await?;
    let db = pick_db(&q)?;
    let (_, cfg) = pick_conn(&st, q.conn_id).await?;

    let method = match body.refresh_method.as_deref() {
        Some(m) => match m.trim().to_ascii_uppercase().as_str() {
            "AUTO" => Some("AUTO".to_string()),
            "COMPLETE" => Some("COMPLETE".to_string()),
            _ => {
                return Err(crate::error::ApiError::bad_request(
                    "refresh_method 只能是 auto / complete",
                ))
            }
        },
        None => None,
    };
    if let Some(m) = body.every_minutes {
        if !(5..=10_080).contains(&m) {
            return Err(crate::error::ApiError::bad_request(
                "every_minutes 必须在 5..10080（5 分钟到 7 天）之间",
            ));
        }
    }
    if let Some(n) = body.refresh_partition_num {
        if !(1..=64).contains(&n) {
            return Err(crate::error::ApiError::bad_request(
                "refresh_partition_num 必须在 1..64 之间",
            ));
        }
    }
    if let Some(g) = body.grace_period {
        if !(0..=86_400).contains(&g) {
            return Err(crate::error::ApiError::bad_request(
                "grace_period 必须在 0..86400（秒）之间",
            ));
        }
    }
    if body.refresh_method.is_none()
        && body.every_minutes.is_none()
        && body.refresh_partition_num.is_none()
        && body.grace_period.is_none()
        && body.use_for_rewrite.is_none()
    {
        return Err(crate::error::ApiError::bad_request("没有要保存的设置项"));
    }

    // 读当前 RefreshInfo / MvProperties，只在真正有变化时发 ALTER，避免无谓地碰调度。
    let info = mysql::query_rows(
        &cfg,
        &format!(
            "SELECT RefreshInfo, MvProperties FROM mv_infos('database'='{db}') WHERE Name='{name}'"
        ),
    )
    .await
    .api_err()?;
    let Some(row) = info.first() else {
        return Err(crate::error::ApiError::bad_request(format!(
            "物化视图 {name} 不存在或当前库不对"
        )));
    };
    let cur_refresh_info = row.first().cloned().unwrap_or_default();
    let cur_props = mv_property_map(row.get(1).map(String::as_str).unwrap_or(""));
    let cur_method = refresh_method_of(&cur_refresh_info);
    let cur_every = every_minutes_of(&cur_refresh_info).unwrap_or(0);
    let want_method = method.clone().unwrap_or_else(|| cur_method.clone());
    let want_every = body.every_minutes.unwrap_or(cur_every);
    let mut applied: Vec<String> = Vec::new();

    let schedule_changed = want_method != cur_method
        || (body.every_minutes.is_some() && body.every_minutes != Some(cur_every));
    if schedule_changed {
        if !matches!(want_method.as_str(), "AUTO" | "COMPLETE") {
            return Err(crate::error::ApiError::bad_request(format!(
                "当前刷新方式是 {cur_method}；改调度/刷新方式时请同时指定 refresh_method=auto 或 complete"
            )));
        }
        if want_every <= 0 {
            return Err(crate::error::ApiError::bad_request(
                "当前 RefreshInfo 里读不到周期；请同时给 every_minutes",
            ));
        }
        let every_lit = if want_every % 60 == 0 {
            format!("{} HOUR", want_every / 60)
        } else {
            format!("{want_every} MINUTE")
        };
        let sql = format!(
            "ALTER MATERIALIZED VIEW `{db}`.`{name}` REFRESH {want_method} ON SCHEDULE EVERY {every_lit}"
        );
        mysql::exec(&cfg, &sql).await.api_err()?;
        applied.push("schedule".to_string());
    }

    let mut sets: Vec<String> = Vec::new();
    if let Some(n) = body.refresh_partition_num {
        if prop_i64(&cur_props, "refresh_partition_num", 1) != n {
            sets.push(format!("\"refresh_partition_num\" = \"{n}\""));
        }
    }
    if let Some(g) = body.grace_period {
        if prop_i64(&cur_props, "grace_period", 0) != g {
            sets.push(format!("\"grace_period\" = \"{g}\""));
        }
    }
    if let Some(rw) = body.use_for_rewrite {
        if prop_bool(&cur_props, "use_for_rewrite", true) != rw {
            sets.push(format!(
                "\"use_for_rewrite\" = \"{}\"",
                if rw { "true" } else { "false" }
            ));
        }
    }
    if !sets.is_empty() {
        let sql = format!(
            "ALTER MATERIALIZED VIEW `{db}`.`{name}` SET ({})",
            sets.join(", ")
        );
        mysql::exec(&cfg, &sql).await.api_err()?;
        applied.push("properties".to_string());
    }

    drop_snapshot();
    Ok(Json(serde_json::json!({
        "ok": true, "action": "settings", "applied": applied,
        "status": status_of(&st, &cfg, &db, &name).await,
    })))
}

#[derive(Deserialize)]
struct HistQ {
    #[serde(default)]
    db: Option<String>,
    #[serde(default)]
    conn_id: Option<i64>,
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    hours: Option<i64>,
}

/// `GET /api/mv/{name}/tasks` —— 刷新历史（等价于在 Doris 里查 `tasks('type'='mv')`）。
async fn task_history(
    State(st): State<AppState>,
    Path(name): Path<String>,
    Query(q): Query<HistQ>,
) -> ApiResult<Json<serde_json::Value>> {
    check_name(&name)?;
    let db = pick_db(&DbQ {
        db: q.db.clone(),
        conn_id: q.conn_id,
    })?;
    let (_, cfg) = pick_conn(&st, q.conn_id).await?;
    let limit = q.limit.unwrap_or(50).clamp(1, 500);
    let hours = q.hours.unwrap_or(168).clamp(1, 24 * 90);
    let sql = format!(
        "SELECT TaskId, Status, CreateTime, StartTime, FinishTime, DurationMs, \
                RefreshMode, NeedRefreshPartitions, CompletedPartitions, Progress, \
                LastQueryId, COALESCE(ErrorMsg,'') \
         FROM tasks('type'='mv') \
         WHERE MvDatabaseName='{db}' AND MvName='{name}' \
           AND CreateTime >= date_sub(now(), INTERVAL {hours} HOUR) \
         ORDER BY CreateTime DESC LIMIT {limit}"
    );
    let rows = mysql::query_rows(&cfg, &sql).await.api_err()?;
    let items: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "task_id": r.first().cloned().unwrap_or_default(),
                "status": r.get(1).cloned().unwrap_or_default(),
                "create_time": r.get(2).cloned().unwrap_or_default(),
                "start_time": r.get(3).cloned().unwrap_or_default(),
                "finish_time": r.get(4).cloned().unwrap_or_default(),
                "duration_ms": r.get(5).and_then(|v| v.parse::<i64>().ok()).unwrap_or(0),
                "refresh_mode": r.get(6).cloned().unwrap_or_default(),
                "need_partitions": r.get(7).cloned().unwrap_or_default(),
                "done_partitions": r.get(8).cloned().unwrap_or_default(),
                "progress": r.get(9).cloned().unwrap_or_default(),
                "query_id": r.get(10).cloned().unwrap_or_default(),
                "error": r.get(11).cloned().unwrap_or_default(),
            })
        })
        .collect();
    Ok(Json(serde_json::json!({
        "ok": true, "name": name, "database": db, "hours": hours,
        "total": items.len(), "items": items,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn db_name_must_be_plain_identifier() {
        assert!(safe_ident("warehouses"));
        assert!(safe_ident("d2x_dwd"));
        assert!(!safe_ident("warehouses`; drop table x"));
        assert!(!safe_ident(""));
        assert!(!safe_ident("a-b"));
    }

    #[test]
    fn mv_properties_and_refresh_info_parse_for_settings() {
        let props =
            mv_property_map("{enable_nondeterministic_function=true, workload_group=wg_sync}");
        assert_eq!(
            props.get("workload_group").map(String::as_str),
            Some("wg_sync")
        );
        assert!(prop_bool(&props, "enable_nondeterministic_function", false));
        assert!(prop_bool(&props, "use_for_rewrite", true));
        assert_eq!(prop_i64(&props, "refresh_partition_num", 1), 1);
        let info =
            "BUILD IMMEDIATE REFRESH AUTO ON SCHEDULE EVERY 1 HOUR STARTS \"2026-12-12 03:50:00\"";
        assert_eq!(refresh_method_of(info), "AUTO");
        assert_eq!(every_minutes_of(info), Some(60));
        let complete = "BUILD IMMEDIATE REFRESH COMPLETE ON SCHEDULE EVERY 15 MINUTE";
        assert_eq!(refresh_method_of(complete), "COMPLETE");
        assert_eq!(every_minutes_of(complete), Some(15));
        assert_eq!(
            partition_type_of(
                "MTMVPartitionInfo{partitionType=FOLLOW_BASE_TABLE, partitionCol='GJAHR'}"
            ),
            "FOLLOW_BASE_TABLE"
        );
        assert_eq!(
            partition_type_of("MTMVPartitionInfo{partitionType=SELF_MANAGE}"),
            "SELF_MANAGE"
        );
    }
}
