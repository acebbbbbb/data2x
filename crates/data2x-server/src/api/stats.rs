//! 轻量可观测的 HTTP 面：概览卡片、分钟级序列、最慢/最易失败任务、告警规则 CRUD
//! 与 Prometheus 文本导出（`GET /metrics`，注意没有 `/api` 前缀）。
//!
//! 契约见 `docs/PLAN_V081_LIGHT.md` 第 1 章。几个实现取舍：
//! 1. p95 在 Rust 里排序算，不用 SQL 窗口函数：SQLite 的窗口函数可用，但这里一个
//!    任务最多几百条运行记录，内存排序更直白，也方便单测。
//! 2. 序列的降采样也在 Rust 里做（读原始分钟点后分桶平均）。采样表 7 天只有
//!    一万行左右，一次读回来比在 SQL 里写 `strftime` 分桶好读；60 秒档直接用原始点。
//! 3. 概览里的 `mv_fail` 要查 Doris 的 `tasks('type'='mv')`，这个表函数本身不便宜，
//!    所以做了 5 分钟缓存；查不到（没有 Doris、超时、版本差异）就返回 0，不让首页 500。
//! 4. 告警规则的校验全部在入口做（metric/op/threshold/for_secs/cooldown），
//!    坏规则不落库；引擎侧求值只负责「时间窗口 + 冷却」。

use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::Row;
use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// `mv_fail` 的缓存有效期：Doris 的 `tasks()` 是表函数，扫的是任务历史，
/// 安静时也要几百毫秒、活跃时能到 10 秒；首页每 30 秒轮询一次显然不能每次都查。
const MV_CACHE_TTL: Duration = Duration::from_secs(300);
/// 查 Doris 的超时上限。超过就当「读不到」，返回 0 并记 debug。
const MV_QUERY_TIMEOUT: Duration = Duration::from_secs(5);

/// 观测相关路由。`api/mod.rs` 已经把这个 Router merge 进控制面，不要重复挂。
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/stats/overview", get(overview))
        .route("/api/stats/series", get(series))
        .route("/api/stats/top", get(top))
        .route("/api/stats/rules", get(list_rules).post(create_rule))
        .route(
            "/api/stats/rules/{id}",
            put(update_rule).delete(delete_rule),
        )
        // Prometheus 抓取端点：按惯例不带 /api 前缀
        .route("/metrics", get(metrics))
}

// ────────────────────────────── 概览 ──────────────────────────────

#[derive(Debug, Serialize)]
struct NowOut {
    running: i64,
    queued: i64,
}

#[derive(Debug, Serialize)]
struct TodayOut {
    runs: i64,
    ok: i64,
    failed: i64,
    rows: i64,
}

#[derive(Debug, Serialize)]
struct ProcOut {
    rss_mb: f64,
    cpu_pct: f64,
}

#[derive(Debug, Serialize)]
struct HostOut {
    load1: f64,
    mem_avail_mb: f64,
}

#[derive(Debug, Serialize)]
struct SlowTop {
    job_id: i64,
    job_name: String,
    p95_ms: f64,
    runs: i64,
}

#[derive(Debug, Serialize)]
struct FailTop {
    job_id: i64,
    job_name: String,
    fails: i64,
    runs: i64,
}

#[derive(Debug, Serialize)]
struct OverviewOut {
    now: NowOut,
    today: TodayOut,
    proc: ProcOut,
    host: HostOut,
    slow_top: Vec<SlowTop>,
    fail_top: Vec<FailTop>,
    mv_fail: i64,
}

/// `GET /api/stats/overview`：首页卡片一次拿全，避免前端并发打五六个接口。
async fn overview(State(st): State<AppState>) -> ApiResult<Json<OverviewOut>> {
    let running = count_runs(&st, "RUNNING").await?;
    let queued = count_runs(&st, "PENDING").await?;

    let today_row = sqlx::query(
        "SELECT COUNT(*) AS runs, \
         COALESCE(SUM(CASE WHEN status = 'SUCCEEDED' THEN 1 ELSE 0 END), 0) AS ok, \
         COALESCE(SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END), 0) AS failed \
         FROM run WHERE date(started_at, 'localtime') = date('now', 'localtime')",
    )
    .fetch_one(&st.db)
    .await
    .api_err()?;
    let runs: i64 = today_row.get("runs");
    let ok: i64 = today_row.get("ok");
    let failed: i64 = today_row.get("failed");
    // 今日写入行数从 run_table 汇总；rows_written 允许为 NULL（老数据/中途失败），
    // SUM 前 COALESCE，否则一天全空时这里会读出 NULL 变成 500。
    let rows_today: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(rt.rows_written), 0) FROM run r \
         JOIN run_table rt ON rt.run_id = r.id \
         WHERE date(r.started_at, 'localtime') = date('now', 'localtime')",
    )
    .fetch_one(&st.db)
    .await
    .api_err()?;

    // 进程/主机水位取该指标最新一个采样点（采集是每分钟一次，最多旧一分钟）。
    let rss_mb = latest_sample(&st, "proc.rss_mb").await?;
    let cpu_pct = latest_sample(&st, "proc.cpu_pct").await?;
    let load1 = latest_sample(&st, "host.load1").await?;
    let mem_avail_mb = latest_sample(&st, "host.mem_avail_mb").await?;

    let slow_top = slow_top(&st, 7, 5).await?;
    let fail_top = fail_top(&st, 7, 5).await?;
    let mv_fail = mv_fail(&st).await;

    Ok(Json(OverviewOut {
        now: NowOut { running, queued },
        today: TodayOut {
            runs,
            ok,
            failed,
            rows: rows_today,
        },
        proc: ProcOut { rss_mb, cpu_pct },
        host: HostOut {
            load1,
            mem_avail_mb,
        },
        slow_top,
        fail_top,
        mv_fail,
    }))
}

async fn count_runs(st: &AppState, status: &str) -> ApiResult<i64> {
    sqlx::query_scalar("SELECT COUNT(*) FROM run WHERE status = ?")
        .bind(status)
        .fetch_one(&st.db)
        .await
        .api_err()
}

/// 某个指标的最新采样值；还没有样本（刚部署）时返回 0。
async fn latest_sample(st: &AppState, name: &str) -> ApiResult<f64> {
    let v: Option<f64> = sqlx::query_scalar(
        "SELECT CAST(value AS REAL) FROM stat_sample WHERE name = ? ORDER BY ts DESC LIMIT 1",
    )
    .bind(name)
    .fetch_optional(&st.db)
    .await
    .api_err()?;
    Ok(v.unwrap_or(0.0))
}

// ────────────────────────────── 最慢 / 最易失败 ──────────────────────────────

/// 最近 `days` 天按「单次运行耗时」的 p95 排序，取前 `limit` 个任务。
///
/// 耗时 = finished_at - started_at；没结束的 run 不参与（它可能还在跑，算出来没有意义）。
async fn slow_top(st: &AppState, days: i64, limit: i64) -> ApiResult<Vec<SlowTop>> {
    let modifier = format!("-{days} days");
    let rows = sqlx::query(
        "SELECT r.job_id, COALESCE(j.name, '') AS job_name, r.started_at, r.finished_at \
         FROM run r LEFT JOIN job j ON j.id = r.job_id \
         WHERE r.finished_at IS NOT NULL AND datetime(r.started_at) >= datetime('now', ?)",
    )
    .bind(&modifier)
    .fetch_all(&st.db)
    .await
    .api_err()?;

    // 按任务分组，逐个任务在内存里排序算 p95（见文件头取舍 1）。
    let mut per_job: BTreeMap<i64, (String, Vec<f64>)> = BTreeMap::new();
    for row in &rows {
        let job_id: i64 = row.get("job_id");
        let job_name: String = row.get("job_name");
        let started: String = row.get("started_at");
        let finished: String = row.get("finished_at");
        let Some(ms) = duration_ms(&started, &finished) else {
            continue;
        };
        per_job
            .entry(job_id)
            .or_insert_with(|| (job_name, Vec::new()))
            .1
            .push(ms);
    }

    let mut out: Vec<SlowTop> = per_job
        .into_iter()
        .map(|(job_id, (job_name, mut durations))| {
            let p95_ms = p95(&mut durations);
            SlowTop {
                job_id,
                job_name,
                p95_ms,
                runs: durations.len() as i64,
            }
        })
        .collect();
    out.sort_by(|a, b| b.p95_ms.total_cmp(&a.p95_ms));
    out.truncate(limit as usize);
    Ok(out)
}

/// 最近 `days` 天按失败次数排序，取前 `limit` 个任务（只统计确实失败过的）。
async fn fail_top(st: &AppState, days: i64, limit: i64) -> ApiResult<Vec<FailTop>> {
    let modifier = format!("-{days} days");
    let rows = sqlx::query(
        "SELECT r.job_id, COALESCE(j.name, '') AS job_name, \
         SUM(CASE WHEN r.status = 'FAILED' THEN 1 ELSE 0 END) AS fails, \
         COUNT(*) AS runs \
         FROM run r LEFT JOIN job j ON j.id = r.job_id \
         WHERE datetime(r.started_at) >= datetime('now', ?) \
         GROUP BY r.job_id, j.name \
         HAVING SUM(CASE WHEN r.status = 'FAILED' THEN 1 ELSE 0 END) > 0 \
         ORDER BY fails DESC, runs DESC LIMIT ?",
    )
    .bind(&modifier)
    .bind(limit)
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        out.push(FailTop {
            job_id: row.get("job_id"),
            job_name: row.get("job_name"),
            fails: row.get("fails"),
            runs: row.get("runs"),
        });
    }
    Ok(out)
}

/// RFC3339 起止时间 → 毫秒。解析失败 / 结束早于开始（时钟回拨）返回 None，
/// 由调用方跳过：历史脏数据不该让整个概览 500。
fn duration_ms(started: &str, finished: &str) -> Option<f64> {
    let a = DateTime::parse_from_rfc3339(started).ok()?;
    let b = DateTime::parse_from_rfc3339(finished).ok()?;
    let ms = (b - a).num_milliseconds();
    if ms < 0 {
        None
    } else {
        Some(ms as f64)
    }
}

/// 第 95 百分位（最近秩法）。样本少时退化成最大值，符合「看最慢那批」的直觉。
fn p95(values: &mut [f64]) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_by(f64::total_cmp);
    let idx = (((values.len() - 1) as f64) * 0.95).round() as usize;
    values[idx.min(values.len() - 1)]
}

// ────────────────────────────── 序列 ──────────────────────────────

#[derive(Debug, Deserialize)]
struct SeriesQ {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    from: Option<i64>,
    #[serde(default)]
    to: Option<i64>,
    #[serde(default)]
    step: Option<i64>,
}

/// `GET /api/stats/series?name=&label=&from=&to=&step=`
///
/// `step` 只接受 60 / 300 / 3600：60 直接返回原始分钟点，其它档在 Rust 里按桶
/// 取平均（桶起点对齐到 step 的整数倍）。默认最近 6 小时、5 分钟一档。
async fn series(State(st): State<AppState>, Query(q): Query<SeriesQ>) -> ApiResult<Json<Value>> {
    let name = q.name.as_deref().unwrap_or("").trim().to_string();
    if name.is_empty() {
        return Err(ApiError::bad_request("name 不能为空（如 proc.rss_mb）"));
    }
    let step = q.step.unwrap_or(300);
    if !matches!(step, 60 | 300 | 3600) {
        return Err(ApiError::bad_request("step 只能是 60 / 300 / 3600"));
    }
    let now = Utc::now().timestamp();
    let to = q.to.unwrap_or(now);
    let from = q.from.unwrap_or(to - 6 * 3600);
    if from >= to {
        return Err(ApiError::bad_request("from 必须小于 to（都是 unix 秒）"));
    }
    let label = q.label.unwrap_or_default().trim().to_string();

    let sql = if label.is_empty() {
        "SELECT ts, CAST(value AS REAL) AS value FROM stat_sample \
         WHERE name = ? AND ts >= ? AND ts <= ? ORDER BY ts"
    } else {
        "SELECT ts, CAST(value AS REAL) AS value FROM stat_sample \
         WHERE name = ? AND ts >= ? AND ts <= ? AND label = ? ORDER BY ts"
    };
    let mut query = sqlx::query(sql).bind(&name).bind(from).bind(to);
    if !label.is_empty() {
        query = query.bind(&label);
    }
    let rows = query.fetch_all(&st.db).await.api_err()?;
    let samples: Vec<(i64, f64)> = rows
        .iter()
        .map(|r| (r.get::<i64, _>("ts"), r.get::<f64, _>("value")))
        .collect();

    let points = if step == 60 {
        raw_points(&samples)
    } else {
        bucket_points(&samples, step)
    };
    Ok(Json(json!({
        "name": name,
        "label": label,
        "points": points,
    })))
}

/// 原始分钟点：同一 ts 若有多行（多 label 汇总查询时可能出现）保留最后一行。
fn raw_points(samples: &[(i64, f64)]) -> Vec<(i64, f64)> {
    let mut by_ts: BTreeMap<i64, f64> = BTreeMap::new();
    for (ts, value) in samples {
        by_ts.insert(*ts, *value);
    }
    by_ts.into_iter().collect()
}

/// 按 `step` 秒分桶取平均，桶起点是 `ts - ts % step`。只返回有数据的桶，
/// 不补空点——前端 polyline 遇到间隔会自然连过去。
fn bucket_points(samples: &[(i64, f64)], step: i64) -> Vec<(i64, f64)> {
    if step <= 0 {
        return Vec::new();
    }
    let mut buckets: BTreeMap<i64, (f64, i64)> = BTreeMap::new();
    for (ts, value) in samples {
        let key = ts - ts.rem_euclid(step);
        let slot = buckets.entry(key).or_insert((0.0, 0));
        slot.0 += *value;
        slot.1 += 1;
    }
    buckets
        .into_iter()
        .map(|(ts, (sum, n))| (ts, sum / n as f64))
        .collect()
}

// ────────────────────────────── TOP ──────────────────────────────

#[derive(Debug, Deserialize)]
struct TopQ {
    #[serde(default)]
    by: Option<String>,
    #[serde(default)]
    days: Option<i64>,
    #[serde(default)]
    limit: Option<i64>,
}

/// `GET /api/stats/top?by=slow|fail&days=7&limit=10`
async fn top(State(st): State<AppState>, Query(q): Query<TopQ>) -> ApiResult<Json<Value>> {
    let by =
        q.by.unwrap_or_else(|| "slow".to_string())
            .to_ascii_lowercase();
    // 天数和条数做了上界：days 太大扫整张 run 表，limit 太大一次返回几千行没意义。
    let days = q.days.unwrap_or(7).clamp(1, 90);
    let limit = q.limit.unwrap_or(10).clamp(1, 50);
    let items = match by.as_str() {
        "slow" => json!(slow_top(&st, days, limit).await?),
        "fail" => json!(fail_top(&st, days, limit).await?),
        other => {
            return Err(ApiError::bad_request(format!(
                "by 只能是 slow 或 fail，收到：{other}"
            )))
        }
    };
    Ok(Json(json!({
        "by": by,
        "days": days,
        "limit": limit,
        "items": items,
    })))
}

// ────────────────────────────── Doris 物化视图失败数 ──────────────────────────────

fn mv_cache() -> &'static Mutex<Option<(Instant, i64)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, i64)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

/// 当天 Doris 物化视图刷新失败的任务数。
///
/// 为什么不是 0 成本：`tasks('type'='mv')` 是 Doris 的表函数，扫任务历史；
/// 所以带 5 分钟缓存 + 5 秒超时，读不到就返回 0（首页不能因为 Doris 慢而挂）。
async fn mv_fail(st: &AppState) -> i64 {
    {
        let guard = mv_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, value)) = *guard {
            if at.elapsed() < MV_CACHE_TTL {
                return value;
            }
        }
    }
    let value = match mv_fail_query(st).await {
        Ok(v) => v,
        Err(e) => {
            tracing::debug!("读取 Doris 物化视图失败任务数失败（按 0 处理）：{e:#}");
            0
        }
    };
    *mv_cache().lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), value));
    value
}

async fn mv_fail_query(st: &AppState) -> anyhow::Result<i64> {
    // 与 api/metrics.rs、api/mv.rs 同一条取连接规则：id 最小的 Doris 连接。
    let conn_id: Option<i64> =
        sqlx::query_scalar("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
            .fetch_optional(&st.db)
            .await?;
    let Some(conn_id) = conn_id else {
        return Ok(0);
    };
    let cfg = crate::api::connections::load_cfg(&st.db, conn_id)
        .await
        .map_err(|e| anyhow::anyhow!("{}", e.message))?;
    // 时间串由服务端生成，不含用户输入；Doris 的 tasks() 不接受绑定参数。
    let since = chrono::Local::now().format("%Y-%m-%d 00:00:00").to_string();
    let sql = format!(
        "SELECT COUNT(*) FROM tasks('type'='mv') \
         WHERE UPPER(Status) = 'FAILED' AND CreateTime >= '{since}'"
    );
    match tokio::time::timeout(MV_QUERY_TIMEOUT, crate::meta::mysql::query_once(&cfg, &sql)).await {
        Ok(Ok((_cols, rows))) => Ok(rows
            .first()
            .and_then(|r| r.first())
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(0)),
        Ok(Err(e)) => Err(e),
        Err(_) => anyhow::bail!(
            "Doris tasks('type'='mv') 查询超过 {} 秒",
            MV_QUERY_TIMEOUT.as_secs()
        ),
    }
}

// ────────────────────────────── 告警规则 CRUD ──────────────────────────────

#[derive(Debug, Serialize)]
struct RuleOut {
    id: i64,
    name: String,
    metric: String,
    label: String,
    op: String,
    threshold: f64,
    for_secs: i64,
    cooldown: i64,
    channels: String,
    message: String,
    enabled: bool,
    last_fired: i64,
    created_at: String,
    updated_at: String,
}

fn rule_out(r: &sqlx::sqlite::SqliteRow) -> RuleOut {
    RuleOut {
        id: r.get("id"),
        name: r.get("name"),
        metric: r.get("metric"),
        label: r.get("label"),
        op: r.get("op"),
        threshold: r.get("threshold"),
        for_secs: r.get("for_secs"),
        cooldown: r.get("cooldown"),
        channels: r.get("channels"),
        message: r.get("message"),
        enabled: r.get::<i64, _>("enabled") != 0,
        last_fired: r.get("last_fired"),
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
    }
}

async fn load_rule(db: &sqlx::SqlitePool, id: i64) -> ApiResult<RuleOut> {
    let row = sqlx::query("SELECT * FROM stat_rule WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .api_err()?
        .ok_or_else(|| ApiError::not_found("告警规则不存在"))?;
    Ok(rule_out(&row))
}

/// 新增/编辑规则入参。字段都按 `Option` 收，缺省值在 [`RuleIn::into_def`] 里补，
/// 这样 POST（缺省=默认值）和 PUT（缺省=不改）能共用同一套校验。
#[derive(Debug, Deserialize)]
struct RuleIn {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    metric: Option<String>,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    op: Option<String>,
    #[serde(default)]
    threshold: Option<f64>,
    #[serde(default)]
    for_secs: Option<i64>,
    #[serde(default)]
    cooldown: Option<i64>,
    #[serde(default)]
    channels: Option<String>,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    enabled: Option<bool>,
}

/// 已经归一化、可直接写库的规则定义。
struct RuleDef {
    name: String,
    metric: String,
    label: String,
    op: String,
    threshold: f64,
    for_secs: i64,
    cooldown: i64,
    channels: String,
    message: String,
    enabled: Option<bool>,
}

impl RuleIn {
    /// 校验并归一。契约要求的四条硬校验都在这里：metric 非空、op ∈ gt/lt、
    /// threshold 是数字、for_secs/cooldown > 0。
    fn into_def(self) -> ApiResult<RuleDef> {
        let metric = self.metric.unwrap_or_default().trim().to_string();
        if metric.is_empty() {
            return Err(ApiError::bad_request("metric 不能为空（如 proc.rss_mb）"));
        }
        let op = self.op.unwrap_or_default().trim().to_ascii_lowercase();
        if op != "gt" && op != "lt" {
            return Err(ApiError::bad_request("op 只能是 gt 或 lt"));
        }
        let threshold = self
            .threshold
            .ok_or_else(|| ApiError::bad_request("threshold 必须是数字"))?;
        if !threshold.is_finite() {
            return Err(ApiError::bad_request("threshold 必须是有限数字"));
        }
        let for_secs = self.for_secs.unwrap_or(300);
        if for_secs <= 0 {
            return Err(ApiError::bad_request("for_secs 必须大于 0（秒）"));
        }
        let cooldown = self.cooldown.unwrap_or(3600);
        if cooldown <= 0 {
            return Err(ApiError::bad_request("cooldown 必须大于 0（秒）"));
        }
        let name = self.name.unwrap_or_default().trim().to_string();
        // 名字只是给人看的，没填就用指标名兜底，避免列表里出现空标题。
        let name = if name.is_empty() {
            metric.clone()
        } else {
            name
        };
        Ok(RuleDef {
            name,
            metric,
            label: self.label.unwrap_or_default().trim().to_string(),
            op,
            threshold,
            for_secs,
            cooldown,
            channels: normalize_channels(self.channels.unwrap_or_default()),
            message: self.message.unwrap_or_default(),
            enabled: self.enabled,
        })
    }
}

/// 渠道 id 串归一：去空白、丢空项、重新用逗号拼接；空串保持空（= 用默认渠道）。
fn normalize_channels(raw: String) -> String {
    let ids: Vec<&str> = raw
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    ids.join(",")
}

async fn list_rules(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query("SELECT * FROM stat_rule ORDER BY id")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    let items: Vec<RuleOut> = rows.iter().map(rule_out).collect();
    Ok(Json(json!({ "items": items })))
}

async fn create_rule(
    State(st): State<AppState>,
    Json(inp): Json<RuleIn>,
) -> ApiResult<Json<RuleOut>> {
    let def = inp.into_def()?;
    let ts = crate::db::now();
    let res = sqlx::query(
        "INSERT INTO stat_rule (name, metric, label, op, threshold, for_secs, cooldown, \
         channels, message, enabled, last_fired, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
    )
    .bind(&def.name)
    .bind(&def.metric)
    .bind(&def.label)
    .bind(&def.op)
    .bind(def.threshold)
    .bind(def.for_secs)
    .bind(def.cooldown)
    .bind(&def.channels)
    .bind(&def.message)
    .bind(def.enabled.unwrap_or(true) as i64)
    .bind(&ts)
    .bind(&ts)
    .execute(&st.db)
    .await
    .api_err()?;
    Ok(Json(load_rule(&st.db, res.last_insert_rowid()).await?))
}

async fn update_rule(
    State(st): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<i64>,
    Json(inp): Json<RuleIn>,
) -> ApiResult<Json<RuleOut>> {
    let def = inp.into_def()?;
    // enabled 用 COALESCE：请求里没带就保持原值，不会「编辑一次把停用的规则偷偷启用」。
    let res = sqlx::query(
        "UPDATE stat_rule SET name = ?, metric = ?, label = ?, op = ?, threshold = ?, \
         for_secs = ?, cooldown = ?, channels = ?, message = ?, \
         enabled = COALESCE(?, enabled), updated_at = ? WHERE id = ?",
    )
    .bind(&def.name)
    .bind(&def.metric)
    .bind(&def.label)
    .bind(&def.op)
    .bind(def.threshold)
    .bind(def.for_secs)
    .bind(def.cooldown)
    .bind(&def.channels)
    .bind(&def.message)
    .bind(def.enabled.map(|b| b as i64))
    .bind(crate::db::now())
    .bind(id)
    .execute(&st.db)
    .await
    .api_err()?;
    if res.rows_affected() == 0 {
        return Err(ApiError::not_found("告警规则不存在"));
    }
    Ok(Json(load_rule(&st.db, id).await?))
}

async fn delete_rule(
    State(st): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<i64>,
) -> ApiResult<Json<Value>> {
    let res = sqlx::query("DELETE FROM stat_rule WHERE id = ?")
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    if res.rows_affected() == 0 {
        return Err(ApiError::not_found("告警规则不存在"));
    }
    Ok(Json(json!({ "ok": true })))
}

// ────────────────────────────── Prometheus ──────────────────────────────

/// 从请求头提取 `/metrics` 访问令牌：`Authorization: Bearer <token>` 或 `x-d2x-token: <token>`。
/// 只从请求头读取，不接受 query（避免令牌进访问日志/Referer）。
fn metrics_token_from_headers(headers: &HeaderMap) -> Option<String> {
    if let Some(v) = headers.get("x-d2x-token").and_then(|v| v.to_str().ok()) {
        let t = v.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    let v = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())?
        .trim();
    let rest = v
        .strip_prefix("Bearer ")
        .or_else(|| v.strip_prefix("bearer "))?
        .trim();
    if rest.is_empty() {
        None
    } else {
        Some(rest.to_string())
    }
}

/// 常量时间比较，避免按字节提前返回给令牌猜测留时间差。
fn metrics_ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 纯函数版鉴权，便于单测：`expected` 为空 = 未开启令牌保护（兼容默认 Prometheus 抓取）。
fn metrics_authorized_with(expected: &str, headers: &HeaderMap) -> bool {
    let expected = expected.trim();
    if expected.is_empty() {
        return true;
    }
    match metrics_token_from_headers(headers) {
        Some(t) => metrics_ct_eq(&t, expected),
        None => false,
    }
}

/// 读取 `DATA2X_METRICS_TOKEN`（可选）。设置后匿名抓取 `/metrics` 返回 401，
/// Prometheus 侧需用 `bearer_token` 或 `x-d2x-token` header 提供同一令牌；
/// 未设置时保持原有公开抓取行为（建议同时在反向代理层限制来源网段）。
fn metrics_authorized(headers: &HeaderMap) -> bool {
    let expected = std::env::var("DATA2X_METRICS_TOKEN").unwrap_or_default();
    metrics_authorized_with(&expected, headers)
}

/// `GET /metrics`：Prometheus 文本格式。
///
/// 返回 `text/plain; version=0.0.4`。渲染逻辑在 `engine::stats::prometheus`
/// （异步查库），这里只负责 HTTP 头，便于以后换成 `metrics` crate 也不用动路由。
/// 安全（SEC-01）：可通过 `DATA2X_METRICS_TOKEN` 开启令牌保护。
async fn metrics(State(st): State<AppState>, headers: HeaderMap) -> Response {
    if !metrics_authorized(&headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "metrics 需要访问令牌（DATA2X_METRICS_TOKEN）" })),
        )
            .into_response();
    }
    let body = crate::engine::stats::prometheus(&st).await;
    (
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        body,
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// SEC-01：`/metrics` 令牌保护（纯函数口径）：未设置令牌时兼容公开抓取；
    /// 设置后必须 Bearer 或 x-d2x-token 完全一致，query/错误令牌一律拒绝。
    #[test]
    fn metrics_token_auth_is_optional_and_constant_time_compared() {
        let empty = HeaderMap::new();
        assert!(
            metrics_authorized_with("", &empty),
            "未设置令牌时应保持公开"
        );
        assert!(metrics_authorized_with("   ", &empty));

        assert!(!metrics_authorized_with("s3cret", &empty));
        let mut h = HeaderMap::new();
        h.insert("x-d2x-token", "wrong".parse().unwrap());
        assert!(!metrics_authorized_with("s3cret", &h));
        h.insert("x-d2x-token", "s3cret".parse().unwrap());
        assert!(metrics_authorized_with("s3cret", &h));

        let mut h = HeaderMap::new();
        h.insert(header::AUTHORIZATION, "Bearer s3cret".parse().unwrap());
        assert!(metrics_authorized_with("s3cret", &h));
        h.insert(
            header::AUTHORIZATION,
            "Bearer s3cret-longer".parse().unwrap(),
        );
        assert!(!metrics_authorized_with("s3cret", &h));
        // 无 Bearer 前缀 / 空令牌一律拒绝
        h.insert(header::AUTHORIZATION, "s3cret".parse().unwrap());
        assert!(!metrics_authorized_with("s3cret", &h));
        h.insert(header::AUTHORIZATION, "Bearer ".parse().unwrap());
        assert!(!metrics_authorized_with("s3cret", &h));
    }

    /// p95 与分桶降采样都是纯函数，最容易在重构时被悄悄改坏：
    /// p95 用最近秩法（10 个点 → 第 10 个），分桶按 step 对齐后取平均。
    #[test]
    fn p95_and_bucket_avg_are_computed_in_rust() {
        let mut durations = vec![1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0];
        assert_eq!(p95(&mut durations), 10.0);
        let mut single = vec![42.0];
        assert_eq!(p95(&mut single), 42.0);
        let mut empty: Vec<f64> = Vec::new();
        assert_eq!(p95(&mut empty), 0.0);

        // 300 秒一档：0/60 归到 0（平均 2），300/359 归到 300（平均 12）
        let points = bucket_points(&[(0, 1.0), (60, 3.0), (300, 10.0), (359, 14.0)], 300);
        assert_eq!(points, vec![(0, 2.0), (300, 12.0)]);
        // 60 秒档走原始点，重复 ts 保留最后一个
        assert_eq!(
            raw_points(&[(60, 1.0), (60, 2.0), (120, 3.0)]),
            vec![(60, 2.0), (120, 3.0)]
        );

        // 起止时间解析失败不能 panic（历史脏数据）
        assert!(duration_ms("not-a-time", "2026-12-05T00:00:00+08:00").is_none());
        assert!(
            duration_ms("2026-12-05T00:00:00+08:00", "2026-12-05T00:01:00+08:00") == Some(60_000.0)
        );
    }
}
