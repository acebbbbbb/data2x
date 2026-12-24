use crate::engine::runner;
use crate::state::AppState;
use chrono::{DateTime, Duration as CDur, Local};
use cron::Schedule;
use sqlx::Row;
use std::collections::HashMap;
use std::str::FromStr;
use std::time::Duration;

/// 兼容两种写法：5 段（分 时 日 月 周，系统 cron 习惯）和 6 段（秒 分 时 日 月 周）。
/// cron crate 要求带秒，所以 5 段时补一个 0 秒。
pub fn parse_cron(s: &str) -> Option<Schedule> {
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    let n = t.split_whitespace().count();
    let normalized = if n == 5 {
        format!("0 {t}")
    } else {
        t.to_string()
    };
    Schedule::from_str(&normalized).ok()
}

/// 每 15 秒扫一次：到点就触发，重叠运行直接跳过
pub fn spawn(state: AppState) {
    // 慢活（统计/健康/质量/异常/备份/依赖）走独立循环，不能堵在下面这个 15 秒的调度循环里。
    spawn_maintenance(state.clone());
    tokio::spawn(async move {
        let mut last: HashMap<i64, DateTime<Local>> = HashMap::new();
        let mut pending: HashMap<i64, Pending> = HashMap::new();
        loop {
            let t0 = std::time::Instant::now();
            if let Err(e) = tick(&state, &mut last, &mut pending).await {
                tracing::warn!("scheduler tick: {e:#}");
            }
            // 主循环必须是毫秒级的。一旦变慢，说明又有人把慢活塞回 tick 里了——
            // 这条日志就是给那种回归用的哨兵。
            let ms = t0.elapsed().as_millis();
            if ms > 5_000 {
                tracing::warn!("scheduler tick 耗时 {ms} ms，调度循环被慢活阻塞了，检查 tick() 里是否 await 了慢任务");
            }
            tokio::time::sleep(Duration::from_secs(15)).await;
        }
    });
}

/// 到点但没能启动的任务：留在 pending 里每分钟重试一次。
///
/// 为什么需要它：源库连接是串行的（同一台 HANA 上的同步排队走），一张几百万行的
/// 全量任务会占住 5–10 分钟。如果 cron 到点那一刻正好被占，原来的实现就直接跳过、
/// 等下一个整点——用户看到的是「这张表一小时没更新」。有了 pending，本次周期内
/// 只要源库空出来就会补跑，最多拖 `DATA2X_CRON_GRACE_MIN` 分钟（默认 45）。
struct Pending {
    /// 本该触发的时刻（只用于日志与去重）
    due: DateTime<Local>,
    /// 超过这个时刻还没跑成就放弃，等下一个 cron 周期
    deadline: DateTime<Local>,
    /// 上次尝试时间（保留用于排查）
    last_try: DateTime<Local>,
    /// 上次把「没排上」写进日志的时间：重试每 15 秒一次，但日志压到 60 秒一条
    last_log: DateTime<Local>,
}

/// 到点没启动的原因。前三种都算「一会儿再试」，只有 Fatal 才真的放弃。
enum Skip {
    Busy(String),
    Queue(String),
    Dep(String),
    Fatal,
}

fn grace_minutes() -> i64 {
    std::env::var("DATA2X_CRON_GRACE_MIN")
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(45)
        .clamp(0, 24 * 60)
}

/// 启动一次。成功返回 Ok，没启动返回原因。
async fn start_job(state: &AppState, id: i64, name: &str) -> Result<(), Skip> {
    // 同一个表被拆成「增量 / 兜底 / 年扫」多个子任务后，它们的触发时刻会撞上：
    // 兜底窗口本来就盖住增量窗口，两个一起跑等于把同一批行读两遍，还互相抢源端链路。
    match busy(state, id).await {
        Ok(Some(why)) => return Err(Skip::Busy(why)),
        Ok(None) => {}
        // P1-07 fail-closed：并发/资源锁状态查询失败时绝不「照常触发」——
        // runner 也会再查一次并拒绝启动；这里提前挡住，避免白白 create 一个跳过的 run。
        Err(e) => {
            tracing::warn!("任务 {name} 检查并发/资源锁状态失败，本次不触发（fail-closed）: {e:#}");
            return Err(Skip::Queue(format!(
                "并发/资源锁状态查询失败，本次跳过（不启动）：{e:#}"
            )));
        }
    }
    // 任务依赖：上游在窗口内没成功过就不触发。上游慢是常态，不是故障。
    if let Some(why) = crate::engine::dag::blocked(state, id).await {
        return Err(Skip::Dep(why));
    }
    match runner::start(state.clone(), id, "cron").await {
        Ok(run_id) => {
            tracing::info!("任务 {name} 定时触发 → run #{run_id}");
            Ok(())
        }
        // 「排队中」不是故障：源端还有同资源的同步在跑，一会儿会重试。
        Err(e) => {
            let m = format!("{e:#}");
            if m.contains("排队中") {
                Err(Skip::Queue(m))
            } else {
                tracing::warn!("任务 {name} 本轮跳过: {m}");
                Err(Skip::Fatal)
            }
        }
    }
}

async fn tick(
    state: &AppState,
    last: &mut HashMap<i64, DateTime<Local>>,
    pending: &mut HashMap<i64, Pending>,
) -> anyhow::Result<()> {
    tick_chains(state).await?;
    let rows = sqlx::query(
        "SELECT id, name, cron FROM job WHERE enabled = 1 AND cron IS NOT NULL AND TRIM(cron) <> ''",
    )
    .fetch_all(&state.db)
    .await?;

    // 一律按本机时区解释 cron，用户写 02:00 就是凌晨两点
    let now = Local::now();
    let seen: Vec<i64> = rows.iter().map(|r| r.get::<i64, _>("id")).collect();
    last.retain(|k, _| seen.contains(k));

    // 到点没跑成的任务：每个 tick（15 秒）都试一次。原来压到 60 秒一次，结果是
    // 一个 5 秒的小表也要排队 1 分钟——整点那 40 分钟只够跑 40 个任务。
    // 现在只要源库空了，下一个 tick 就会把队列里最早的那个放出去。
    pending.retain(|k, _| seen.contains(k));
    let due_now: Vec<(i64, String)> = rows
        .iter()
        .filter_map(|r| {
            let id: i64 = r.get("id");
            let p = pending.get(&id)?;
            if now < p.deadline {
                Some((id, r.get::<String, _>("name")))
            } else {
                None
            }
        })
        .collect();
    for (id, name) in due_now {
        let mut log_it = false;
        if let Some(p) = pending.get_mut(&id) {
            if now >= p.last_log + CDur::seconds(60) {
                p.last_log = now;
                log_it = true;
            }
            p.last_try = now;
        }
        let skip = match start_job(state, id, &name).await {
            Ok(()) => {
                pending.remove(&id);
                tracing::info!("任务 {name} 已补跑（本周期内重试成功）");
                continue;
            }
            Err(s) => s,
        };
        match skip {
            Skip::Fatal => {
                pending.remove(&id);
            }
            Skip::Busy(m) | Skip::Queue(m) | Skip::Dep(m) => {
                if log_it {
                    tracing::info!("任务 {name} 还在排队等源库：{m}");
                }
            }
        }
    }
    // 过期的清掉，日志留一条，方便查「这一小时为什么没跑」
    for (id, p) in pending.iter() {
        if now >= p.deadline {
            let name = rows
                .iter()
                .find(|r| r.get::<i64, _>("id") == *id)
                .map(|r| r.get::<String, _>("name"))
                .unwrap_or_default();
            tracing::warn!(
                "任务 {name} 本周期内一直没排上（应触发于 {}），放弃，等下一个 cron 周期",
                p.due.format("%H:%M:%S")
            );
        }
    }
    pending.retain(|_, p| now < p.deadline);

    for row in &rows {
        let id: i64 = row.get("id");
        let name: String = row.get("name");
        let cron: String = row.get("cron");
        let Some(sched) = parse_cron(&cron) else {
            tracing::warn!("任务 {name} 的 cron 表达式无法解析: {cron}");
            continue;
        };

        // 找出 (now-2min, now] 区间内最近一次触发点
        let window_start = now - CDur::minutes(2);
        let mut due: Option<DateTime<Local>> = None;
        for t in sched.after(&window_start) {
            if t <= now {
                due = Some(t);
            } else {
                break;
            }
        }
        let Some(due) = due else {
            last.entry(id).or_insert(now);
            continue;
        };

        // 第一次见到这个任务时只登记，不补跑历史
        let prev = *last.entry(id).or_insert(now);
        if due <= prev {
            continue;
        }
        last.insert(id, due);

        // 到点但没跑成（源库被占 / 上游没完成）就挪进 pending，本轮周期内继续重试，
        // 不要白丢一小时。
        if let Err(skip) = start_job(state, id, &name).await {
            match skip {
                Skip::Fatal => {}
                Skip::Busy(m) | Skip::Queue(m) | Skip::Dep(m) => {
                    let grace = grace_minutes();
                    if grace > 0 {
                        tracing::info!("任务 {name} 到点没跑成，接下来 {grace} 分钟内重试：{m}");
                        pending.insert(
                            id,
                            Pending {
                                due,
                                deadline: due + CDur::minutes(grace),
                                last_try: now,
                                last_log: now,
                            },
                        );
                    }
                }
            }
        }
    }

    // 定时触发处理完再看两类「运行态」告警：它们读的是库里的现状，跟本轮触发了谁无关。
    // 任何一步出错都只记 warn，绝不让 tick 返回 Err——告警坏了不能连累调度。
    if let Err(e) = tick_sla(state).await {
        tracing::warn!("SLA 检查失败: {e:#}");
    }
    if let Err(e) = tick_failstreak(state).await {
        tracing::warn!("连续失败检查失败: {e:#}");
    }
    // 注意：这里只做「cron 到点触发」这一件事，绝不 await 任何慢活。
    //
    // 曾经 stats/health/quality/anomaly/backup/dag 都在这里顺序 await，结果
    // health 采一轮 68 张表 + 17 个 MV 要几分钟，整个调度循环跟着停住——表现是
    // 每小时任务到点不触发、日志停在某一秒不再滚动。慢活现在由
    // `spawn_maintenance()` 各自独立循环，互不阻塞，也永不阻塞 cron。
    Ok(())
}

/// 后台维护任务：每个模块一个独立循环，间隔大于自身单次耗时，天然不会重叠。
///
/// 这些任务原来被塞在 `tick()` 里顺序执行，而 `tick()` 是每 15 秒一循环的调度
/// 主循环，于是「数据健康采样」这种分钟级任务会把整点触发的调度一起卡死。
/// 拆出来后，cron 主循环只保留毫秒级的「查 job 表 + 判断到点」。
fn spawn_maintenance(state: AppState) {
    fn every<F, Fut>(name: &'static str, secs: u64, f: F)
    where
        F: Fn() -> Fut + Send + 'static,
        Fut: std::future::Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(secs)).await;
                if let Err(e) = f().await {
                    tracing::warn!("{name} 失败: {e:#}");
                }
            }
        });
    }

    // 统计采样：60 秒一轮（内部还有自己的分钟节流）
    {
        let s = state.clone();
        every("统计采样", 60, move || {
            let s = s.clone();
            async move {
                super::stats::tick(&s).await;
                anyhow::Ok(())
            }
        });
    }
    // 数据健康巡检：15 分钟一轮
    {
        let s = state.clone();
        every("数据健康巡检", 900, move || {
            let s = s.clone();
            async move {
                super::health::tick(&s).await;
                anyhow::Ok(())
            }
        });
    }
    // 质量断言定时执行：60 秒扫一次到期的断言
    {
        let s = state.clone();
        every("定时质量断言", 60, move || {
            let s = s.clone();
            async move { super::quality::tick(&s).await.map(|_| ()) }
        });
    }
    // 异常检测：60 分钟一轮
    {
        let s = state.clone();
        every("异常检测", 3600, move || {
            let s = s.clone();
            async move { super::anomaly::tick(&s).await.map(|_| ()) }
        });
    }
    // 备份：60 秒扫一次（内部按天判重）
    {
        let s = state.clone();
        every("备份", 60, move || {
            let s = s.clone();
            async move { super::backup::tick(&s).await }
        });
    }
    // 依赖巡检：5 分钟一次，清掉指向已删除任务的悬空边
    {
        let s = state.clone();
        every("依赖巡检", 300, move || {
            let s = s.clone();
            async move { super::dag::tick(&s).await }
        });
    }
    // 删除对账（P0/P2 的闭环）：只有显式配了 DATA2X_RECONCILE_HOURS>0 才启动。
    // 默认关闭，因为这个循环会 DELETE 目标行——不能靠「默认开」去赌用户看懂了。
    {
        let hours = std::env::var("DATA2X_RECONCILE_HOURS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(0)
            .clamp(0, 24 * 30);
        if hours > 0 {
            tracing::info!("删除对账已武装：每 {hours} 小时扫一遍 reconcile_after=1 的任务");
            let s = state.clone();
            every("删除对账", hours * 3600, move || {
                let s = s.clone();
                async move { super::reconcile::sweep(&s).await.map(|_| ()) }
            });
        }
    }
}

/// SLA 超时告警：只检查配了 `sla_minutes`（>0）且启用的任务。
///
/// 去重用 `run_event` 而不是进程内集合：重启、多实例都不会重复告警。代价是每个
/// 超时的 run 多一次走 `idx_run_event_run` 的 COUNT，很便宜。
async fn tick_sla(state: &AppState) -> anyhow::Result<()> {
    let jobs = sqlx::query(
        "SELECT id, name, sla_minutes FROM job WHERE enabled = 1 AND sla_minutes > 0 LIMIT 200",
    )
    .fetch_all(&state.db)
    .await?;

    let now = Local::now();
    for job in jobs {
        let job_id: i64 = job.get("id");
        let name: String = job.get("name");
        let sla: i64 = job.get("sla_minutes");
        // 正常一个任务只会有一条 RUNNING；取最新一条，历史上卡死没收敛的旧 run
        // 不会挡住新一轮运行的 SLA 检查。
        let run = sqlx::query(
            "SELECT id, started_at FROM run WHERE job_id = ? AND status = 'RUNNING' \
             ORDER BY id DESC LIMIT 1",
        )
        .bind(job_id)
        .fetch_optional(&state.db)
        .await;
        let run = match run {
            Ok(Some(r)) => r,
            Ok(None) => continue,
            Err(e) => {
                tracing::warn!("SLA 检查任务 {name} 的运行状态失败: {e:#}");
                continue;
            }
        };
        let run_id: i64 = run.get("id");
        let started_at: String = run.get("started_at");
        let Some(minutes) = minutes_since(&started_at, now) else {
            // 时间戳解析失败说明库里有脏数据，跳过这一条即可，不能让整轮 tick 失败
            continue;
        };
        if minutes <= sla {
            continue;
        }
        let dup: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM run_event WHERE run_id = ? AND message LIKE 'SLA 超时%'",
        )
        .bind(run_id)
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
        if dup > 0 {
            continue;
        }
        // 先写事件再发：事件本身就是下一轮的去重依据。发送丢到后台是因为渠道有
        // 15 秒超时，在 tick 里同步等会把后面的定时触发整体拖慢。
        crate::db::event(
            &state.db,
            run_id,
            "warn",
            Some(name.as_str()),
            &format!("SLA 超时：已运行 {minutes} 分钟，超过阈值 {sla} 分钟"),
        )
        .await;
        let title = format!("[Data2X] {name} 运行超时");
        let body = sla_body(&name, run_id, minutes, sla, &started_at);
        let st = state.clone();
        tokio::spawn(async move {
            let sent = crate::notify_client::send_alert(&st, "sla", &title, &body, run_id).await;
            if sent == 0 {
                tracing::warn!("run #{run_id} SLA 超时，但没有发送成功的通知渠道");
            }
        });
        tracing::warn!("任务 {name} run #{run_id} SLA 超时（已 {minutes} 分钟，阈值 {sla} 分钟）");
    }
    Ok(())
}

/// 连续失败告警：对每个启用的任务看最近 `alert_after_fails` 条已结束的运行
/// （只有 FAILED / STOPPED 算失败），全部失败才告警。
///
/// 去重不只看最新一条 run_event：同一段连续失败里第 4、5 次也会满足条件，只查最新
/// run 的事件会每失败一次再发一遍。这里把去重范围限定在「这 N 条里最老那条 run 之后」，
/// 同一段失败只告警一次，直到出现一次成功把 streak 重置。
async fn tick_failstreak(state: &AppState) -> anyhow::Result<()> {
    let jobs = sqlx::query(
        "SELECT id, name, COALESCE(alert_after_fails, 3) AS need FROM job \
         WHERE enabled = 1 LIMIT 500",
    )
    .fetch_all(&state.db)
    .await?;

    for job in jobs {
        let job_id: i64 = job.get("id");
        let name: String = job.get("name");
        let need: i64 = job.get::<i64, _>("need").max(1);
        // 只取已结束的运行：还在排队/运行中的既不算失败，也不该打断 streak 判断
        // （否则一次卡住会让告警永远触发不了）。
        let rows = sqlx::query(
            "SELECT id, status FROM run WHERE job_id = ? \
             AND status NOT IN ('RUNNING','PENDING','WAITING') ORDER BY id DESC LIMIT ?",
        )
        .bind(job_id)
        .bind(need)
        .fetch_all(&state.db)
        .await;
        let rows = match rows {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!("连续失败检查任务 {name} 的运行历史失败: {e:#}");
                continue;
            }
        };
        if rows.len() < need as usize {
            continue;
        }
        // 最近 N 条必须全是失败：成功或跳过都会重置 streak
        let all_failed = rows.iter().all(|r| {
            let st: String = r.get("status");
            matches!(st.as_str(), "FAILED" | "STOPPED")
        });
        if !all_failed {
            continue;
        }
        let latest: i64 = rows[0].get("id");
        let oldest: i64 = rows[rows.len() - 1].get("id");
        let dup: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM run_event e JOIN run r ON r.id = e.run_id \
             WHERE r.job_id = ? AND e.run_id >= ? AND e.message LIKE '连续失败%'",
        )
        .bind(job_id)
        .bind(oldest)
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
        if dup > 0 {
            continue;
        }
        crate::db::event(
            &state.db,
            latest,
            "warn",
            Some(name.as_str()),
            &format!("连续失败：最近 {need} 次运行全部失败（最近一次 #{latest}）"),
        )
        .await;
        let title = format!("[Data2X] {name} 连续失败");
        let body = streak_body(&name, need, latest);
        let st = state.clone();
        tokio::spawn(async move {
            let sent =
                crate::notify_client::send_alert(&st, "failstreak", &title, &body, latest).await;
            if sent == 0 {
                tracing::warn!("run #{latest} 连续失败，但没有发送成功的通知渠道");
            }
        });
        tracing::warn!("任务 {name} 最近 {need} 次运行全部失败，已告警（run #{latest}）");
    }
    Ok(())
}

/// 已运行分钟数。`started_at` 是库里的 RFC3339 本地时间；解析失败返回 None，
/// 由调用方跳过——历史脏数据不该让整轮检查 panic 或返回 Err。
fn minutes_since(started_at: &str, now: DateTime<Local>) -> Option<i64> {
    let t = DateTime::parse_from_rfc3339(started_at).ok()?;
    Some(
        now.signed_duration_since(t.with_timezone(&Local))
            .num_minutes(),
    )
}

/// 告警正文单独拼：`send_one` 只把 title 和 body 用换行连起来，正文内部的分行自己拼，
/// 这样钉钉/飞书/企业微信看到的都是一行一条的短消息，不会被渠道二次截断。
fn sla_body(name: &str, run_id: i64, minutes: i64, sla: i64, started_at: &str) -> String {
    [
        format!("任务：{name}"),
        format!("运行编号：#{run_id}"),
        format!("已运行：{minutes} 分钟（SLA {sla} 分钟）"),
        format!("开始时间：{started_at}"),
        "请检查源端/目标端是否阻塞。".to_string(),
    ]
    .join("\n")
}

fn streak_body(name: &str, need: i64, latest: i64) -> String {
    [
        format!("任务：{name}"),
        format!("最近 {need} 次运行全部失败"),
        format!("最近一次：#{latest}"),
        "请尽快检查同步日志。".to_string(),
    ]
    .join("\n")
}

/// 正在跑的队列（进程内）。不能靠「先把 last_run_at 写掉」来占位：
/// 那样界面会先显示一个新的时间戳、状态却还是上一轮的，看着像「跑了但没记录」。
fn in_flight() -> &'static tokio::sync::Mutex<std::collections::HashSet<i64>> {
    static S: std::sync::OnceLock<tokio::sync::Mutex<std::collections::HashSet<i64>>> =
        std::sync::OnceLock::new();
    S.get_or_init(|| tokio::sync::Mutex::new(std::collections::HashSet::new()))
}

/// 变更队列：到间隔就跑一轮。上一轮还没结束就跳过，不叠加。
async fn tick_chains(state: &AppState) -> anyhow::Result<()> {
    let rows =
        sqlx::query("SELECT id, name, interval_secs, last_run_at FROM chain WHERE enabled = 1")
            .fetch_all(&state.db)
            .await?;
    let now = Local::now();
    for r in rows {
        let id: i64 = r.get("id");
        let name: String = r.get("name");
        let every: i64 = r
            .get::<Option<i64>, _>("interval_secs")
            .unwrap_or(60)
            .max(10);
        let last_at: Option<String> = r.get::<Option<String>, _>("last_run_at");
        let due = match last_at.as_deref() {
            None => true,
            Some(s) => match chrono::DateTime::parse_from_rfc3339(s) {
                Ok(t) => (now - t.with_timezone(&Local)).num_seconds() >= every,
                Err(_) => true,
            },
        };
        if !due {
            continue;
        }
        {
            let mut g = in_flight().lock().await;
            if !g.insert(id) {
                continue;
            }
        }
        let st = state.clone();
        tokio::spawn(async move {
            // 再套一层 task：run_once 内部 panic 时这里拿到的是 JoinError，
            // 下一行仍然会执行。否则 in_flight 会永久留着这个 id，
            // 这条链从此再也不跑，而且没有任何报错。
            let inner = {
                let st2 = st.clone();
                tokio::spawn(async move { crate::engine::chain::run_once(&st2, id).await })
            };
            match inner.await {
                Ok(Ok((run_id, msg))) => {
                    tracing::info!("chain {name}: {msg} (run {run_id:?})")
                }
                Ok(Err(e)) => tracing::warn!("chain {name} 失败: {e:#}"),
                Err(e) => tracing::error!("chain {name} 运行任务异常中止: {e}"),
            }
            in_flight().lock().await.remove(&id);
        });
    }
    Ok(())
}

/// 同组串行：返回 Some(原因) 表示这一次不该起跑。
async fn busy(state: &AppState, job_id: i64) -> anyhow::Result<Option<String>> {
    let own: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM run WHERE job_id = ? AND status IN ('RUNNING','PENDING','WAITING')",
    )
    .bind(job_id)
    .fetch_one(&state.db)
    .await?;
    if own > 0 {
        return Ok(Some("上一次还没跑完".to_string()));
    }
    let parent: Option<i64> = sqlx::query_scalar("SELECT parent_id FROM job WHERE id = ?")
        .bind(job_id)
        .fetch_optional(&state.db)
        .await?
        .flatten();
    let Some(p) = parent else { return Ok(None) };
    let n: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM run r JOIN job j ON j.id = r.job_id \
         WHERE j.parent_id = ? AND r.job_id <> ? AND r.status IN ('RUNNING','PENDING','WAITING')",
    )
    .bind(p)
    .bind(job_id)
    .fetch_one(&state.db)
    .await?;
    if n > 0 {
        return Ok(Some("同一总任务下的其它子任务正在跑".to_string()));
    }
    // 资源闸门（P1-07）：跨任务、跨进程都可能撞上同一个真实源/目标。
    // 与旧实现不同：keys_of / 租约查询出错时**向上返回 Err（fail-closed）**，
    // 不再 `if let Ok` 吞掉；调用方 start_job 会把它当 Queue 跳过本次。
    let keys = crate::engine::resource::keys_of(&state.db, job_id).await?;
    let now_ms = crate::engine::lease::now_ms();
    for k in &keys {
        if let Some((who, since)) = state.gate.holder(k) {
            return Ok(Some(format!(
                "{} 正被 run #{who}（{} 起）占用",
                crate::engine::resource::describe(std::slice::from_ref(k)),
                since.format("%H:%M:%S")
            )));
        }
        if let Some(h) = crate::engine::lease::active_holder(&state.db, k, now_ms).await? {
            return Ok(Some(format!(
                "{} 正被 run #{}（实例 {}）租约占用",
                crate::engine::resource::describe(std::slice::from_ref(k)),
                h.run_id,
                h.owner
            )));
        }
    }
    Ok(None)
}

/// P1-02 cron 门禁判定（纯函数，便于单测）。返回 `(是否真正启用, 原因, 归一化模式)`。
///
/// - 只有控制面 `all` / `control` 可以拥有调度循环；`executor`/`dataapi`/`notify`/`modeling`
///   即使把 `DATA2X_ENABLE_CRON` 设成 `on` 也拒绝（并记录 disabled）。
/// - `DATA2X_ENABLE_CRON=off` 在任何角色都关闭；`auto`（默认）仅控制面启用。
/// - `spawn_scheduler=false`（由 bin 传入）优先级最高：即使 env=on 也不启动。
pub fn cron_decision(
    role: &str,
    spawn_scheduler: bool,
    requested: Option<&str>,
) -> (bool, String, String) {
    let role_norm = role.trim().to_ascii_lowercase();
    let role_ok = matches!(role_norm.as_str(), "all" | "control");
    let raw = requested.unwrap_or("auto").trim().to_ascii_lowercase();
    let mode = match raw.as_str() {
        "on" | "true" | "1" | "yes" => "on",
        "off" | "false" | "0" | "no" => "off",
        "auto" | "" => "auto",
        _ => "auto",
    };
    if !spawn_scheduler {
        return (
            false,
            format!("cron disabled：service={role_norm} 该角色/进程不承载调度器"),
            mode.to_string(),
        );
    }
    if !role_ok {
        return (
            false,
            format!("cron disabled：service={role_norm} 只有 all/control 可承载调度（请求模式 {mode}，已拒绝）"),
            mode.to_string(),
        );
    }
    if mode == "off" {
        return (
            false,
            format!("cron disabled：service={role_norm} 显式 DATA2X_ENABLE_CRON=off"),
            mode.to_string(),
        );
    }
    (
        true,
        format!("cron 启动：service={role_norm} mode={mode}（单例：仅控制面运行调度循环）"),
        mode.to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cron_only_runs_on_control_roles_and_respects_off() {
        assert!(cron_decision("all", true, None).0);
        assert!(cron_decision("control", true, Some("auto")).0);
        assert!(cron_decision("control", true, Some("on")).0);
        assert!(!cron_decision("control", true, Some("off")).0);
        assert!(!cron_decision("executor", true, Some("on")).0);
        assert!(!cron_decision("dataapi", true, None).0);
        assert!(!cron_decision("notify", true, Some("on")).0);
        assert!(!cron_decision("modeling", true, Some("on")).0);
        assert!(!cron_decision("control", false, Some("on")).0);
        assert!(!cron_decision("all", false, None).0);
        assert!(cron_decision(" All ", true, Some("")).0);
        assert!(!cron_decision("all", true, Some("off")).0);
        assert!(cron_decision("all", true, Some("bogus")).0);
        assert!(cron_decision("executor", true, Some("on"))
            .1
            .contains("cron disabled"));
        assert!(cron_decision("all", true, Some("auto"))
            .1
            .contains("cron 启动"));
    }

    #[test]
    fn sla_minutes_use_local_rfc3339() {
        let now = DateTime::parse_from_rfc3339("2026-12-05T03:00:00+08:00")
            .unwrap()
            .with_timezone(&Local);
        assert_eq!(minutes_since("2026-12-05T02:30:00+08:00", now), Some(30));
        // 时钟漂移导致的「未来」时间会算成负数，由调用方用 <= sla 挡掉
        assert_eq!(minutes_since("2026-12-05T03:10:00+08:00", now), Some(-10));
        // 脏数据只返回 None，不 panic
        assert_eq!(minutes_since("not-a-time", now), None);
    }
}
