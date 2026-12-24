//! 异常检测算法（v0.11.0）
//!
//! 数据健康巡检只回答「现在是多少」，不回答「这次是不是不正常」。本模块对
//! [`data_health`] 里已经采到的指标序列做稳健统计，把「和过去比不像同一个东西」
//! 的点挑出来：
//!
//! - **flatline**：连续 N 次完全相等 → 同步任务大概率停了、或者被 truncate 后
//!   没写回。这是数仓里最常见、也最容易被「任务成功」骗过去的故障。
//! - **mad**：中位数 + MAD 的稳健 Z 分数。均值/标准差会被异常值自己带偏，
//!   中位数不会；MAD 为 0（稳定得像假的）时退化成相对变化判据。
//! - **cusum**：双侧累积和，抓「每天涨一点、单看都不超标」的慢性漂移。
//!
//! 三种算法都只输出「可解释的一句话」：检测方法、基线值、偏离程度。运维看的
//! 不是 z-score，是「这张表今天的行数比过去 12 小时的常态多了 3 倍」。
//!
//! 三条工程约定：
//! 1. 窗口不足（< 8 个点）不下结论 —— 宁可漏报，不要上线初期满屏噪音。
//! 2. 同一对象同一指标 2 小时内只记一条（`data_anomaly` 里查重），持续异常不会
//!    每个 15 分钟巡检都写一条。
//! 3. 只有 `level = error` 才推送企业微信；warn 只在页面上看得到。

use std::sync::atomic::{AtomicI64, Ordering};

use anyhow::anyhow;
use serde::Serialize;
use sqlx::Row;

use crate::state::AppState;

/// 采样窗口：默认回看 24 小时（15 分钟一个点 ≈ 96 个）。
fn window_hours() -> i64 {
    std::env::var("DATA2X_ANOM_HOURS")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .map(|v| v.clamp(2, 168))
        .unwrap_or(24)
}

/// 同一对象同一指标的去重窗口（秒）。持续异常每 2 小时提醒一次即可。
const DEDUPE_SECS: i64 = 7_200;

/// 至少要有这么多历史点才下判断。
const MIN_POINTS: usize = 8;

/// 连续多少个点完全相等才算 flatline。
const FLATLINE_RUN: usize = 4;

/// MAD 判据：|x - median| / (1.4826 * MAD) 超过它才算异常。
const MAD_Z: f64 = 3.5;
/// 超过它从 warn 升级成 error。
const MAD_Z_ERROR: f64 = 6.0;

/// 相对变化下限：只靠统计显著性会把「64,981,036 → 64,981,154」这种
/// 0.0002% 的波动也报成异常（大表每天都在长，MAD 却很小）。
/// 行数类要求至少 2% 的真实变化，新鲜度类 10%，否则不报。
const MIN_REL_ROWS: f64 = 0.02;
const MIN_REL_FRESH: f64 = 0.10;

/// 一轮扫描最多推送多少条告警：首次上线基线不足时可能一次挑出十几条，
/// 全推出去会变成告警洪水。剩下的只落库，页面上看得到。
const MAX_PUSH_PER_SCAN: usize = 5;

/// CUSUM 参数（以标准差为单位）：参考值 k、决策阈值 h。
const CUSUM_K: f64 = 0.5;
const CUSUM_H: f64 = 5.0;

/// 一条被判定出来的异常。
#[derive(Debug, Clone, Serialize)]
pub struct Anomaly {
    pub at: i64,
    pub kind: String,
    pub conn_id: i64,
    pub schema: String,
    pub tbl: String,
    /// rows | freshness_secs
    pub metric: String,
    pub value: f64,
    /// 基线（中位数），给页面画参考线用
    pub baseline: f64,
    /// 偏离程度：mad 时是 Z 分数，cusum 时是累积和，flatline 时是连续次数
    pub score: f64,
    /// flatline | mad | cusum
    pub method: String,
    /// warn | error
    pub level: String,
    pub detail: String,
}

impl Anomaly {
    pub fn object(&self) -> String {
        if self.kind == "mv" {
            format!("{}.{}", self.schema, self.tbl)
        } else {
            self.tbl.clone()
        }
    }
}

/// 检测结果（不含对象信息，便于单测）。
#[derive(Debug, Clone, PartialEq)]
pub struct Verdict {
    pub method: &'static str,
    pub score: f64,
    pub level: &'static str,
    pub detail: String,
}

fn median(v: &[f64]) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    let mut s = v.to_vec();
    s.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = s.len();
    if n % 2 == 1 {
        s[n / 2]
    } else {
        (s[n / 2 - 1] + s[n / 2]) / 2.0
    }
}

/// MAD = median(|x - median|)，再乘 1.4826 还原成正态分布下的标准差。
fn mad_sigma(v: &[f64], med: f64) -> f64 {
    let dev: Vec<f64> = v.iter().map(|x| (x - med).abs()).collect();
    1.4826 * median(&dev)
}

fn fmt_num(v: f64) -> String {
    // 整数/大数不显示小数位，小数保留两位：告警里「1,234,567」比「1234567.00」好读。
    if (v.fract()).abs() < 1e-9 || v.abs() >= 100.0 {
        format!("{v:.0}")
    } else {
        format!("{v:.2}")
    }
}

fn fmt_pct(x: f64) -> String {
    if x.abs() >= 10.0 {
        format!("{x:.0}%")
    } else {
        format!("{x:.1}%")
    }
}

/// 在 `series` 上跑三种检测，返回最该报的那一个。
///
/// `series` 必须按时间升序、最后一个点是「当前值」。`is_freshness` 为真时只做
/// 上冲检测——新鲜度归零说明任务刚跑过，是好事，不该报。
///
/// `allow_flatline` 由调用方按对象语义决定：物化视图的「行数不变」通常是正常的
/// （基表没变就不重算），只有「同步目标表」才值得怀疑停更。
pub fn detect(series: &[f64], is_freshness: bool, allow_flatline: bool) -> Option<Verdict> {
    if series.len() < MIN_POINTS {
        return None;
    }
    let cur = *series.last()?;
    // 历史基线用「去掉当前点」的窗口，避免当前值污染自己的基线。
    let hist = &series[..series.len() - 1];

    // 1) flatline：连续 FLATLINE_RUN 个点完全相同（且不是 0，0 一般代表空表/无数据，
    //    交给 data_health 的空表判据报，不在这里重复）。
    if allow_flatline && !is_freshness && cur != 0.0 {
        let mut run = 1usize;
        for i in (0..hist.len()).rev() {
            if (hist[i] - cur).abs() < 1e-9 {
                run += 1;
            } else {
                break;
            }
        }
        if run >= FLATLINE_RUN {
            return Some(Verdict {
                method: "flatline",
                score: run as f64,
                level: "warn",
                detail: format!(
                    "行数连续 {run} 次巡检完全没变（{}），同步可能已停或目标表被清空后没写回",
                    fmt_num(cur)
                ),
            });
        }
    }

    let med = median(hist);
    let sigma = mad_sigma(hist, med);
    let min_rel = if is_freshness {
        MIN_REL_FRESH
    } else {
        MIN_REL_ROWS
    };
    let rel = if med.abs() > 1e-9 {
        (cur - med).abs() / med.abs()
    } else {
        f64::INFINITY
    };

    // 新鲜度是「越小越好」：数值明显变小是同步变勤了，不是异常。
    // 只有在仍然不健康（> 1 小时）时，才允许按「偏离基线」报出来。
    let freshness_improvement = is_freshness && cur < med && cur < 3_600.0;

    // 2) mad：稳健 Z。MAD 为 0 时退化成正态分布里的「相对变化」判据。
    if sigma > 0.0 && !freshness_improvement {
        let z = (cur - med).abs() / sigma;
        if z > MAD_Z && rel >= min_rel {
            let level = if z > MAD_Z_ERROR { "error" } else { "warn" };
            let dir = if cur > med { "高于" } else { "低于" };
            let pct = if med.abs() > 1e-9 {
                (cur - med).abs() / med.abs() * 100.0
            } else {
                0.0
            };
            return Some(Verdict {
                method: "mad",
                score: z,
                level,
                detail: format!(
                    "当前 {}，{}基线中位数 {}（{}），偏离 {:.1} 个稳健标准差",
                    fmt_num(cur),
                    dir,
                    fmt_num(med),
                    fmt_pct(pct),
                    z
                ),
            });
        }
    } else if med.abs() > 0.0 && !freshness_improvement {
        let pct = (cur - med).abs() / med.abs() * 100.0;
        if pct > 100.0 {
            return Some(Verdict {
                method: "mad",
                score: pct / 100.0,
                level: "warn",
                detail: format!(
                    "历史序列几乎不动（MAD=0，中位数 {}），当前 {} 偏离 {}",
                    fmt_num(med),
                    fmt_num(cur),
                    fmt_pct(pct)
                ),
            });
        }
    }

    // 3) cusum：双侧累积和，抓慢性漂移。标准化后逐点累积。
    let sdev = if sigma > 0.0 {
        sigma
    } else {
        // 全部相等时用 1 做尺度，避免除零；此时只有方向性变化能触发。
        1.0
    };
    let (mut pos, mut neg) = (0.0f64, 0.0f64);
    for x in series.iter() {
        let z = (x - med) / sdev;
        pos = (pos + z - CUSUM_K).max(0.0);
        neg = (neg - z - CUSUM_K).max(0.0);
    }
    // 方向以「当前值相对基线」为准：cur > med 才算「变大」。
    // 只按 pos/neg 谁大来判断会被窗口里残留的旧值带偏（比如刚把任务从每天
    // 改成每小时，窗口前段还是旧的大值，负累积和会占上风，方向就反了）。
    let up = cur > med;
    let score = if up { pos } else { neg };
    if score > CUSUM_H && rel >= min_rel {
        // 新鲜度是「越小越好」：
        //   up（数值变大）= 数据变旧 → 要报；
        //   down（数值变小）= 同步变勤 → 是改善，不能当异常。
        // 这里原来写反了，导致「2 天没更新 → 3 分钟前刚更新」这种变好反而每小时报警。
        if is_freshness && !up {
            return None;
        }
        if is_freshness && cur < 3_600.0 {
            return None;
        }
        return Some(Verdict {
            method: "cusum",
            score,
            level: if score > CUSUM_H * 2.0 {
                "error"
            } else {
                "warn"
            },
            detail: format!(
                "过去 {} 个点{}持续漂移（累积和 {:.1}，基线中位数 {}，当前 {}）",
                series.len(),
                if up { "向上" } else { "向下" },
                score,
                fmt_num(med),
                fmt_num(cur)
            ),
        });
    }

    None
}

/// 把一行 `data_health` 序列拆成 (rows 序列, freshness 序列)。
/// 某个对象某个指标最近一次报警的时间戳（0 表示从未报过）。
async fn last_anomaly_at(
    state: &AppState,
    kind: &str,
    conn_id: i64,
    schema: &str,
    tbl: &str,
    metric: &str,
) -> i64 {
    sqlx::query_scalar::<_, i64>(
        "SELECT COALESCE(MAX(at), 0) FROM data_anomaly \
         WHERE kind = ? AND conn_id = ? AND schema = ? AND tbl = ? AND metric = ?",
    )
    .bind(kind)
    .bind(conn_id)
    .bind(schema)
    .bind(tbl)
    .bind(metric)
    .fetch_one(&state.db)
    .await
    .unwrap_or(0)
}

fn split_series(rows: &[(i64, f64, i64)]) -> (Vec<f64>, Vec<f64>) {
    let mut r = Vec::with_capacity(rows.len());
    let mut f = Vec::with_capacity(rows.len());
    for (_, rows_val, fresh) in rows {
        r.push(*rows_val);
        if *fresh >= 0 {
            f.push(*fresh as f64);
        }
    }
    (r, f)
}

async fn recent_anomaly(
    state: &AppState,
    kind: &str,
    conn_id: i64,
    schema: &str,
    tbl: &str,
    metric: &str,
    now: i64,
) -> bool {
    let n: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM data_anomaly \
         WHERE kind = ? AND conn_id = ? AND schema = ? AND tbl = ? AND metric = ? AND at >= ?",
    )
    .bind(kind)
    .bind(conn_id)
    .bind(schema)
    .bind(tbl)
    .bind(metric)
    .bind(now - DEDUPE_SECS)
    .fetch_one(&state.db)
    .await
    .unwrap_or(0);
    n > 0
}

/// 扫描一轮并落库。返回新记录的异常条数。
pub async fn scan(state: &AppState) -> anyhow::Result<usize> {
    let now = crate::engine::health::now_secs();
    let since = now - window_hours() * 3_600;

    // 每个对象取窗口内的序列：ts 升序。一次查完，避免 N+1。
    let rows = sqlx::query(
        "SELECT kind, conn_id, schema, tbl, ts, CAST(rows AS REAL) AS rows_v, freshness_secs \
         FROM data_health WHERE ts >= ? ORDER BY kind, conn_id, schema, tbl, ts",
    )
    .bind(since)
    .fetch_all(&state.db)
    .await?;

    // (kind, conn_id, schema, tbl) -> [(ts, rows, freshness)]
    type Group = (String, i64, String, String, Vec<(i64, f64, i64)>);
    let mut groups: Vec<Group> = Vec::new();
    for r in &rows {
        let kind: String = r.get("kind");
        let conn_id: i64 = r.get("conn_id");
        let schema: String = r.get("schema");
        let tbl: String = r.get("tbl");
        let ts: i64 = r.get("ts");
        let rows_v: f64 = r.get::<f64, _>("rows_v");
        let fresh: i64 = r.try_get("freshness_secs").unwrap_or(-1);
        match groups
            .iter_mut()
            .find(|g| g.0 == kind && g.1 == conn_id && g.2 == schema && g.3 == tbl)
        {
            Some(g) => g.4.push((ts, rows_v, fresh)),
            None => groups.push((kind, conn_id, schema, tbl, vec![(ts, rows_v, fresh)])),
        }
    }

    let mut found = 0usize;
    let mut pushed = 0usize;
    for (kind, conn_id, schema, tbl, series) in groups {
        // 重锚：同一对象/指标上次报警之后，基线只从「报警之后」的点算起。
        // 否则一次真实阶跃（比如任务从每天改成每小时）会在窗口里残留好几天，
        // 每小时都拿旧基线重算一遍、每小时都重复报。
        let anchor_rows = last_anomaly_at(state, &kind, conn_id, &schema, &tbl, "rows").await;
        let anchor_fresh =
            last_anomaly_at(state, &kind, conn_id, &schema, &tbl, "freshness_secs").await;
        let rows_series: Vec<(i64, f64, i64)> = series
            .iter()
            .copied()
            .filter(|(ts, _, _)| *ts > anchor_rows)
            .collect();
        let fresh_series: Vec<(i64, f64, i64)> = series
            .iter()
            .copied()
            .filter(|(ts, _, _)| *ts > anchor_fresh)
            .collect();
        let (rows_v, _) = split_series(&rows_series);
        let (_, fresh_v) = split_series(&fresh_series);
        // flatline 只对「本该持续有新数据」的对象有意义：
        // - 物化视图：基表没变就不重算，行数长期不变是常态 → 不判停更；
        // - 同步表：历史上发生过变化（说明它在长），或最近 36 小时内有成功同步
        //   （说明任务在跑却没写进去 = 静默空转）→ 才判停更。
        // 很久没同步的表由契约的滞后检查负责，这条不重复报。
        // flatline 只在「数据确实已经不新了」时才有意义：
        // 全量覆盖型任务（每小时 TRUNCATE+重灌同一批行）在没有任何新增时行数
        // 本来就不变，这种「行数不动 + 数据是新鲜的」是正常状态，报了就是噪音。
        let fresh_stale = fresh_v
            .last()
            .is_none_or(|f| *f < 0.0 || *f >= 36.0 * 3600.0);
        let allow_flatline = kind == "table" && fresh_stale;
        // 只对「行数」做统计异常检测。
        // 新鲜度不适合用统计方法：它是锯齿波（每小时同步前后在 0 和 3600+ 之间跳），
        // 基线中位数毫无意义，拿它算 MAD/CUSUM 必然频繁误报。
        // 新鲜度过期由数据健康模块的契约滞后（max_lag_secs）负责，那是确定性的判据。
        let mut candidates: Vec<(&str, Option<Verdict>)> =
            vec![("rows", detect(&rows_v, false, allow_flatline))];
        // 每轮每个对象最多记一条，优先 error。
        candidates.retain(|(_, v)| v.is_some());
        candidates.sort_by_key(|(_, v)| match v.as_ref().map(|x| x.level) {
            Some("error") => 0,
            _ => 1,
        });
        let Some((metric, Some(v))) = candidates.into_iter().next() else {
            continue;
        };
        if recent_anomaly(state, &kind, conn_id, &schema, &tbl, metric, now).await {
            continue;
        }
        let value = if metric == "rows" {
            *rows_v.last().unwrap_or(&0.0)
        } else {
            *fresh_v.last().unwrap_or(&0.0)
        };
        let baseline = if metric == "rows" {
            median(&rows_v[..rows_v.len().saturating_sub(1)])
        } else {
            median(&fresh_v[..fresh_v.len().saturating_sub(1)])
        };
        let a = Anomaly {
            at: now,
            kind: kind.clone(),
            conn_id,
            schema: schema.clone(),
            tbl: tbl.clone(),
            metric: metric.to_string(),
            value,
            baseline,
            score: v.score,
            method: v.method.to_string(),
            level: v.level.to_string(),
            detail: v.detail.clone(),
        };
        sqlx::query(
            "INSERT INTO data_anomaly \
             (at, kind, conn_id, schema, tbl, metric, value, baseline, score, method, level, detail, notified) \
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0)",
        )
        .bind(a.at)
        .bind(&a.kind)
        .bind(a.conn_id)
        .bind(&a.schema)
        .bind(&a.tbl)
        .bind(&a.metric)
        .bind(a.value)
        .bind(a.baseline)
        .bind(a.score)
        .bind(&a.method)
        .bind(&a.level)
        .bind(&a.detail)
        .execute(&state.db)
        .await?;
        found += 1;
        tracing::warn!(
            "数据异常：{} {} {}（{}）",
            a.object(),
            a.metric,
            a.detail,
            a.method
        );
        if a.level == "error" && pushed < MAX_PUSH_PER_SCAN {
            pushed += 1;
            let title = format!("【数据异常】{}", a.object());
            let body = format!(
                "对象：{}\n指标：{}\n检测：{}\n{}",
                a.object(),
                a.metric,
                a.method,
                a.detail
            );
            crate::notify_client::send_alert(state, "数据异常", &title, &body, 0).await;
            let _ = sqlx::query("UPDATE data_anomaly SET notified = 1 WHERE at = ? AND tbl = ?")
                .bind(a.at)
                .bind(&a.tbl)
                .execute(&state.db)
                .await;
        }
    }
    if found > 0 {
        tracing::info!("异常检测：本轮发现 {found} 条");
    }
    Ok(found)
}

/// 定时入口（调度器每 15 秒调一次，内部 60 秒节流到「每小时最多一次」）。
///
/// 检测本身很轻（内存里算几十个点），真正贵的是 SQL；所以按小时跑：
/// 15 分钟的采样点，小时级扫描足够，也不会和同步任务抢 Doris/SQLite。
pub async fn tick(state: &AppState) -> anyhow::Result<usize> {
    static LAST: AtomicI64 = AtomicI64::new(0);
    let now = crate::engine::health::now_secs();
    let last = LAST.load(Ordering::Relaxed);
    let every = std::env::var("DATA2X_ANOM_SECS")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .map(|v| v.clamp(60, 86_400))
        .unwrap_or(3_600);
    if last > 0 && now - last < every {
        return Ok(0);
    }
    LAST.store(now, Ordering::Relaxed);
    scan(state).await.map_err(|e| anyhow!("{e:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn not_enough_points_gives_no_verdict() {
        assert!(detect(&[1.0, 2.0, 3.0], false, true).is_none());
    }

    #[test]
    fn flatline_is_warned() {
        let s: Vec<f64> = vec![100.0; 12];
        let v = detect(&s, false, true).expect("should detect flatline");
        assert_eq!(v.method, "flatline");
        assert_eq!(v.level, "warn");
        assert!(v.detail.contains("连续"));
    }

    #[test]
    fn freshness_flatline_is_ignored() {
        let s: Vec<f64> = vec![60.0; 12];
        // 新鲜度连续不变是正常的（任务还没跑），不该报 flatline
        assert!(detect(&s, true, true).is_none_or(|v| v.method != "flatline"));
    }

    #[test]
    fn spike_is_error() {
        let mut s = vec![
            100.0, 101.0, 99.0, 100.0, 102.0, 98.0, 100.0, 101.0, 99.0, 100.0,
        ];
        s.push(500.0);
        let v = detect(&s, false, true).expect("should detect spike");
        assert_eq!(v.method, "mad");
        assert_eq!(v.level, "error");
        assert!(v.detail.contains("高于"));
    }

    #[test]
    fn gentle_drift_is_cusum() {
        // 前半段是围绕 100 的噪声，后半段每个点只比前一个多 1.2 —— 单看最后一点
        // 并不极端（MAD Z < 3.5），但累积和会超阈值。这类「每天涨一点」的慢性
        // 漂移正是 CUSUM 存在的理由。
        let hist = [
            100.0, 110.0, 92.0, 108.0, 96.0, 104.0, 98.0, 102.0, 106.0, 94.0, 101.0, 99.0, 109.0,
            93.0, 107.0, 97.0, 103.0, 95.0, 105.0, 97.0, 100.0, 110.0, 94.0, 106.0,
        ];
        let mut s: Vec<f64> = hist.to_vec();
        let last = *hist.last().unwrap();
        for i in 1..=12 {
            s.push(last + 1.2 * i as f64);
        }
        let v = detect(&s, false, true).expect("should detect drift");
        assert_eq!(v.method, "cusum");
        assert!(v.detail.contains("向上"));
    }

    #[test]
    fn stable_series_is_quiet() {
        let mut s = vec![
            100.0, 101.0, 99.0, 100.5, 99.5, 100.0, 100.5, 99.0, 101.0, 100.0,
        ];
        s.push(100.2);
        assert!(detect(&s, false, true).is_none());
    }

    #[test]
    fn tiny_relative_change_on_huge_table_is_quiet() {
        // BSEG 每天在长：64,981,036 → 64,981,154（0.0002%）。统计上显著、业务上没意义。
        let mut s: Vec<f64> = (0..20).map(|i| 64_981_000.0 + (i % 3) as f64).collect();
        s.push(64_981_154.0);
        assert!(detect(&s, false, true).is_none());
    }

    #[test]
    fn mv_flatline_is_not_reported() {
        // 物化视图没变是常态：调用方传 allow_flatline=false 时不该报停更
        let s: Vec<f64> = vec![1875991.0; 12];
        assert!(detect(&s, false, false).is_none());
        // 同样的序列，同步表就可能真的是停更
        assert_eq!(detect(&s, false, true).unwrap().method, "flatline");
    }

    #[test]
    fn median_and_mad_are_robust() {
        let v = vec![1.0, 2.0, 3.0, 4.0, 100.0];
        assert_eq!(median(&v), 3.0);
        // MAD = median(|x-3|) = median(2,1,0,1,97) = 1 → sigma = 1.4826
        let s = mad_sigma(&v, 3.0);
        assert!((s - 1.4826).abs() < 1e-9, "sigma={s}");
    }
    #[test]
    fn freshness_improvement_is_not_an_anomaly() {
        // 真实场景：KNVP 从「2 天没同步」变成「每小时同步」，
        // 新鲜度由 ~162000s 掉到 175s —— 这是变好，不该报警。
        let mut s: Vec<f64> = (0..60).map(|i| 162_000.0 + (i as f64) * 20.0).collect();
        s.extend((0..40).map(|_| 175.0));
        let v = detect(&s, true, false);
        assert!(
            v.is_none(),
            "改善不该报警，实际得到 {:?}",
            v.map(|x| x.detail)
        );
    }

    #[test]
    fn freshness_staleness_is_an_anomaly() {
        // 反向：一直很勤（~200s），突然变成 2 天没更新 —— 这才该报。
        let mut s: Vec<f64> = (0..60)
            .map(|i| 180.0 + if i % 7 == 0 { 900.0 } else { 5.0 })
            .collect();
        s.extend((0..20).map(|_| 200_000.0));
        let v = detect(&s, true, false).expect("变旧应该报警");
        // 具体命中 mad 还是 cusum 取决于基线离散度，这里只要求「报出来了」。
        assert!(
            v.method == "mad" || v.method == "cusum",
            "实际 {}",
            v.method
        );
        assert!(v.level == "warn" || v.level == "error");
    }
}
