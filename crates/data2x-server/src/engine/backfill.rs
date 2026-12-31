//! 历史回填：把「2019-01-01 到今天」这种大区间切成 N 段小窗口，逐段跑同一个任务。
//!
//! 为什么不让用户手工分段：一次跑三个月的量，失败一次就要从头再来；切成一天一段
//! 之后，每段的进度落库（`backfill.cursor`），进程重启、任务失败都只是「这一段重跑」，
//! 已经同步好的日子不会被重复计算。本质上是把「一次大事务」拆成「N 次幂等小事务」。

use crate::engine::params::Params;
use crate::state::AppState;
use chrono::{Datelike, Duration, NaiveDate};
use sqlx::Row;

fn today() -> NaiveDate {
    chrono::Local::now().date_naive()
}

fn parse_date(s: &str) -> anyhow::Result<NaiveDate> {
    NaiveDate::parse_from_str(s.trim(), "%Y%m%d")
        .map_err(|_| anyhow::anyhow!("日期格式不对，要 YYYYMMDD：{s}"))
}

fn ymd(d: NaiveDate) -> String {
    format!("{:04}{:02}{:02}", d.year(), d.month(), d.day())
}

/// 撞上活动运行时的重试间隔（秒），默认 20；测试可调短。
fn retry_delay_secs() -> u64 {
    std::env::var("DATA2X_BACKFILL_RETRY_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|v| v.min(3600))
        .unwrap_or(20)
}

/// 等待单段运行结束的轮询间隔（毫秒），默认 5000；测试可调短。
fn wait_poll_ms() -> u64 {
    std::env::var("DATA2X_BACKFILL_POLL_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|v| v.clamp(20, 60_000))
        .unwrap_or(5000)
}

/// 一段的渲染参数。任务 WHERE 里用 `:since_date` / `:until_date` 之类的占位符，
/// 语义统一为「左闭右开」，这样相邻两段不会重复也不会漏。
pub fn segment_params(from: NaiveDate, to_exclusive: NaiveDate) -> Params {
    let mut p: Params = std::collections::HashMap::new();
    let since = format!("{} 00:00:00", from.format("%Y-%m-%d"));
    let until = format!("{} 00:00:00", to_exclusive.format("%Y-%m-%d"));
    p.insert("since".into(), vec![since.clone()]);
    p.insert("since_date".into(), vec![ymd(from)]);
    p.insert("since_time".into(), vec!["000000".into()]);
    p.insert("until".into(), vec![until]);
    p.insert("until_date".into(), vec![ymd(to_exclusive)]);
    p.insert("until_time".into(), vec!["000000".into()]);
    p
}

/// 起一张回填单并立刻在后台驱动；与「跑一次任务」互斥的检查交给 runner。
pub async fn start(
    state: AppState,
    job_id: i64,
    from_date: &str,
    to_date: &str,
    step_days: i64,
) -> anyhow::Result<i64> {
    let step = step_days.clamp(1, 366);
    let from = parse_date(from_date)?;
    let to = parse_date(to_date)?;
    if to < from {
        anyhow::bail!("结束日期不能早于开始日期");
    }
    if to > today() {
        anyhow::bail!("结束日期不能晚于今天（未来的日期没有数据）");
    }
    // 同一个任务只允许一张在跑的回填单：两张同时跑会互相抢 job 的运行锁。
    let busy: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM backfill WHERE job_id = ? AND status IN ('pending','running')",
    )
    .bind(job_id)
    .fetch_one(&state.db)
    .await?;
    if busy > 0 {
        anyhow::bail!("这个任务已有回填在进行中");
    }
    let total = ((to - from).num_days() + step) / step;
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO backfill (job_id, from_date, to_date, step_days, status, cursor, total, done, created_at, updated_at) \
         VALUES (?, ?, ?, ?, 'pending', ?, ?, 0, ?, ?) RETURNING id",
    )
    .bind(job_id)
    .bind(ymd(from))
    .bind(ymd(to))
    .bind(step)
    .bind(ymd(from))
    .bind(total)
    .bind(&now)
    .bind(&now)
    .fetch_one(&state.db)
    .await?;
    spawn(state, id);
    Ok(id)
}

/// 进程启动时把没跑完的回填单接上（否则一次重启就把它晾在 running）。
pub async fn resume_all(state: AppState) {
    let ids: Vec<i64> = sqlx::query_scalar(
        "SELECT id FROM backfill WHERE status IN ('pending','running') ORDER BY id",
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    for id in ids {
        tracing::info!("回填 #{id}：接上未完成的进度");
        spawn(state.clone(), id);
    }
}

/// 后台驱动。用独立 tokio 任务而不是塞进调度器 tick：一段可能要跑几十分钟，
/// 塞进 tick 会把整个调度循环堵住。
pub fn spawn(state: AppState, id: i64) {
    tokio::spawn(async move {
        if let Err(e) = drive(state.clone(), id).await {
            tracing::warn!("回填 #{id} 中断：{e:#}");
            let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
            let _ = sqlx::query(
                "UPDATE backfill SET status='failed', message=?, updated_at=? WHERE id=? AND status IN ('pending','running')",
            )
            .bind(format!("{e:#}"))
            .bind(&now)
            .bind(id)
            .execute(&state.db)
            .await;
        }
    });
}

async fn set_status(state: &AppState, id: i64, status: &str, message: Option<&str>) {
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let _ = sqlx::query(
        "UPDATE backfill SET status=?, message=COALESCE(?, message), updated_at=? WHERE id=?",
    )
    .bind(status)
    .bind(message)
    .bind(&now)
    .bind(id)
    .execute(&state.db)
    .await;
}

async fn drive(state: AppState, id: i64) -> anyhow::Result<()> {
    let row = sqlx::query("SELECT * FROM backfill WHERE id = ?")
        .bind(id)
        .fetch_one(&state.db)
        .await?;
    let job_id: i64 = row.get("job_id");
    let to = parse_date(&row.get::<String, _>("to_date"))?;
    let step: i64 = row.get("step_days");
    let mut cursor = match row.get::<Option<String>, _>("cursor") {
        Some(c) if !c.trim().is_empty() => parse_date(&c)?,
        _ => parse_date(&row.get::<String, _>("from_date"))?,
    };
    if row.get::<String, _>("status") == "done" {
        return Ok(());
    }
    set_status(&state, id, "running", None).await;

    loop {
        // 每段开始前重读状态：用户点「取消」时下一次轮询就能看到。
        let st: String = sqlx::query_scalar("SELECT status FROM backfill WHERE id = ?")
            .bind(id)
            .fetch_one(&state.db)
            .await?;
        if st == "canceled" || st == "failed" {
            return Ok(());
        }
        if cursor > to {
            set_status(&state, id, "done", Some("全部区间已回填完成")).await;
            return Ok(());
        }
        let seg_to = std::cmp::min(cursor + Duration::days(step), to + Duration::days(1));
        let params = segment_params(cursor, seg_to);

        let run_id = loop {
            // BE-02：统一走 remote::start_sync，尊重 executor_url（拆分部署不在 control
            // 本地执行）；BE-04：按结构化错误（job_active）等待重试，不匹配中文文案。
            match crate::engine::remote::start_sync(
                &state,
                job_id,
                "backfill",
                None,
                Some(params.clone()),
            )
            .await
            {
                Ok(rid) => break rid,
                Err(e) => {
                    let msg = format!("{e:#}");
                    // 任务正被别的运行占着（定时调度/手动触发）——等它跑完再继续，
                    // 不要因此把整张回填单判失败。
                    if crate::engine::queue::start_error(&e)
                        .is_some_and(|se| se.retryable_conflict())
                    {
                        tokio::time::sleep(std::time::Duration::from_secs(retry_delay_secs()))
                            .await;
                        continue;
                    }
                    anyhow::bail!("第 {} 段提交失败：{msg}", ymd(cursor));
                }
            }
        };

        // 等这一段跑完。超时给 6 小时：单段是一天/几天的数据，正常几分钟。
        let mut waited = 0u32;
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(wait_poll_ms())).await;
            waited += 5;
            let st: Option<String> = sqlx::query_scalar("SELECT status FROM run WHERE id = ?")
                .bind(run_id)
                .fetch_optional(&state.db)
                .await
                .ok()
                .flatten();
            match st.as_deref() {
                Some("SUCCEEDED") => break,
                Some("FAILED") | Some("STOPPED") => {
                    anyhow::bail!("第 {} 段的运行 #{run_id} 失败，回填停在这里（修好后重新提交会从该日期继续）", ymd(cursor));
                }
                Some("CANCELED") => return Ok(()),
                _ => {}
            }
            if waited >= 6 * 3600 {
                anyhow::bail!("第 {} 段的运行 #{run_id} 超时（6 小时）", ymd(cursor));
            }
        }

        cursor = seg_to;
        let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
        sqlx::query("UPDATE backfill SET cursor=?, done=done+1, updated_at=? WHERE id=?")
            .bind(ymd(std::cmp::min(cursor, to + Duration::days(1))))
            .bind(&now)
            .bind(id)
            .execute(&state.db)
            .await?;
        crate::db::event(
            &state.db,
            run_id,
            "info",
            None,
            &format!(
                "回填进度：{} 段完成（下一起点 {}）",
                cursor - Duration::days(step),
                ymd(cursor)
            ),
        )
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segment_params_are_left_closed_right_open() {
        let from = parse_date("20260101").unwrap();
        let to = parse_date("20260108").unwrap();
        let p = segment_params(from, to);
        assert_eq!(p["since_date"], vec!["20260101".to_string()]);
        assert_eq!(p["until_date"], vec!["20260108".to_string()]);
        assert_eq!(p["since"], vec!["2026-01-01 00:00:00".to_string()]);
    }

    #[test]
    fn ymd_roundtrip() {
        let d = parse_date("20261231").unwrap();
        assert_eq!(ymd(d), "20261231");
        assert!(parse_date("2026-12-31").is_err());
    }

    #[cfg(all(feature = "svc_executor", feature = "svc_dataapi"))]
    fn test_state(db: sqlx::SqlitePool) -> AppState {
        use crate::state::Settings;
        use std::sync::Arc;
        AppState {
            db,
            st: crate::engine::seatunnel::StClient::new("http://127.0.0.1:1".to_string()),
            native: Arc::new(crate::engine::native::Hub::new()),
            running: Default::default(),
            sem: Arc::new(tokio::sync::Semaphore::new(1)),
            gate: Arc::new(crate::engine::resource::Gate::new()),
            limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
            cfg: Arc::new(Settings {
                engine: "native".into(),
                st_url: "http://127.0.0.1:1".into(),
                work_dir: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../../../data/_testtmp/be-queue-tests")
                    .join("work")
                    .to_string_lossy()
                    .to_string(),
                retries: 0,
                poll_ms: 50,
                webhook: None,
                webhook_kind: "dingtalk".into(),
                webhook_on: "fail".into(),
                max_runs: 1,
                role: "executor".into(),
                internal_token: "test-token-0123456789abcdef0123456789abcdef".into(),
                executor_url: None,
                notify_url: None,
                deps: vec![],
                auth_on: false,
                session_hours: 1,
            }),
        }
    }

    /// BE-04：回填段遇到目标任务已有 PENDING/RUNNING 运行（结构化 job_active）
    /// 不把整张回填单判 failed，而是等待后重试并最终成功。
    #[cfg(all(feature = "svc_executor", feature = "svc_dataapi"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn drive_waits_on_job_active_and_eventually_succeeds() {
        std::env::set_var("DATA2X_PRECHECK", "off");
        std::env::set_var("DATA2X_BACKFILL_RETRY_SECS", "0");
        std::env::set_var("DATA2X_BACKFILL_POLL_MS", "20");
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../data/_testtmp/be-queue-tests");
        std::fs::create_dir_all(&dir).ok();
        let path = dir.join(format!("backfill-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let db = crate::db::open(path.to_str().unwrap()).await.unwrap();
        let ts = crate::db::now();
        for (id, name, kind, host, port, database) in [
            (1i64, "src-bf", "hana", "127.0.0.1", 1i64, "T"),
            (2i64, "dst-bf", "doris", "192.0.2.1", 3306i64, "ODS"),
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
            .execute(&db)
            .await
            .unwrap();
        }
        let job: i64 = sqlx::query_scalar(
            "INSERT INTO job (name, source_conn_id, target_conn_id, target_db, created_at, updated_at) \
             VALUES ('j-backfill', 1, 2, 'ODS', ?, ?) RETURNING id",
        )
        .bind(&ts)
        .bind(&ts)
        .fetch_one(&db)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO job_table (job_id, source_schema, source_table, target_table, load_mode, created_at, updated_at) \
             VALUES (?, 'S', 'T', 'TT', 'full', ?, ?)",
        )
        .bind(job)
        .bind(&ts)
        .bind(&ts)
        .execute(&db)
        .await
        .unwrap();
        // 目标 job 已有一条 PENDING 运行：回填首段会撞 job_active。
        let old: i64 = sqlx::query_scalar(
            "INSERT INTO run (job_id, trigger, status, total_tables, started_at, queued_at) \
             VALUES (?, 'cron', 'PENDING', 1, ?, ?) RETURNING id",
        )
        .bind(job)
        .bind(&ts)
        .bind(&ts)
        .fetch_one(&db)
        .await
        .unwrap();
        let bf: i64 = sqlx::query_scalar(
            "INSERT INTO backfill (job_id, from_date, to_date, step_days, status, cursor, total, done, created_at, updated_at) \
             VALUES (?, '20260101', '20260101', 1, 'pending', '20260101', 1, 0, ?, ?) RETURNING id",
        )
        .bind(job)
        .bind(&ts)
        .bind(&ts)
        .fetch_one(&db)
        .await
        .unwrap();

        // 后台模拟：旧运行 150ms 后结束；随后把回填新提交的 run 置 SUCCEEDED。
        let db2 = db.clone();
        let bg = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            sqlx::query("UPDATE run SET status='SUCCEEDED', finished_at=? WHERE id=?")
                .bind(crate::db::now())
                .bind(old)
                .execute(&db2)
                .await
                .unwrap();
            for _ in 0..300 {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                let new_id: Option<i64> = sqlx::query_scalar(
                    "SELECT id FROM run WHERE job_id = ? AND id <> ? ORDER BY id DESC LIMIT 1",
                )
                .bind(job)
                .bind(old)
                .fetch_optional(&db2)
                .await
                .unwrap();
                if let Some(id) = new_id {
                    sqlx::query("UPDATE run SET status='SUCCEEDED', finished_at=? WHERE id=?")
                        .bind(crate::db::now())
                        .bind(id)
                        .execute(&db2)
                        .await
                        .unwrap();
                    return;
                }
            }
            panic!("回填重试后没有提交新 run");
        });

        let state = test_state(db.clone());
        drive(state.clone(), bf)
            .await
            .expect("job_active 应等待重试而不是把回填单判失败");
        bg.await.unwrap();
        let (status, done, msg): (String, i64, Option<String>) =
            sqlx::query_as("SELECT status, done, message FROM backfill WHERE id = ?")
                .bind(bf)
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!(status, "done", "回填应最终完成，message={msg:?}");
        assert_eq!(done, 1);
        let old_st: String = sqlx::query_scalar("SELECT status FROM run WHERE id = ?")
            .bind(old)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(old_st, "SUCCEEDED", "旧运行不应被回填改动/抬优先级");
        let _ = std::fs::remove_file(&path);
    }
}
