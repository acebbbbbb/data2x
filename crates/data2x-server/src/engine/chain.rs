//! 变更队列驱动（chain）：一轮 = 读队列 → 用单号触发同步任务 → 成功后推进水位。
//!
//! 为什么水位只是一个「时间戳减 overlap」而不是精确的 (日期,时间,变更号) 四元组：
//! 下游同步按单号是**幂等**的（先删后插），所以重复消费一批单号只是白干一点活，
//! 漏消费才是事故。把窗口往前重叠 overlap_secs 秒，边界上正在提交的单据也不会丢。
//!
//! 队列 SQL 里可用的占位符：
//!   :since        'YYYYMMDDHHMMSS' 形式的下界，例如 WHERE ("UDATE"||"UTIME") >= :since
//!   :since_date   'YYYYMMDD'，给 ERDAT/AEDAT/BUDAT 这类纯日期列用
//!   :since_time   'HHMMSS'，配 :since_date 用（SAP 的 ERDAT+ERZET 是分开的）
//!   :limit        本批最多取多少单（整数）
//! 返回的第一列就是单号；多出来的列忽略。

use crate::api::connections::load_cfg;
use crate::db::now;
use crate::engine::params::{self, Params};
use crate::meta::ConnCfg;
use crate::state::AppState;
use anyhow::{anyhow, Result};
use chrono::{Duration as CDur, Local};
use sqlx::Row;
use std::collections::BTreeSet;
use std::time::Duration;

pub const TS_FMT: &str = "%Y%m%d%H%M%S";

pub fn ts_minus(secs: i64) -> String {
    (Local::now() - CDur::seconds(secs))
        .format(TS_FMT)
        .to_string()
}

async fn select_rows(cfg: &ConnCfg, sql: &str) -> Result<Vec<Vec<String>>> {
    if crate::engine::source::is_hana(&cfg.kind) {
        let cfg = cfg.clone();
        let sql = sql.to_string();
        tokio::task::spawn_blocking(move || crate::meta::hana::query_rows(&cfg, &sql))
            .await
            .map_err(|e| anyhow!("查询线程崩溃: {e}"))?
    } else {
        crate::meta::mysql::query_rows(cfg, sql).await
    }
}

/// 跑一轮。返回 (本次触发的 run_id, 说明)；没有变更时 run_id 为 None。
pub async fn run_once(state: &AppState, chain_id: i64) -> Result<(Option<i64>, String)> {
    let row = sqlx::query("SELECT * FROM chain WHERE id = ?")
        .bind(chain_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| anyhow!("变更队列 {chain_id} 不存在"))?;

    let source_conn_id: i64 = row.get("source_conn_id");
    let queue_sql: String = row.get("queue_sql");
    let target_job_id: i64 = row.get("target_job_id");
    let param_name: String = row.get("param_name");
    let max_docs: i64 = row.get("max_docs");
    let overlap_secs: i64 = row.get::<Option<i64>, _>("overlap_secs").unwrap_or(300);
    let lookback_secs: i64 = row.get::<Option<i64>, _>("lookback_secs").unwrap_or(86_400);
    let last_wm: Option<String> = row.get::<Option<String>, _>("last_watermark");

    // 本轮窗口下界：有水位就用水位往前推 overlap，没有就从 lookback 天前开始
    let since = match last_wm.as_deref() {
        Some(w) if !w.trim().is_empty() => {
            let t = chrono::NaiveDateTime::parse_from_str(w.trim(), TS_FMT)
                .map_err(|e| anyhow!("水位 {w} 格式不对: {e}"))?;
            (t - CDur::seconds(overlap_secs)).format(TS_FMT).to_string()
        }
        _ => ts_minus(lookback_secs),
    };
    // 本轮窗口上界：失败时水位不动，成功时推到这里（再减 overlap），
    // 这样本轮读取之后才提交的单据，下一轮还能覆盖到。
    let capped_at = ts_minus(overlap_secs);

    let mut p: Params = Params::new();
    p.insert("since".into(), vec![since.clone()]);
    // 日期列（ERDAT/AEDAT/BUDAT 这类 CHAR(8)）只要日期部分
    p.insert(
        "since_date".into(),
        vec![since.chars().take(8).collect::<String>()],
    );
    // ERDAT 是纯日期，同一天里每一轮都会把当天所有新单再捞一遍；
    // 配上 ERZET（创建时刻）才能真正做到「只捞这一轮新增的」。
    p.insert(
        "since_time".into(),
        vec![since.chars().skip(8).take(6).collect::<String>()],
    );
    let cfg = load_cfg(&state.db, source_conn_id)
        .await
        .map_err(|e| anyhow!("读取源连接失败: {}", e.message))?;
    let mut docs: BTreeSet<String> = BTreeSet::new();
    // `max_docs` is a page size, not a per-run hard ceiling. Grow the query's
    // :limit until the window is exhausted (SQL without :limit returns the
    // whole set and terminates on the first enlarged pass). Re-running the
    // same capped prefix forever would never reach the rest of the window.
    let mut exhausted = false;
    let mut previous_row_count: Option<usize> = None;
    for fetch_round in 1..=100 {
        let want = max_docs
            .max(1)
            .saturating_add(i64::try_from(docs.len()).unwrap_or(i64::MAX));
        p.insert("limit".into(), vec![want.to_string()]);
        let sql = params::render_at(&queue_sql, &p, chrono::Local::now())?;
        let rows = select_rows(&cfg, &sql).await?;
        let row_count = rows.len();
        let before = docs.len();
        for r in &rows {
            if let Some(v) = r.first() {
                let v = v.trim().to_string();
                if !v.is_empty() {
                    docs.insert(v);
                }
            }
        }
        // Fewer rows than requested means the queue is exhausted. When a SQL
        // ignores :limit, the first pass already held the complete set; the
        // next (larger) request proves that by returning fewer than `want`.
        if row_count < want as usize {
            exhausted = true;
            break;
        }
        if docs.len() == before {
            // Equal row count with no new unique docs: do not spin forever.
            // Only treat it as complete when the upstream result set stopped
            // growing; otherwise keep the watermark for a safe retry.
            exhausted = previous_row_count == Some(row_count);
            break;
        }
        previous_row_count = Some(row_count);
        if fetch_round == 100 {
            break;
        }
    }

    if docs.is_empty() {
        let msg = format!("窗口 {since} 之后没有变更");
        sqlx::query(
            "UPDATE chain SET last_run_at=?, last_status='NOOP', last_message=?, updated_at=? WHERE id=?",
        )
        .bind(now())
        .bind(&msg)
        .bind(now())
        .bind(chain_id)
        .execute(&state.db)
        .await?;
        return Ok((None, msg));
    }

    let list: Vec<String> = docs.iter().cloned().collect();
    // 只有确认没有更多页了才推进水位；查询上限扩页失败时宁可不推进，
    // 也不能跳过窗口里还没取到的单号。
    let truncated = !exhausted;

    // 分批提交。两个硬上限逼着你必须分批：
    //   Doris  DELETE ... IN (...) 最多 1024 个元素（实测 1105 errCode=2）
    //   HANA   一句 SQL 里塞几千个字面量，hdbconnect 会报
    //          "cannot use parameter variable: DOCS"（实测 3,329 单就炸了）
    // 默认 800，留足余量。
    let batch_size = row
        .get::<Option<i64>, _>("batch_size")
        .unwrap_or(800)
        .clamp(1, 1024) as usize;
    let batches: Vec<&[String]> = list.chunks(batch_size).collect();
    let mut run_ids: Vec<i64> = Vec::new();
    let mut status = "SUCCEEDED".to_string();
    for (i, chunk) in batches.iter().enumerate() {
        let mut jp: Params = Params::new();
        jp.insert(param_name.clone(), chunk.to_vec());
        let run_id =
            match crate::engine::remote::start_sync(state, target_job_id, "chain", None, Some(jp))
                .await
            {
                Ok(id) => id,
                Err(e) => {
                    let msg = format!(
                        "触发同步任务失败（第 {}/{} 批）: {e:#}",
                        i + 1,
                        batches.len()
                    );
                    // BE-04：目标任务已有活动运行（RUNNING/PENDING）不是失败：本轮单据
                    // 先放着，水位不动，下一轮（含 overlap 回看）会重新捞到它们。
                    // 记成 FAILED 会让同步历史里一堆红字，看的人以为单据丢了。
                    // 按结构化错误（job_active）分支，不匹配中文文案。
                    let st = trigger_failure_status(&e);
                    finish(state, chain_id, st, &msg, None, &since, 0).await;
                    // 返回 Ok：这一轮「正常跳过」，不算错误，调度器不必打 warn
                    return Ok((None, msg));
                }
            };
        run_ids.push(run_id);
        // 等这一批跑完再决定下一批 / 水位：失败就停在这里，水位不前进
        status = wait_run(state, run_id, 3600).await;
        if status != "SUCCEEDED" {
            break;
        }
    }
    let run_id = run_ids.first().copied().unwrap_or(0);
    let batch_note = if batches.len() > 1 {
        format!(
            "（{} 批，run #{}…#{}）",
            batches.len(),
            run_id,
            run_ids.last().copied().unwrap_or(run_id)
        )
    } else {
        format!("（run #{run_id}）")
    };
    let msg = if truncated {
        format!(
            "窗口 {} → {} 命中单批上限 {} 张{} {}，水位不推进，\
             下一轮重跑同一窗口 —— 请调大 max_docs 或缩短 lookback/interval",
            since, capped_at, max_docs, batch_note, status
        )
    } else {
        format!(
            "窗口 {} → {}，{} 张单据{} {}",
            since,
            capped_at,
            list.len(),
            batch_note,
            status
        )
    };
    let ok = status == "SUCCEEDED" && !truncated;
    if ok {
        sqlx::query(
            "UPDATE chain SET last_watermark=?, last_run_at=?, last_status='SUCCEEDED', last_message=?, updated_at=? WHERE id=?",
        )
        .bind(&capped_at)
        .bind(now())
        .bind(&msg)
        .bind(now())
        .bind(chain_id)
        .execute(&state.db)
        .await?;
    } else {
        sqlx::query(
            "UPDATE chain SET last_run_at=?, last_status=?, last_message=?, updated_at=? WHERE id=?",
        )
        .bind(now())
        .bind(&status)
        .bind(&msg)
        .bind(now())
        .bind(chain_id)
        .execute(&state.db)
        .await?;
    }
    record(
        state, chain_id, &since, &capped_at, &list, run_id, &status, &msg,
    )
    .await;
    Ok((Some(run_id), msg))
}

async fn finish(
    state: &AppState,
    chain_id: i64,
    status: &str,
    msg: &str,
    run_id: Option<i64>,
    since: &str,
    docs: usize,
) {
    let _ = sqlx::query(
        "UPDATE chain SET last_run_at=?, last_status=?, last_message=?, updated_at=? WHERE id=?",
    )
    .bind(now())
    .bind(status)
    .bind(msg)
    .bind(now())
    .bind(chain_id)
    .execute(&state.db)
    .await;
    // 这是「这一轮根本没开始搬」的分支（队列拿不到、超量、空闲等），
    // 也写一条记录，但 marked=0：同步历史里它归到「变更队列」之外，
    // 不把真正的同步记录挤掉。
    let _ = sqlx::query(
        "INSERT INTO chain_run (chain_id, ts, since_ts, doc_cnt, run_id, status, message, marked) \
         VALUES (?,?,?,?,?,?,?,0)",
    )
    .bind(chain_id)
    .bind(now())
    .bind(since)
    .bind(docs as i64)
    .bind(run_id)
    .bind(status)
    .bind(msg)
    .execute(&state.db)
    .await;
}

#[allow(clippy::too_many_arguments)]
async fn record(
    state: &AppState,
    chain_id: i64,
    since: &str,
    until: &str,
    docs: &[String],
    run_id: i64,
    status: &str,
    msg: &str,
) {
    let sample = docs.iter().take(20).cloned().collect::<Vec<_>>().join(",");
    let id = sqlx::query(
        "INSERT INTO chain_run (chain_id, ts, since_ts, until_ts, doc_cnt, doc_sample, run_id, status, message) \
         VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .bind(chain_id)
    .bind(now())
    .bind(since)
    .bind(until)
    .bind(docs.len() as i64)
    .bind(sample)
    .bind(run_id)
    .bind(status)
    .bind(msg)
    .execute(&state.db)
    .await
    .map(|r| r.last_insert_rowid())
    .unwrap_or(0);
    // 抓到单据就推一条（空轮不推：15 分钟一次的空响会是噪声）
    if id > 0 {
        crate::notify_client::after_chain(state.clone(), id, docs.len() as i64);
    }
}

/// 等 run 结束，超时返回 TIMEOUT（水位不前进，下一轮重来）
async fn wait_run(state: &AppState, run_id: i64, max_secs: u64) -> String {
    let deadline = std::time::Instant::now() + Duration::from_secs(max_secs);
    loop {
        if let Ok(Some(st)) = sqlx::query_scalar::<_, String>("SELECT status FROM run WHERE id = ?")
            .bind(run_id)
            .fetch_optional(&state.db)
            .await
        {
            // 现在触发后先落 PENDING 队列，等派发器启动；PENDING 也要继续等，
            // 不能把它当成终态（以前会立刻返回 PENDING，水位不前进还记成异常状态）。
            if !matches!(st.as_str(), "RUNNING" | "PENDING" | "WAITING") {
                return st;
            }
        }
        if std::time::Instant::now() > deadline {
            return "TIMEOUT".into();
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

/// BE-04：触发失败时 chain 记录的状态。只有「目标任务已有活动运行」算正常跳过
/// （SKIPPED，水位不动，下一轮重试），其余才是 FAILED。
fn trigger_failure_status(err: &anyhow::Error) -> &'static str {
    if crate::engine::queue::is_job_active(err) {
        "SKIPPED"
    } else {
        "FAILED"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn job_active_is_skipped_not_failed() {
        let active: anyhow::Error =
            crate::engine::queue::StartError::job_active(42, "PENDING").into();
        assert_eq!(trigger_failure_status(&active), "SKIPPED");
        let other = anyhow!("源端连接失败");
        assert_eq!(trigger_failure_status(&other), "FAILED");
    }
}
