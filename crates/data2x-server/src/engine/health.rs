//! 数据健康巡检：回答「数据是不是新的、数量对不对、下游 MV 有没有卡住」。
//!
//! 为什么需要它（2026-12-05 事故的直接教训）：`run` 只记录「任务有没有跑完」，
//! 所以 BILLING 的物化视图连续 17 次刷新失败、数据停更 8 小时，同一时间所有 run
//! 却全是 SUCCESS——控制面没有任何地方能看出问题。这个模块把「数据」当成一等监控
//! 对象：
//!
//! 1. **对象** 有两类：`table`（受契约管理的目标表）与 `mv`（Doris 里的物化视图，
//!    它们由 Doris 自己的调度器刷新，完全不经过 DATA2X 的 run）。
//! 2. **指标** 每次采样落一行 `data_health`：行数、主键去重数、数据时间滞后、
//!    MV 状态/最近成功时间/近 1 小时失败次数、源端行数（对账）。
//! 3. **判定** 红色 = 必须处理（MV 状态异常、数据滞后超过契约、目标为空、
//!    与源端差太远）；黄色 = 需要关注（最近一次刷新失败、行数环比掉太多）。
//! 4. **告警** 走已有的企业微信/钉钉/飞书通道（`notify::send_alert`），同一个
//!    对象同一个问题在 [`ALERT_COOLDOWN`] 内只发一次，避免刷屏。
//!
//! 实现约束：
//! - 巡检由调度循环每 15 秒调一次，靠 [`LAST_TICK`] 节流到每 [`DEFAULT_SAMPLE_SECS`]
//!   秒一轮；任何一步失败只 warn，绝不影响任务调度。
//! - MV 的元数据在 Doris 的表函数 `mv_infos()` / `tasks()` 里，查询失败（老版本、
//!   没有 Doris 连接）就当本轮没采到，不阻塞表契约的采样。
//! - 源端对账走 HANA 的阻塞客户端，必须 `spawn_blocking`，不能卡住 async 运行时。

use crate::api::connections::load_cfg;
use crate::state::AppState;
use anyhow::anyhow;
use sqlx::Row;
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};

/// 两轮采样之间的最小间隔（秒）。15 分钟足够发现「停更」，又不会给 Doris 压力。
const DEFAULT_SAMPLE_SECS: i64 = 900;
/// 采样保留 90 天：足够回答「上周这个表的行数是多少」。
const KEEP_SECS: i64 = 90 * 86_400;
/// 同一个对象同一个状态在这段时间内只提醒一次（秒）。
/// 状态**发生变化**（黄→红、红→黄）会立刻推送，不受这个冷却限制；
/// 状态一直不变就每 6 小时提醒一次——否则一条常驻红项每 30 分钟推一次，
/// 一晚上十几条，人就把它屏蔽了，真出事反而看不见。
const ALERT_REMIND_SECS: i64 = 6 * 3600;
/// 接口里没给库名时的默认值（和 `stats` 保持一致）。
const DEFAULT_MV_DB: &str = crate::meta::DEFAULT_DORIS_DB;

/// 上一轮采样占用的时间槽。0 表示本进程还没采过。
static LAST_TICK: AtomicI64 = AtomicI64::new(0);

/// 是否已经尝试过「首次自动建契约」。只做一次，失败也不重试（避免刷日志）。
static SEEDED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 当前 unix 秒（本地时区不影响时间戳）。
pub fn now_secs() -> i64 {
    chrono::Local::now().timestamp()
}

// ── 数据契约 ────────────────────────────────────────────────────────────────

/// 一条数据契约：对一张表「多新算正常、数量掉多少算异常、和谁对账」。
#[derive(Debug, Clone, Default)]
pub struct Contract {
    pub kind: String,
    pub conn_id: i64,
    pub schema: String,
    pub tbl: String,
    pub date_col: String,
    pub key_cols: String,
    pub max_lag_secs: i64,
    pub row_delta_pct: f64,
    pub src_conn_id: i64,
    pub src_schema: String,
    pub src_tbl: String,
}

impl Contract {
    /// 对象键，用于告警去重与日志。
    pub fn object(&self) -> String {
        if self.kind == "mv" {
            format!("mv:{}", self.tbl)
        } else {
            format!("table:{}.{}", self.schema, self.tbl)
        }
    }
}

// ── 一次采样的结果 ──────────────────────────────────────────────────────────

/// 一个对象在某一时刻的体检结果。字段与 `data_health` 表一一对应。
#[derive(Debug, Clone, Default)]
pub struct Sample {
    pub kind: String,
    pub conn_id: i64,
    pub schema: String,
    pub tbl: String,
    pub rows: i64,
    pub key_rows: i64,
    pub freshness_secs: i64,
    pub state: String,
    pub last_ok_ts: i64,
    pub fails_1h: i64,
    pub src_rows: i64,
    pub status: String,
    pub detail: String,
}

impl Sample {
    fn object(&self) -> String {
        if self.kind == "mv" {
            format!("mv:{}", self.tbl)
        } else {
            format!("table:{}.{}", self.schema, self.tbl)
        }
    }
}

// ── 调度入口 ────────────────────────────────────────────────────────────────

/// 调度循环每轮调用（内部按 15 分钟节流）。
///
/// 顺序固定：先采样写库，再用本轮样本做判定和告警——反过来会拿上一轮的数据判定，
/// 第一次部署时又会因为库里没有样本而静默。
pub async fn tick(state: &AppState) {
    let now = now_secs();
    let slot = now - now.rem_euclid(sample_secs());
    let last = LAST_TICK.load(Ordering::Relaxed);
    if slot == last {
        return;
    }
    if LAST_TICK
        .compare_exchange(last, slot, Ordering::Relaxed, Ordering::Relaxed)
        .is_err()
    {
        return;
    }

    // 第一次启动且一条契约都没有时，给「启用中任务的目标表」自动建契约。
    // 为什么要有这一步：v0.9.0 的教训是「能力做了但配置为 0」，等于没做。
    seed_if_empty(state).await;

    match sample_all(state).await {
        Ok(n) => tracing::info!("数据健康：本轮采集 {n} 个对象"),
        Err(e) => tracing::warn!("数据健康采集失败: {e:#}"),
    }
    match evaluate(state).await {
        Ok(n) if n > 0 => tracing::warn!("数据健康：本轮触发 {n} 条告警"),
        Ok(_) => {}
        Err(e) => tracing::warn!("数据健康判定失败: {e:#}"),
    }
    if let Err(e) = prune(state).await {
        tracing::warn!("数据健康清理失败: {e:#}");
    }
}

fn sample_secs() -> i64 {
    std::env::var("DATA2X_HEALTH_SECS")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|v| *v >= 60)
        .unwrap_or(DEFAULT_SAMPLE_SECS)
}

// ── 采集 ────────────────────────────────────────────────────────────────────

/// 采集一轮：所有启用契约的表 + Doris 里的全部物化视图。
/// 返回成功采集的对象数（失败的只 warn，不中断整轮）。
pub async fn sample_all(state: &AppState) -> anyhow::Result<usize> {
    let ts = now_secs();
    let mut samples: Vec<Sample> = Vec::new();

    // 物化视图：即使没有配置契约也要采——它们最容易被忽视（不经过我们的 run）。
    match doris_cfg(state).await {
        Ok(cfg) => {
            let db = cfg
                .database
                .as_deref()
                .map(str::trim)
                .filter(|d| !d.is_empty())
                .unwrap_or(DEFAULT_MV_DB)
                .to_string();
            match sample_mvs(&cfg, ts).await {
                Ok(mut v) => {
                    // 上一轮还是红/黄、这一轮连对象都不见了 → 被 DROP / 改名了，补终态样本。
                    v.extend(closed_mv_samples(state, &db, &v).await);
                    samples.append(&mut v)
                }
                Err(e) => tracing::warn!("采集 Doris 物化视图健康失败: {e:#}"),
            }
        }
        Err(e) => tracing::warn!("数据健康：没有可用的 Doris 连接（{e:#}），跳过物化视图"),
    }

    for c in load_contracts(state).await.unwrap_or_default() {
        if c.kind == "mv" {
            continue;
        }
        match sample_table(state, &c, ts).await {
            Ok(s) => samples.push(s),
            Err(e) => tracing::warn!("采集 {}.{} 健康失败: {e:#}", c.schema, c.tbl),
        }
    }

    let n = samples.len();
    for s in samples {
        let _ = sqlx::query(
            "INSERT OR REPLACE INTO data_health
             (ts, kind, conn_id, schema, tbl, rows, key_rows, freshness_secs, state,
              last_ok_ts, fails_1h, src_rows, status, detail)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(ts)
        .bind(&s.kind)
        .bind(s.conn_id)
        .bind(&s.schema)
        .bind(&s.tbl)
        .bind(s.rows)
        .bind(s.key_rows)
        .bind(s.freshness_secs)
        .bind(&s.state)
        .bind(s.last_ok_ts)
        .bind(s.fails_1h)
        .bind(s.src_rows)
        .bind(&s.status)
        .bind(&s.detail)
        .execute(&state.db)
        .await;
    }
    Ok(n)
}

/// 取 Doris 连接：优先取第一条 `kind = 'doris'` 的连接。
async fn doris_cfg(state: &AppState) -> anyhow::Result<crate::meta::ConnCfg> {
    let id: i64 = sqlx::query_scalar::<_, i64>(
        "SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1",
    )
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| anyhow!("还没有 Doris 连接"))?;
    load_cfg(&state.db, id)
        .await
        .map_err(|e| anyhow!("加载 Doris 连接 {id} 失败：{}", e.message))
}

/// 采集 Doris 的全部物化视图。
async fn sample_mvs(cfg: &crate::meta::ConnCfg, ts: i64) -> anyhow::Result<Vec<Sample>> {
    let db = cfg
        .database
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .unwrap_or(DEFAULT_MV_DB);
    // mv_infos() 的列在 4.x 是稳定的；只取需要的四列，QuerySql 很大，别拉。
    let sql = format!(
        r#"SELECT Name, State, RefreshState, SyncWithBaseTables FROM mv_infos("database"="{db}")"#
    );
    let rows = crate::meta::mysql::query_rows(cfg, &sql).await?;

    // 近 2 小时的任务历史，在 Rust 里聚合成「最近成功时间 / 近 1 小时失败次数」。
    // 为什么不写 GROUP BY：tasks() 是表函数，聚合写法在版本间差异大，拉原始行更稳。
    let mut last_ok: HashMap<String, i64> = HashMap::new();
    let mut fails: HashMap<String, i64> = HashMap::new();
    let tsql = format!(
        r#"SELECT MvName, Status, FinishTime, CreateTime FROM tasks("type"="mv")
           WHERE MvDatabaseName = '{db}' AND CreateTime >= date_sub(now(), INTERVAL 2 HOUR)"#
    );
    if let Ok(tasks) = crate::meta::mysql::query_rows(cfg, &tsql).await {
        for t in tasks {
            let (Some(name), Some(status)) = (t.first(), t.get(1)) else {
                continue;
            };
            if status.eq_ignore_ascii_case("SUCCESS") {
                if let Some(v) = t.get(2).and_then(|s| parse_ts(s)) {
                    let e = last_ok.entry(name.clone()).or_insert(0);
                    if v > *e {
                        *e = v;
                    }
                }
            } else if status.eq_ignore_ascii_case("FAILED") {
                if let Some(v) = t.get(3).and_then(|s| parse_ts(s)) {
                    if ts - v <= 3_600 {
                        *fails.entry(name.clone()).or_insert(0) += 1;
                    }
                }
            }
        }
    }

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let name = r.first().cloned().unwrap_or_default();
        if name.is_empty() {
            continue;
        }
        let state = r.get(1).cloned().unwrap_or_default();
        // INIT 是「首次构建还没完」的瞬态。重建 MV 时临时 MV 会被扫到，等它被
        // REPLACE 成正式 MV 后旧名字再也不会出现在 mv_infos 里——那份 INIT 红样本
        // 就成了「永远的最新样本」，告警每 6 小时重复一次（2026-12-12 事故）。
        // 构建失败会变 FAIL / SCHEMA_CHANGE，下一轮照样能报红，所以直接跳过。
        if is_building_state(&state) {
            continue;
        }
        let refresh = r.get(2).cloned().unwrap_or_default();
        let fail = *fails.get(&name).unwrap_or(&0);
        let ok = *last_ok.get(&name).unwrap_or(&0);
        // 行数用 COUNT(*)：MV 是 DUPLICATE/UNIQUE 表，COUNT 走元数据，几十毫秒。
        let cnt_sql = format!(
            "SELECT COUNT(*) FROM `{}`.`{}`",
            db,
            name.replace('`', "``")
        );
        let n = crate::meta::mysql::scalar_i64(cfg, &cnt_sql)
            .await
            .unwrap_or(-1);
        let (status, detail) = mv_status(&state, &refresh, fail, ok, ts);
        out.push(Sample {
            kind: "mv".into(),
            conn_id: 0,
            schema: db.to_string(),
            tbl: name,
            rows: n,
            key_rows: -1,
            freshness_secs: -1,
            state,
            last_ok_ts: ok,
            fails_1h: fail,
            src_rows: -1,
            status: status.into(),
            detail,
        });
    }
    Ok(out)
}

/// INIT 是首次构建的瞬态状态，不产生健康样本（见 sample_mvs 里的注释）。
fn is_building_state(state: &str) -> bool {
    state.eq_ignore_ascii_case("INIT")
}

/// 「对象已经不存在」的终态样本：绿色 + state=GONE。
///
/// 为什么要写：告警判定取的是「每个对象的最新样本」。对象被 DROP / 改名后不会再有
/// 新样本，最后那条红样本就永远是「最新」，于是告警永远无法恢复、还会按提醒间隔反复推。
/// 补一条绿色终态让 evaluate 走 record_recovery 关掉告警；state=GONE 让列表页把它隐藏。
fn gone_mv_sample(db: &str, tbl: &str) -> Sample {
    Sample {
        kind: "mv".into(),
        conn_id: 0,
        schema: db.to_string(),
        tbl: tbl.to_string(),
        rows: -1,
        key_rows: -1,
        freshness_secs: -1,
        state: "GONE".into(),
        last_ok_ts: 0,
        fails_1h: 0,
        src_rows: -1,
        status: "green".into(),
        detail: "物化视图已不存在（已自动关闭告警，记录随 90 天历史一起清理）".into(),
    }
}

/// 找出「最新样本非绿、但本轮已不在 mv_infos 里」的 MV，补 GONE 终态样本。
///
/// 只处理最新样本非绿的对象：正常对象每轮都有新样本，不做无谓写入。
async fn closed_mv_samples(state: &AppState, db: &str, current: &[Sample]) -> Vec<Sample> {
    let alive: std::collections::HashSet<&str> = current.iter().map(|s| s.tbl.as_str()).collect();
    let sql = "SELECT h.tbl FROM data_health h
               WHERE h.kind='mv' AND h.schema=?
                 AND h.ts = (SELECT MAX(d.ts) FROM data_health d
                             WHERE d.kind='mv' AND d.schema=h.schema AND d.tbl=h.tbl)
                 AND h.status <> 'green'";
    let prev: Vec<String> = match sqlx::query_scalar::<_, String>(sql)
        .bind(db)
        .fetch_all(&state.db)
        .await
    {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!("数据健康：查询已消失的物化视图失败: {e:#}");
            return Vec::new();
        }
    };
    prev.into_iter()
        .filter(|t| !alive.contains(t.as_str()))
        .map(|t| gone_mv_sample(db, &t))
        .collect()
}

/// 判定一个物化视图的健康状态。
///
/// 关键教训：`State != NORMAL`（典型是 `SCHEMA_CHANGE`）说明基表做过 schema change，
/// Doris 不会自愈，只能 DROP 重建——这是红色且必须人工处理。
fn mv_status(
    state: &str,
    refresh: &str,
    fails_1h: i64,
    last_ok: i64,
    now: i64,
) -> (&'static str, String) {
    if !state.eq_ignore_ascii_case("NORMAL") {
        return (
            "red",
            format!("MV 状态 {state}（基表做过 schema change 后 Doris 不会自愈，需要 DROP 重建）"),
        );
    }
    if refresh.eq_ignore_ascii_case("FAIL") {
        if fails_1h >= 2 {
            return (
                "red",
                format!("最近一次刷新失败，近 1 小时失败 {fails_1h} 次"),
            );
        }
        return ("yellow", "最近一次刷新失败".to_string());
    }
    if last_ok > 0 {
        let lag = now - last_ok;
        if lag > 3 * 3_600 {
            return (
                "red",
                format!("已经 {} 没有刷新成功（物化视图可能已经停更）", fmt_dur(lag)),
            );
        }
    }
    ("green", String::new())
}

/// 采集一张受契约管理的目标表。
async fn sample_table(state: &AppState, c: &Contract, ts: i64) -> anyhow::Result<Sample> {
    let cfg = load_cfg(&state.db, c.conn_id)
        .await
        .map_err(|e| anyhow!("加载连接 {} 失败：{}", c.conn_id, e.message))?;
    let schema = quote_ident(&c.schema);
    let tbl = quote_ident(&c.tbl);

    let rows =
        crate::meta::mysql::scalar_i64(&cfg, &format!("SELECT COUNT(*) FROM {schema}.{tbl}"))
            .await
            .unwrap_or(-1);

    // 主键去重数：只对配置了 key_cols 的表查，而且是 GROUP BY 而不是 COUNT(DISTINCT)，
    // 后者在 Doris 上会把整列拉进内存；GROUP BY 走的是分区内的聚合。
    let key_rows = if c.key_cols.trim().is_empty() {
        -1
    } else {
        let cols = c
            .key_cols
            .split(',')
            .map(|s| quote_ident(s.trim()))
            .collect::<Vec<_>>()
            .join(", ");
        crate::meta::mysql::scalar_i64(
            &cfg,
            &format!("SELECT COUNT(*) FROM (SELECT {cols} FROM {schema}.{tbl} GROUP BY {cols}) x"),
        )
        .await
        .unwrap_or(-1)
    };

    // 新鲜度：max(日期列) 距现在多久。列可能是 varchar（SAP 的习惯），交给 parse_ts。
    let freshness_secs = if c.date_col.trim().is_empty() {
        -1
    } else {
        // date_col 允许写成「日期列,时间列」复合列名（SAP 惯例如 CPUDT,CPUTM）：
        // 拼起来取 MAX 就精确到秒，避免日期粒度在 36h 阈值上来回跳。
        let cols = c
            .date_col
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(quote_ident)
            .collect::<Vec<_>>();
        let expr = if cols.len() > 1 {
            format!("CONCAT({})", cols.join(", "))
        } else {
            cols.first().cloned().unwrap_or_else(|| "''".to_string())
        };
        match crate::meta::mysql::query_rows(
            &cfg,
            &format!("SELECT MAX({expr}) FROM {schema}.{tbl}"),
        )
        .await
        {
            Ok(v) => v
                .first()
                .and_then(|r| r.first())
                .and_then(|s| parse_ts(s).map(|t| (ts - t - date_only_grace(s)).max(0)))
                .unwrap_or(-1),
            Err(_) => -1,
        }
    };

    // 没有日期列时，「数据新鲜度」用「最近一次成功运行」代理：
    // 表虽然在，但同步任务停了 3 天，这也是一种停更，必须能看出来。
    let freshness_secs = if freshness_secs >= 0 || !c.date_col.trim().is_empty() {
        freshness_secs
    } else {
        let last: Option<String> = sqlx::query_scalar(
            "SELECT MAX(r.finished_at) FROM run r
             JOIN job_table t ON t.job_id = r.job_id
             WHERE t.target_table = ? AND r.status = 'SUCCEEDED'",
        )
        .bind(&c.tbl)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten();
        last.as_deref()
            .and_then(parse_ts)
            .map(|t| (ts - t).max(0))
            .unwrap_or(-1)
    };

    // 源端对账：HANA 是阻塞客户端，必须 spawn_blocking。
    let src_rows = if c.src_conn_id > 0 && !c.src_tbl.trim().is_empty() {
        match load_cfg(&state.db, c.src_conn_id).await {
            Ok(scfg) => {
                let sql = format!(
                    "SELECT COUNT(*) FROM \"{}\".\"{}\"",
                    c.src_schema.trim(),
                    c.src_tbl.trim()
                );
                tokio::task::spawn_blocking(move || crate::meta::hana::scalar_i64(&scfg, &sql))
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(-1)
            }
            Err(_) => -1,
        }
    } else {
        -1
    };

    // 与上一次样本比行数（环比）。第一次采样没有上一条，跳过。
    let prev_rows: i64 = sqlx::query_scalar::<_, i64>(
        "SELECT rows FROM data_health
         WHERE kind='table' AND conn_id=? AND schema=? AND tbl=?
         ORDER BY ts DESC LIMIT 1",
    )
    .bind(c.conn_id)
    .bind(&c.schema)
    .bind(&c.tbl)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
    .unwrap_or(-1);

    // 全量重载（truncate + 重写）的中间态会看到 0 行或行数骤降，别当成故障。
    let inflight: i64 = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM run_table rt JOIN run r ON r.id = rt.run_id
         WHERE rt.target_table = ? AND r.status IN ('RUNNING','PENDING')",
    )
    .bind(&c.tbl)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
    .unwrap_or(0);

    let (status, detail) = table_status(c, rows, freshness_secs, src_rows, prev_rows, inflight > 0);
    Ok(Sample {
        kind: "table".into(),
        conn_id: c.conn_id,
        schema: c.schema.clone(),
        tbl: c.tbl.clone(),
        rows,
        key_rows,
        freshness_secs,
        state: String::new(),
        last_ok_ts: 0,
        fails_1h: 0,
        src_rows,
        status: status.into(),
        detail,
    })
}

/// 判定一张表的健康状态。返回 (green|yellow|red, 说明)。
fn table_status(
    c: &Contract,
    rows: i64,
    freshness_secs: i64,
    src_rows: i64,
    prev_rows: i64,
    reloading: bool,
) -> (&'static str, String) {
    let mut yellow = Vec::new();
    let mut red = Vec::new();

    if rows == 0 {
        if reloading {
            yellow.push("目标表暂时为空：有任务正在全量重载".to_string());
        } else {
            red.push("目标表为空".to_string());
        }
    }
    if c.max_lag_secs > 0 && freshness_secs >= 0 && freshness_secs > c.max_lag_secs {
        red.push(format!(
            "数据滞后 {}（契约上限 {}）",
            fmt_dur(freshness_secs),
            fmt_dur(c.max_lag_secs)
        ));
    }
    if rows >= 0 && src_rows > 0 {
        let diff = (rows - src_rows).abs();
        let pct = diff as f64 * 100.0 / src_rows as f64;
        if pct > 5.0 {
            red.push(format!(
                "与源端差 {diff} 行（{pct:.2}%）：目标 {rows} / 源 {src_rows}"
            ));
        } else if pct > 1.0 {
            yellow.push(format!(
                "与源端差 {diff} 行（{pct:.2}%）：目标 {rows} / 源 {src_rows}"
            ));
        }
    }
    // 全量重载期间行数本来就会先掉到 0 再涨回来，这段时间不做环比判定。
    if !reloading && c.row_delta_pct > 0.0 && prev_rows > 0 && rows >= 0 {
        let delta = (prev_rows - rows) as f64 * 100.0 / prev_rows as f64;
        if delta > c.row_delta_pct {
            yellow.push(format!(
                "行数环比下降 {delta:.1}%（上次 {prev_rows} → 本次 {rows}，阈值 {}%）",
                c.row_delta_pct
            ));
        }
    }

    let mut detail = red.join("；");
    if !yellow.is_empty() {
        if !detail.is_empty() {
            detail.push('；');
        }
        detail.push_str(&yellow.join("；"));
    }
    let status = if !red.is_empty() {
        "red"
    } else if !yellow.is_empty() {
        "yellow"
    } else {
        "green"
    };
    (status, detail)
}

// ── 判定与告警 ──────────────────────────────────────────────────────────────

/// 用最新的样本做判定，对红/黄对象发告警（带冷却）。
///
/// 只取每个对象最后一行：`data_health` 是「一次采样一行」的流水表，
/// 直接扫全表会把历史告警重复发一遍。
pub async fn evaluate(state: &AppState) -> anyhow::Result<usize> {
    let rows = sqlx::query(
        "SELECT h.kind, h.conn_id, h.schema, h.tbl, h.status, h.detail, h.ts
         FROM data_health h
         WHERE h.ts = (SELECT MAX(d.ts) FROM data_health d
                       WHERE d.kind = h.kind AND d.conn_id = h.conn_id
                         AND d.schema = h.schema AND d.tbl = h.tbl)",
    )
    .fetch_all(&state.db)
    .await?;

    let mut fired = 0usize;
    for r in rows {
        let status: String = r.get("status");
        let kind: String = r.get("kind");
        let conn_id: i64 = r.get("conn_id");
        let schema: String = r.get("schema");
        let tbl: String = r.get("tbl");
        let object = Sample {
            kind: kind.clone(),
            conn_id,
            schema,
            tbl,
            ..Default::default()
        }
        .object();
        if status == "green" {
            // 恢复也要留一条记录（静默、不推送）：否则「红 → 绿 → 红」在一个提醒周期内
            // 会被判成「状态没变」而漏推。只在确实有历史告警时写，避免表被绿样本撑大。
            record_recovery(state, &object, &kind).await;
            continue;
        }
        let sample = Sample {
            kind,
            conn_id,
            schema: r.get("schema"),
            tbl: r.get("tbl"),
            status,
            detail: r.get("detail"),
            ..Default::default()
        };
        if fire(state, &object, &sample.kind, &sample.status, &sample.detail).await {
            fired += 1;
        }
    }
    Ok(fired)
}

/// 对象恢复成绿色时写一条静默记录，用来重置告警去重状态。
/// 最近 24 小时没有告警过的不写（大部分对象一直是绿的，没必要占表）。
async fn record_recovery(state: &AppState, object: &str, kind: &str) {
    let now = now_secs();
    let last: Option<(String, i64)> = sqlx::query_as::<_, (String, i64)>(
        "SELECT status, fired_at FROM health_alert
         WHERE object = ? AND kind = ? ORDER BY fired_at DESC LIMIT 1",
    )
    .bind(object)
    .bind(kind)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();
    let Some((last_status, t)) = last else { return };
    if last_status == "green" || now - t > 86_400 {
        return;
    }
    let _ = sqlx::query(
        "INSERT INTO health_alert (object, kind, status, message, fired_at) VALUES (?,?,?,?,?)",
    )
    .bind(object)
    .bind(kind)
    .bind("green")
    .bind("已恢复")
    .bind(now)
    .execute(&state.db)
    .await;
}

/// 发一条数据健康告警。
/// 规则：状态变了立刻推；状态没变则 6 小时内只提醒一次。返回 true 表示本次真的发了。
async fn fire(state: &AppState, object: &str, kind: &str, status: &str, message: &str) -> bool {
    let now = now_secs();
    // 取这个对象最近一次告警（不区分状态）：用它判断「是状态变化还是老毛病又来」。
    let recent: Option<(String, i64)> = sqlx::query_as::<_, (String, i64)>(
        "SELECT status, fired_at FROM health_alert
         WHERE object = ? AND kind = ?
         ORDER BY fired_at DESC LIMIT 1",
    )
    .bind(object)
    .bind(kind)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();
    if let Some((last_status, t)) = recent {
        // 同一状态且还没到提醒间隔 → 静默；状态切换则立刻放行。
        if last_status == status && now - t < ALERT_REMIND_SECS {
            return false;
        }
    }

    let tag = if status == "red" { "红" } else { "黄" };
    let title = format!("【数据健康·{tag}】{object}");
    let body = format!(
        "{message}\n时间：{}",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S")
    );
    let _ = sqlx::query(
        "INSERT INTO health_alert (object, kind, status, message, fired_at) VALUES (?,?,?,?,?)",
    )
    .bind(object)
    .bind(kind)
    .bind(status)
    .bind(message)
    .bind(now)
    .execute(&state.db)
    .await;

    let sent = crate::notify_client::send_alert(state, "数据健康", &title, &body, 0).await;
    if sent == 0 {
        tracing::warn!("数据健康告警没有可用渠道：{title} / {message}");
    }
    true
}

/// 清理 90 天前的样本和告警记录。
async fn prune(state: &AppState) -> anyhow::Result<()> {
    let cut = now_secs() - KEEP_SECS;
    sqlx::query("DELETE FROM data_health WHERE ts < ?")
        .bind(cut)
        .execute(&state.db)
        .await?;
    sqlx::query("DELETE FROM health_alert WHERE fired_at < ?")
        .bind(cut)
        .execute(&state.db)
        .await?;
    Ok(())
}

/// 读所有启用契约。
async fn load_contracts(state: &AppState) -> anyhow::Result<Vec<Contract>> {
    let rows = sqlx::query(
        "SELECT kind, conn_id, schema, tbl, date_col, key_cols, max_lag_secs,
                row_delta_pct, src_conn_id, src_schema, src_tbl
         FROM data_contract WHERE enabled = 1",
    )
    .fetch_all(&state.db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| Contract {
            kind: r.get("kind"),
            conn_id: r.get("conn_id"),
            schema: r.get("schema"),
            tbl: r.get("tbl"),
            date_col: r.get("date_col"),
            key_cols: r.get("key_cols"),
            max_lag_secs: r.get("max_lag_secs"),
            row_delta_pct: r.get("row_delta_pct"),
            src_conn_id: r.get("src_conn_id"),
            src_schema: r.get("src_schema"),
            src_tbl: r.get("src_tbl"),
        })
        .collect())
}

// ── 自动建契约 ──────────────────────────────────────────────────────────────

/// 首次启动时：如果一条契约都没有，给「启用中任务的写目标表」自动建一批。
///
/// 默认阈值是「36 小时没更新算红、行数环比掉 30% 算黄」，用户可以在设置页改。
/// 这只是让功能「开箱有内容」，不是替用户拍板业务 SLA。
pub async fn seed_if_empty(state: &AppState) {
    if SEEDED.swap(true, Ordering::Relaxed) {
        return;
    }
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM data_contract")
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
    if n > 0 {
        return;
    }
    match seed_contracts(state, 36 * 3_600, 30.0).await {
        Ok(k) if k > 0 => {
            tracing::info!("数据健康：为 {k} 张目标表自动建了数据契约（可在设置页调整阈值）")
        }
        Ok(_) => {}
        Err(e) => tracing::warn!("数据健康：自动建契约失败 {e:#}"),
    }
}

/// 为所有启用中任务的写目标表建契约（已存在的不动）。
/// 返回新建条数。日期列自动探测：优先常见业务日期列名，其次任何 date/datetime 列。
pub async fn seed_contracts(
    state: &AppState,
    max_lag_secs: i64,
    row_delta_pct: f64,
) -> anyhow::Result<usize> {
    let cfg = doris_cfg(state).await?;
    let db = cfg
        .database
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .unwrap_or(DEFAULT_MV_DB)
        .to_string();
    let rows = sqlx::query(
        "SELECT DISTINCT t.target_table, j.target_conn_id
         FROM job_table t JOIN job j ON j.id = t.job_id
         WHERE j.enabled = 1 AND t.target_table <> ''",
    )
    .fetch_all(&state.db)
    .await?;

    let now = now_secs();
    let mut created = 0usize;
    for r in rows {
        let tbl: String = r.get("target_table");
        let conn_id: i64 = r.get("target_conn_id");
        if tbl.trim().is_empty() {
            continue;
        }
        let date_col = detect_date_col(&cfg, &db, &tbl).await.unwrap_or_default();
        let n = sqlx::query(
            "INSERT INTO data_contract
             (kind, conn_id, schema, tbl, date_col, key_cols, max_lag_secs, row_delta_pct,
              src_conn_id, src_schema, src_tbl, enabled, note, created_at, updated_at)
             VALUES ('table', ?, ?, ?, ?, '', ?, ?, 0, '', '', 1, ?, ?, ?)
             ON CONFLICT(kind, conn_id, schema, tbl) DO NOTHING",
        )
        .bind(conn_id)
        .bind(&db)
        .bind(&tbl)
        .bind(&date_col)
        .bind(max_lag_secs)
        .bind(row_delta_pct)
        .bind("自动生成：可在设置页调整")
        .bind(now)
        .bind(now)
        .execute(&state.db)
        .await
        .map(|r| r.rows_affected() as usize)
        .unwrap_or(0);
        created += n;
    }
    Ok(created)
}

/// 探测一张表里适合做「新鲜度」的日期列。
fn pick_date_col(cols: &[(String, String)]) -> Option<String> {
    // CPUDT / ERDAT（录入时间）比 AEDAT（创建日期）更能说明「数据还在进来」：
    // H4P 的 MATDOC 源端 AEDAT 全是 00000000，按名字优先选它会得到一条假的新鲜度。
    const PREFERRED: [&str; 14] = [
        "CPUDT",
        "ERDAT",
        "AEDAT",
        "FKDAT",
        "BUDAT",
        "BLDAT",
        "WADAT",
        "LFDAT",
        "ERSDA",
        "LAEDA",
        "UDATE",
        "ZUPDTIMESTAMP",
        "CHANGED_AT",
        "UPDATED_AT",
    ];
    for want in PREFERRED {
        if let Some((name, _)) = cols.iter().find(|(n, _)| n.eq_ignore_ascii_case(want)) {
            // SAP 把日期和时间拆成两列（CPUDT+CPUTM、ERDAT+ERZET）：带上时间列才能秒级判断。
            let time_col = match want {
                "CPUDT" => Some("CPUTM"),
                "ERDAT" => Some("ERZET"),
                _ => None,
            };
            if let Some(t) = time_col {
                if cols.iter().any(|(n, _)| n.eq_ignore_ascii_case(t)) {
                    return Some(format!("{name},{t}"));
                }
            }
            return Some(name.clone());
        }
    }
    cols.iter()
        .find(|(_, t)| {
            let t = t.to_ascii_lowercase();
            t.contains("datetime") || t == "date"
        })
        .map(|(n, _)| n.clone())
}

/// 通过 Doris 的 information_schema 探测日期列。
async fn detect_date_col(
    cfg: &crate::meta::ConnCfg,
    db: &str,
    tbl: &str,
) -> anyhow::Result<String> {
    let esc_db = crate::sql_literal::mysql_escape(db);
    let esc_tbl = crate::sql_literal::mysql_escape(tbl);
    let sql = format!(
        "SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.columns
         WHERE TABLE_SCHEMA = '{esc_db}' AND TABLE_NAME = '{esc_tbl}'"
    );
    let rows = crate::meta::mysql::query_rows(cfg, &sql).await?;
    let cols: Vec<(String, String)> = rows
        .into_iter()
        .filter_map(|r| Some((r.first()?.clone(), r.get(1).cloned().unwrap_or_default())))
        .collect();
    Ok(pick_date_col(&cols).unwrap_or_default())
}

// ── 变更影响分析 ────────────────────────────────────────────────────────────

/// 改一张表之前应该知道的事：谁会坏。
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct Impact {
    pub schema: String,
    pub table: String,
    /// 查询里引用了这张表的物化视图。
    pub mvs: Vec<String>,
    /// 其中「分区物化视图」——它们对基表 schema change 最敏感，会直接变 SCHEMA_CHANGE。
    pub partitioned_mvs: Vec<String>,
    /// 同步任务（job id + 名字）。
    pub jobs: Vec<(i64, String)>,
    /// critical / high / medium / low
    pub risk: String,
    pub advice: Vec<String>,
}

/// 分析「改这张表会打断谁」。
///
/// 这是 2026-12-05 事故的直接产物：当时我把 `VBAK` 换成带分区的新表（schema change），
/// 结果把引用它的 `ZTBI_FICO_BILLING_ALL_OPT`（分区 MV）打成了 SCHEMA_CHANGE，
/// 数据停更 8 小时。如果改之前跑过这个函数，结论会直接是 critical。
pub async fn impact(state: &AppState, schema: &str, tbl: &str) -> anyhow::Result<Impact> {
    let mut out = Impact {
        schema: schema.to_string(),
        table: tbl.to_string(),
        ..Default::default()
    };

    if let Ok(cfg) = doris_cfg(state).await {
        let db = cfg
            .database
            .as_deref()
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .unwrap_or(DEFAULT_MV_DB);
        let esc = crate::sql_literal::mysql_escape(tbl);
        let sql = format!(
            r#"SELECT Name, MvPartitionInfo FROM mv_infos("database"="{db}")
               WHERE QuerySql LIKE '%{esc}%'"#
        );
        if let Ok(rows) = crate::meta::mysql::query_rows(&cfg, &sql).await {
            for r in rows {
                let name = r.first().cloned().unwrap_or_default();
                if name.is_empty() {
                    continue;
                }
                if r.get(1)
                    .map(|p| p.contains("FOLLOW_BASE_TABLE"))
                    .unwrap_or(false)
                {
                    out.partitioned_mvs.push(name.clone());
                }
                out.mvs.push(name);
            }
        }
    }

    let rows = sqlx::query(
        "SELECT DISTINCT t.job_id, j.name
         FROM job_table t JOIN job j ON j.id = t.job_id
         WHERE (t.source_schema = ? AND t.source_table = ?) OR t.target_table = ?
         ORDER BY t.job_id LIMIT 200",
    )
    .bind(schema)
    .bind(tbl)
    .bind(tbl)
    .fetch_all(&state.db)
    .await?;
    out.jobs = rows
        .into_iter()
        .map(|r| (r.get::<i64, _>("job_id"), r.get::<String, _>("name")))
        .collect();

    // 风险等级：分区 MV > 普通 MV > 被任务引用 > 无人引用。
    out.risk = if !out.partitioned_mvs.is_empty() {
        "critical"
    } else if !out.mvs.is_empty() {
        "high"
    } else if !out.jobs.is_empty() {
        "medium"
    } else {
        "low"
    }
    .to_string();

    if !out.partitioned_mvs.is_empty() {
        out.advice.push(format!(
            "{} 是分区物化视图的基表：REPLACE TABLE / 加列 / 改列类型这类 schema change 会让 MV 进入 SCHEMA_CHANGE，且 Doris 不会自愈，只能 DROP 重建。改之前先把它们停掉，改完立刻重建。",
            out.partitioned_mvs.join("、")
        ));
    }
    if !out.mvs.is_empty() {
        out.advice.push(format!(
            "这些物化视图引用了 {}：{}。改完用 `REFRESH MATERIALIZED VIEW <名字> COMPLETE` 逐个确认 State=NORMAL。",
            tbl,
            out.mvs.join("、")
        ));
    }
    if !out.jobs.is_empty() {
        out.advice.push(format!(
            "{} 个同步任务会写/读这张表（{}），改表期间建议先禁用它们。",
            out.jobs.len(),
            out.jobs
                .iter()
                .map(|(id, name)| format!("#{id} {name}"))
                .collect::<Vec<_>>()
                .join("、")
        ));
    }
    if out.advice.is_empty() {
        out.advice
            .push("没有物化视图或同步任务引用这张表，可以安全修改。".to_string());
    }
    Ok(out)
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

/// 把 SQL 标识符包成反引号（Doris 的双引号是字符串字面量，不能用来包标识符）。
fn quote_ident(s: &str) -> String {
    format!("`{}`", s.replace('`', "``"))
}

/// 解析各种形式的日期字符串为 unix 秒。
/// SAP 的日期列在 Doris 里常是 varchar：`20261205`、`2026-12-05`、`2026-12-05 10:00:00`。
/// 日期粒度（20261212 / 2026-12-12）本身就是「这一天都算新」，滞后从当天 24:00 起算；
/// 否则每天中午 12:00 都会稳定穿过 36h 阈值，误报一次。
fn date_only_grace(s: &str) -> i64 {
    let s = s.trim();
    if s.is_empty() || s.contains(' ') || s.contains('T') {
        return 0;
    }
    let digits = s.chars().filter(char::is_ascii_digit).count();
    let shape_ok = s
        .chars()
        .all(|c| c.is_ascii_digit() || c == '-' || c == '/');
    // SAP 的初始日期是 00000000：不算日期，别给它加宽限。
    let all_zero = s.chars().filter(char::is_ascii_digit).all(|c| c == '0');
    if shape_ok && digits == 8 && !all_zero {
        86_400
    } else {
        0
    }
}

fn parse_ts(s: &str) -> Option<i64> {
    let s = s.trim();
    if s.is_empty() || s == "\\N" || s.eq_ignore_ascii_case("null") {
        return None;
    }
    // `db::now()` 写的是 RFC3339（带 +08:00 偏移），必须先按它解析，
    // 否则会落到「无时区」分支上失败，导致新鲜度永远是 -1。
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(dt.timestamp());
    }
    let cleaned = s.replace('T', " ");
    for fmt in [
        "%Y%m%d%H%M%S",
        "%Y%m%d",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%d",
    ] {
        if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(&cleaned, fmt) {
            return dt
                .and_local_timezone(chrono::Local)
                .single()
                .map(|d| d.timestamp());
        }
        if let Ok(d) = chrono::NaiveDate::parse_from_str(&cleaned, fmt) {
            return Some(
                d.and_hms_opt(0, 0, 0)?
                    .and_local_timezone(chrono::Local)
                    .single()?
                    .timestamp(),
            );
        }
    }
    None
}

/// 把秒数写成「1 小时 5 分钟」这种给人看的形式。
fn fmt_dur(secs: i64) -> String {
    let secs = secs.max(0);
    let d = secs / 86_400;
    let h = (secs % 86_400) / 3_600;
    let m = (secs % 3_600) / 60;
    if d > 0 {
        format!("{d} 天 {h} 小时")
    } else if h > 0 {
        format!("{h} 小时 {m} 分钟")
    } else {
        format!("{m} 分钟")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_ts_accepts_sap_and_iso_forms() {
        assert!(parse_ts("20261205").is_some());
        assert!(parse_ts("2026-12-05").is_some());
        assert!(parse_ts("2026-12-05 10:30:00").is_some());
        assert!(parse_ts("2026-12-05T10:30:00").is_some());
        assert!(parse_ts("2026-12-05T18:14:00+08:00").is_some());
        assert!(parse_ts("\\N").is_none());
        assert!(parse_ts("").is_none());
        assert!(parse_ts("abc").is_none());
    }

    #[test]
    fn init_mv_is_transient_not_sampled() {
        assert!(is_building_state("INIT"));
        assert!(is_building_state("init"));
        assert!(!is_building_state("NORMAL"));
        assert!(!is_building_state("SCHEMA_CHANGE"));
    }

    #[test]
    fn gone_mv_sample_is_green_and_marks_state() {
        let s = gone_mv_sample("SAPDATA", "tmp_mv_fix_x");
        assert_eq!(s.object(), "mv:tmp_mv_fix_x");
        assert_eq!(s.status, "green");
        assert_eq!(s.state, "GONE");
        assert_eq!(s.schema, "SAPDATA");
    }

    #[test]
    fn mv_state_change_is_red() {
        let (s, d) = mv_status("SCHEMA_CHANGE", "FAIL", 0, 0, 1_000_000);
        assert_eq!(s, "red");
        assert!(d.contains("SCHEMA_CHANGE"));
    }

    #[test]
    fn mv_repeated_failure_is_red_but_single_is_yellow() {
        let (s, _) = mv_status("NORMAL", "FAIL", 3, 0, 1_000_000);
        assert_eq!(s, "red");
        let (s, _) = mv_status("NORMAL", "FAIL", 1, 0, 1_000_000);
        assert_eq!(s, "yellow");
        let (s, _) = mv_status("NORMAL", "SUCCESS", 0, 1_000_000, 1_000_000);
        assert_eq!(s, "green");
    }

    #[test]
    fn mv_stale_success_is_red() {
        let now = 1_000_000;
        let (s, d) = mv_status("NORMAL", "SUCCESS", 0, now - 4 * 3_600, now);
        assert_eq!(s, "red");
        assert!(d.contains("没有刷新成功"));
    }

    #[test]
    fn empty_table_is_red_and_lag_breach_is_red() {
        let c = Contract {
            max_lag_secs: 3_600,
            row_delta_pct: 0.0,
            ..Default::default()
        };
        let (s, _) = table_status(&c, 0, -1, -1, -1, false);
        assert_eq!(s, "red");
        let (s, d) = table_status(&c, 100, 7_200, -1, -1, false);
        assert_eq!(s, "red");
        assert!(d.contains("数据滞后"));
    }

    #[test]
    fn source_mismatch_is_red() {
        let c = Contract::default();
        let (s, d) = table_status(&c, 985, -1, 1_000, -1, false);
        assert_eq!(s, "yellow", "1% 差异是黄色");
        assert!(d.contains("与源端差"));
        let (s, _) = table_status(&c, 900, -1, 1_000, -1, false);
        assert_eq!(s, "red", "超过 5% 是红色");
    }

    #[test]
    fn row_drop_is_yellow_but_growth_is_fine() {
        let c = Contract {
            row_delta_pct: 20.0,
            ..Default::default()
        };
        assert_eq!(table_status(&c, 700, -1, -1, 1_000, false).0, "yellow");
        assert_eq!(table_status(&c, 1_200, -1, -1, 1_000, false).0, "green");
        // 阈值没配就不检测
        let off = Contract::default();
        assert_eq!(table_status(&off, 100, -1, -1, 1_000, false).0, "green");
    }

    #[test]
    fn dur_is_human_readable() {
        assert_eq!(fmt_dur(90), "1 分钟");
        assert_eq!(fmt_dur(3_900), "1 小时 5 分钟");
        assert_eq!(fmt_dur(90_000), "1 天 1 小时");
    }

    #[test]
    fn pick_date_col_prefers_business_dates() {
        let cols = vec![
            ("MANDT".to_string(), "varchar".to_string()),
            ("ERDAT".to_string(), "varchar".to_string()),
            ("UPDATED_AT".to_string(), "datetime".to_string()),
        ];
        assert_eq!(pick_date_col(&cols).as_deref(), Some("ERDAT"));
        let only_dt = vec![("TS".to_string(), "datetime".to_string())];
        assert_eq!(pick_date_col(&only_dt).as_deref(), Some("TS"));
        let none = vec![("A".to_string(), "varchar".to_string())];
        assert_eq!(pick_date_col(&none), None);
    }

    #[test]
    fn date_only_values_get_end_of_day_grace() {
        assert_eq!(date_only_grace("20261212"), 86_400);
        assert_eq!(date_only_grace("2026-12-12"), 86_400);
        // 带时间的值不需要宽限
        assert_eq!(date_only_grace("20261212115027"), 0);
        assert_eq!(date_only_grace("2026-12-12 11:50:27"), 0);
        // SAP 初始值 00000000 不该获得宽限
        assert_eq!(date_only_grace("00000000"), 0);
        assert_eq!(date_only_grace(""), 0);
    }

    #[test]
    fn pick_date_col_pairs_entry_time_column() {
        let cols = vec![
            ("AEDAT".to_string(), "varchar".to_string()),
            ("CPUDT".to_string(), "varchar".to_string()),
            ("CPUTM".to_string(), "varchar".to_string()),
        ];
        assert_eq!(pick_date_col(&cols).as_deref(), Some("CPUDT,CPUTM"));
        let sales = vec![
            ("AEDAT".to_string(), "varchar".to_string()),
            ("ERDAT".to_string(), "varchar".to_string()),
            ("ERZET".to_string(), "varchar".to_string()),
        ];
        assert_eq!(pick_date_col(&sales).as_deref(), Some("ERDAT,ERZET"));
        // 没有时间列时退化回单列
        let only_date = vec![("AEDAT".to_string(), "varchar".to_string())];
        assert_eq!(pick_date_col(&only_date).as_deref(), Some("AEDAT"));
    }

    #[test]
    fn quote_ident_escapes_backticks() {
        assert_eq!(quote_ident("VBAK"), "`VBAK`");
        assert_eq!(quote_ident("a`b"), "`a``b`");
    }
}
