//! 轻量可观测：每分钟把关键指标采进 SQLite，前端直接画折线，不需要 Prometheus。
//!
//! 设计取舍见 `docs/PLAN_V081_LIGHT.md`：单实例、单二进制，采集 10 来个值，
//! 分钟级保留 7 天、小时级归档保留 180 天，体积约 350 KB/天。
//!
//! 为什么不用 Prometheus：单实例部署下，Prometheus + exporter + Grafana 的常驻内存
//! 和磁盘成本全是负的；而「过去 7 天每秒多少行、内存有没有爬坡」这种问题，一张分钟
//! 粒度的窄表就够回答，查询和现有看板同源（同一个 SQLite），零运维。
//!
//! 实现上还有两条约束，改代码前先看：
//! 1. `stat_sample` 没有唯一键（表结构由 `db.rs` 建好，本模块不允许改表），
//!    所以同一分钟的幂等不能靠 `INSERT OR REPLACE`，只能按 ts 先删后插。
//! 2. `tick` 由调度循环每 15 秒调一次，靠 [`LAST_TICK`] 节流到每分钟一次；
//!    任何一步失败都只 warn（与 scheduler 里 SLA / 备份的做法一致），
//!    可观测模块自身出问题绝不能连累调度。

use crate::state::AppState;
use sqlx::Row;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

/// 采集节流：上一次占用的「分钟槽」（unix 秒，60 对齐）。0 表示本进程还没采过。
static LAST_TICK: AtomicI64 = AtomicI64::new(0);

/// 上一次读到的 CPU 累计 tick（utime + stime）与对应时间。
///
/// 为什么用 `Mutex` 而不是两个原子变量：tick 数和时间必须成对更新，
/// 否则会读到「新的 tick 数 + 旧的时间」算出离谱的 CPU 百分比。
static CPU_LAST: Mutex<Option<(u64, i64)>> = Mutex::new(None);

/// 上次清理时间。清理是两条 DELETE，一天做一次足够。
static LAST_CLEAN: AtomicI64 = AtomicI64::new(0);

/// 采样间隔（秒）：每分钟一个点，和看板、告警窗口的粒度对齐。
const SAMPLE_MIN_SECS: i64 = 60;
/// 原始样本保留 7 天。7 天之后画折线看小时级归档就够了。
const KEEP_SAMPLE_SECS: i64 = 7 * 86_400;
/// 小时归档保留 180 天（180 × 24 × 12 行 ≈ 51,840 行，几 MB）。
const KEEP_HOUR_SECS: i64 = 180 * 86_400;
/// 清理间隔：一天一次。
const CLEAN_INTERVAL_SECS: i64 = 86_400;
/// `df` 的等待上限。挂死的 NFS 会让 df 卡几十秒，不能让它拖住调度线程。
const DF_TIMEOUT: Duration = Duration::from_secs(5);

/// 一条时间序列：`[(unix 秒, 值)]`。
type Series = Vec<(i64, f64)>;
/// 小时归档时按 `(指标名, 维度)` 分组的样本。
type GroupedSamples = HashMap<(String, String), Series>;

/// 调度循环每轮调用（内部按 60 秒节流）。
///
/// 一分钟只做一件事序：先采集写库，再做规则求值（读刚写进去的样本），
/// 然后归档上一个完整小时、最后按天清理。顺序不能反：规则求值要看到本轮样本。
pub async fn tick(state: &AppState) {
    let now = now_secs();
    let slot = now - now.rem_euclid(SAMPLE_MIN_SECS);
    let last = LAST_TICK.load(Ordering::Relaxed);
    // 同一分钟已经采过：调度 15 秒一轮，绝大多数调用在这里直接返回。
    if slot == last {
        return;
    }
    // 并发保护：万一将来从两个地方调 tick，也只允许一个线程占用这个分钟槽。
    if LAST_TICK
        .compare_exchange(last, slot, Ordering::Relaxed, Ordering::Relaxed)
        .is_err()
    {
        return;
    }

    if let Err(e) = sample(state, slot, now).await {
        tracing::warn!("指标采集失败: {e:#}");
    }
    if let Err(e) = eval_rules(state, now).await {
        tracing::warn!("指标告警规则求值失败: {e:#}");
    }
    if let Err(e) = rollup_hours(state, now).await {
        tracing::warn!("指标小时归档失败: {e:#}");
    }
    if let Err(e) = cleanup(state, now).await {
        tracing::warn!("指标清理失败: {e:#}");
    }
}

// ────────────────────────────── 采集 ──────────────────────────────

/// 采集一轮并写入 `stat_sample`。
async fn sample(state: &AppState, slot: i64, now: i64) -> anyhow::Result<()> {
    // 同一分钟重复调用时覆盖而不是叠加：表上没有唯一键，见文件头说明。
    let mut rows: Vec<(&'static str, String, f64)> = Vec::with_capacity(16);

    // 进程 / 主机指标：Linux 读 procfs，Windows 开发机上读不到就写 0。
    // 这里是「采集」，不是「服务可用性」：缺一个点比让 tick panic 好。
    rows.push(("proc.rss_mb", String::new(), read_rss_mb()));
    rows.push(("proc.cpu_pct", String::new(), read_cpu_pct(now)));
    rows.push(("host.load1", String::new(), read_load1()));
    rows.push(("host.mem_avail_mb", String::new(), read_mem_avail_mb()));
    rows.push((
        "host.disk_free_gb",
        String::new(),
        read_disk_free_gb(state).await,
    ));

    // 运行态：直接查库而不是读内存集合。内存里的 `running` 只是本进程视角，
    // 拆分部署（executor 独立进程）后控制面看到的数会偏小；`run` 表才是全局真相。
    let running: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM run WHERE status = 'RUNNING'")
        .fetch_one(&state.db)
        .await?;
    let queued: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM run WHERE status = 'PENDING'")
        .fetch_one(&state.db)
        .await?;
    rows.push(("run.running", String::new(), running as f64));
    rows.push(("run.queued", String::new(), queued as f64));

    // 最近 1 小时的吞吐与失败。`started_at` 是带时区的 RFC3339 本地时间，
    // `datetime()` 会先归一成 UTC 再和 now 比较，直接字符串比较会错。
    let rows_total: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(rt.rows_written), 0) FROM run_table rt \
         JOIN run r ON r.id = rt.run_id \
         WHERE datetime(r.started_at) >= datetime('now', '-1 hour')",
    )
    .fetch_one(&state.db)
    .await?;
    let fail_1h: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM run \
         WHERE status = 'FAILED' AND datetime(started_at) >= datetime('now', '-1 hour')",
    )
    .fetch_one(&state.db)
    .await?;
    rows.push(("sync.rows_total", String::new(), rows_total as f64));
    rows.push(("sync.fail_1h", String::new(), fail_1h as f64));

    // HANA 连接池空闲数：这是现成的进程内状态，顺手打点，排查「连接有没有复用」用。
    rows.push((
        "hana.pool_idle",
        String::new(),
        crate::meta::hana::idle_len() as f64,
    ));

    // `doris.be_mem_mb` / `doris.disk_used_pct` 本次不采：
    // SHOW BACKENDS 的列在不同 Doris 版本间不一致（内存列尤其不稳），
    // 而这两个指标是契约里的「可选」。与其写一个跨版本可能全 0/报错的探针，
    // 不如等真有明确 Doris 版本时再补；不影响 overview 的可用指标。

    write_samples(state, slot, &rows).await
}

/// 原子写入同一分钟的所有样本。
async fn write_samples(
    state: &AppState,
    slot: i64,
    rows: &[(&'static str, String, f64)],
) -> anyhow::Result<()> {
    let mut tx = state.db.begin().await?;
    // stat_sample 没有主键/唯一索引，OR REPLACE 不会触发冲突处理；
    // 先删掉这一分钟的旧行，重复调用才是幂等的。
    sqlx::query("DELETE FROM stat_sample WHERE ts = ?")
        .bind(slot)
        .execute(&mut *tx)
        .await?;
    for (name, label, value) in rows {
        sqlx::query("INSERT INTO stat_sample (ts, name, label, value) VALUES (?, ?, ?, ?)")
            .bind(slot)
            .bind(*name)
            .bind(label.as_str())
            .bind(*value)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// 读 `/proc/self/status` 的 VmRSS（kB → MB）。
///
/// 为什么用 status 而不是 statm：statm 给的是页数，还要知道 page size（虽然
/// 常见平台是 4 KiB，但没必要多一个隐含假设）；VmRSS 直接就是 kB。
fn read_rss_mb() -> f64 {
    let Ok(text) = std::fs::read_to_string("/proc/self/status") else {
        return 0.0;
    };
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let kb = rest
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<f64>().ok())
                .unwrap_or(0.0);
            return kb / 1024.0;
        }
    }
    0.0
}

/// 读 `/proc/self/stat` 的 utime + stime（单位：USER_HZ 的 tick）。
fn read_self_cpu_ticks() -> Option<(u64, u64)> {
    let text = std::fs::read_to_string("/proc/self/stat").ok()?;
    // comm 字段（第 2 列）本身可能带空格甚至右括号，所以从最后一个 ')' 之后切。
    let rest = text.rsplit_once(')')?.1;
    let fields: Vec<&str> = rest.split_whitespace().collect();
    // ')' 后面依次是 state（第 3 列）、ppid …；utime 是第 14 列 → 下标 11，
    // stime 是第 15 列 → 下标 12。
    let utime = fields.get(11)?.parse::<u64>().ok()?;
    let stime = fields.get(12)?.parse::<u64>().ok()?;
    Some((utime, stime))
}

/// 两次采样之间的进程 CPU 使用率（%，相对单核）。
///
/// USER_HZ 在 Linux 上恒为 100（x86/ARM 实际实现如此），所以
/// `百分比 = Δtick / USER_HZ / Δt × 100 = Δtick / Δt`。
/// 第一次调用没有基准，返回 0——刚启动的进程本来也还没有可比的区间。
fn read_cpu_pct(now: i64) -> f64 {
    let Some((utime, stime)) = read_self_cpu_ticks() else {
        return 0.0;
    };
    let ticks = utime.saturating_add(stime);
    let mut guard = CPU_LAST.lock().unwrap_or_else(|e| e.into_inner());
    let pct = match *guard {
        Some((prev, prev_ts)) if now > prev_ts => {
            let delta = ticks.saturating_sub(prev) as f64;
            let secs = (now - prev_ts) as f64;
            // 不封顶 100：这是「相对单核」的百分比，多线程满跑可以到 200/400，
            // 封顶会把「扩线程后 CPU 翻倍」这类信号抹平。下限只防时钟回拨。
            (delta / secs).max(0.0)
        }
        _ => 0.0,
    };
    *guard = Some((ticks, now));
    pct
}

/// `/proc/loadavg` 的第一项（1 分钟平均负载）。
fn read_load1() -> f64 {
    std::fs::read_to_string("/proc/loadavg")
        .ok()
        .and_then(|s| {
            s.split_whitespace()
                .next()
                .and_then(|v| v.parse::<f64>().ok())
        })
        .unwrap_or(0.0)
}

/// `/proc/meminfo` 的 MemAvailable（kB → MB）。
///
/// 用 MemAvailable 而不是 MemFree：MemFree 不含可回收的 page cache，
/// 在长期运行的主机上会低得吓人，不是「可用内存」。
fn read_mem_avail_mb() -> f64 {
    let Ok(text) = std::fs::read_to_string("/proc/meminfo") else {
        return 0.0;
    };
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("MemAvailable:") {
            let kb = rest
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<f64>().ok())
                .unwrap_or(0.0);
            return kb / 1024.0;
        }
    }
    0.0
}

/// 数据目录所在文件系统的可用空间（GB）。
///
/// 契约里允许「df 在 60 秒一次的成本可接受就用」。`df -Pk` 只做一次 statfs
/// 加读挂载表，通常几毫秒；真正的风险是网络盘挂死，所以套了 [`DF_TIMEOUT`]。
/// Windows 开发机没有 df，直接写 0（不 panic）。
async fn read_disk_free_gb(state: &AppState) -> f64 {
    if !cfg!(unix) {
        return 0.0;
    }
    let dir = state.cfg.work_dir.trim();
    let dir = if dir.is_empty() { "." } else { dir };
    let fut = tokio::process::Command::new("df")
        .arg("-Pk")
        .arg(dir)
        .output();
    let out = match tokio::time::timeout(DF_TIMEOUT, fut).await {
        Ok(Ok(o)) if o.status.success() => o,
        Ok(Ok(o)) => {
            tracing::debug!("df 返回非零状态：{}", o.status.code().unwrap_or(-1));
            return 0.0;
        }
        Ok(Err(e)) => {
            tracing::debug!("df 执行失败：{e}");
            return 0.0;
        }
        Err(_) => {
            tracing::warn!(
                "df 超过 {} 秒未返回，磁盘指标本轮写 0",
                DF_TIMEOUT.as_secs()
            );
            return 0.0;
        }
    };
    let text = String::from_utf8_lossy(&out.stdout);
    // -P 是 POSIX 输出：第二行开始是数据行，第 4 列是 Available（kB）。
    // Filesystem 1024-blocks Used Available Capacity Mounted-on
    let line = text.lines().nth(1).unwrap_or_default();
    let kb = line
        .split_whitespace()
        .nth(3)
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(0.0);
    kb / 1024.0 / 1024.0
}

// ────────────────────────────── 小时归档 + 清理 ──────────────────────────────

/// 把已经走完的小时聚合进 `stat_hour`。
///
/// 用「`stat_hour` 里最大的 ts」当进度游标而不是进程内变量：重启后不会重复归档
/// 也不会漏；首次启动时最多补 48 小时（更老的原始样本在 7 天内，没必要一次全扫）。
async fn rollup_hours(state: &AppState, now: i64) -> anyhow::Result<()> {
    // 上一个完整小时的起点；「当前小时」还没走完，不能归档。
    let prev_hour = now / 3600 * 3600 - 3600;
    if prev_hour <= 0 {
        return Ok(());
    }
    let last_done: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(ts), 0) FROM stat_hour")
        .fetch_one(&state.db)
        .await?;
    let hours: Vec<i64> = sqlx::query_scalar(
        "SELECT DISTINCT (ts / 3600) * 3600 FROM stat_sample \
         WHERE (ts / 3600) * 3600 > ? AND (ts / 3600) * 3600 <= ? \
         ORDER BY 1 LIMIT 48",
    )
    .bind(last_done)
    .bind(prev_hour)
    .fetch_all(&state.db)
    .await?;

    for hour in hours {
        let rows = sqlx::query(
            "SELECT ts, name, label, value FROM stat_sample WHERE ts >= ? AND ts < ? ORDER BY ts",
        )
        .bind(hour)
        .bind(hour + 3600)
        .fetch_all(&state.db)
        .await?;
        let mut groups: GroupedSamples = HashMap::new();
        for r in &rows {
            let ts: i64 = r.get("ts");
            let name: String = r.get("name");
            let label: String = r.get("label");
            let value: f64 = r.get("value");
            groups.entry((name, label)).or_default().push((ts, value));
        }
        for ((name, label), series) in groups {
            let (avg, max, min) = rollup(&series);
            // stat_hour 有 (ts,name,label) 主键，这里可以放心 OR REPLACE：
            // 同一小时重复归档（比如进程重启后重跑）结果是幂等的。
            sqlx::query(
                "INSERT OR REPLACE INTO stat_hour (ts, name, label, avg, max, min, n) \
                 VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(hour)
            .bind(&name)
            .bind(&label)
            .bind(avg)
            .bind(max)
            .bind(min)
            .bind(series.len() as i64)
            .execute(&state.db)
            .await?;
        }
    }
    Ok(())
}

/// 一组样本的 `(均值, 最大值, 最小值)`；空窗口返回全 0。
///
/// 抽成纯函数是为了单测：归档的正确性不应该依赖真实时钟或数据库。
fn rollup(samples: &[(i64, f64)]) -> (f64, f64, f64) {
    if samples.is_empty() {
        return (0.0, 0.0, 0.0);
    }
    let mut sum = 0.0;
    let mut max = f64::MIN;
    let mut min = f64::MAX;
    for (_, v) in samples {
        sum += *v;
        if *v > max {
            max = *v;
        }
        if *v < min {
            min = *v;
        }
    }
    (sum / samples.len() as f64, max, min)
}

/// 按保留期清理原始样本与小时归档。
async fn cleanup(state: &AppState, now: i64) -> anyhow::Result<()> {
    let last = LAST_CLEAN.load(Ordering::Relaxed);
    if last != 0 && now - last < CLEAN_INTERVAL_SECS {
        return Ok(());
    }
    LAST_CLEAN.store(now, Ordering::Relaxed);
    let samples = sqlx::query("DELETE FROM stat_sample WHERE ts < ?")
        .bind(now - KEEP_SAMPLE_SECS)
        .execute(&state.db)
        .await?;
    let hours = sqlx::query("DELETE FROM stat_hour WHERE ts < ?")
        .bind(now - KEEP_HOUR_SECS)
        .execute(&state.db)
        .await?;
    if samples.rows_affected() > 0 || hours.rows_affected() > 0 {
        tracing::info!(
            "指标清理：分钟级删 {} 行、小时级删 {} 行",
            samples.rows_affected(),
            hours.rows_affected()
        );
    }
    Ok(())
}

// ────────────────────────────── 阈值告警 ──────────────────────────────

/// 一条已启用的告警规则（只取求值需要的列）。
struct Rule {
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
    last_fired: i64,
}

/// 读启用的规则、求值、满足就发通知。
///
/// 规则求值放在每分钟的采集之后，看到的就是刚写入的样本；`for_secs` 窗口由
/// SQL 截断，纯判定交给 [`should_fire`]（可单测）。
async fn eval_rules(state: &AppState, now: i64) -> anyhow::Result<()> {
    let rows = sqlx::query(
        "SELECT id, name, metric, label, op, threshold, for_secs, cooldown, channels, \
         message, last_fired FROM stat_rule WHERE enabled = 1",
    )
    .fetch_all(&state.db)
    .await?;

    for r in &rows {
        let rule = Rule {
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
            last_fired: r.get("last_fired"),
        };
        let since = now - rule.for_secs.max(1);
        // label 为空 = 匹配该指标的所有维度（比如所有表的写入行数）。
        let sql = if rule.label.trim().is_empty() {
            "SELECT ts, CAST(value AS REAL) AS value FROM stat_sample \
             WHERE name = ? AND ts >= ? ORDER BY ts"
        } else {
            "SELECT ts, CAST(value AS REAL) AS value FROM stat_sample \
             WHERE name = ? AND ts >= ? AND label = ? ORDER BY ts"
        };
        let mut q = sqlx::query(sql).bind(&rule.metric).bind(since);
        if !rule.label.trim().is_empty() {
            q = q.bind(&rule.label);
        }
        let raw = q.fetch_all(&state.db).await?;
        let samples: Series = raw
            .iter()
            .map(|r| (r.get::<i64, _>("ts"), r.get::<f64, _>("value")))
            .collect();
        if !should_fire(&rule, &samples, now) {
            continue;
        }

        let last_value = samples.last().map(|(_, v)| *v).unwrap_or(0.0);
        let (title, body) = alert_text(&rule, last_value);
        // 先更新 last_fired 再发：发一条告警可能因为多个渠道耗时超过一分钟，
        // 先占住冷却窗口才不会在发送期间被下一轮重复触发。
        // 发送失败也算「已经尝试过」，否则每个 tick 都会重试、把日志刷爆。
        if let Err(e) = sqlx::query("UPDATE stat_rule SET last_fired = ? WHERE id = ?")
            .bind(now)
            .bind(rule.id)
            .execute(&state.db)
            .await
        {
            tracing::warn!("更新规则 {} 的 last_fired 失败：{e:#}", rule.name);
            continue;
        }
        let sent = send_rule_alert(state, &rule, &title, &body).await;
        if sent == 0 {
            tracing::warn!("指标规则「{}」触发，但没有发送成功的通知渠道", rule.name);
        } else {
            tracing::warn!(
                "指标规则「{}」触发：{} {}（当前值 {:.2}），已发送到 {sent} 个渠道",
                rule.name,
                rule.metric,
                rule.op,
                last_value
            );
        }
    }
    Ok(())
}

/// 纯判定：窗口内样本**全部**满足阈值，且距上次触发超过冷却时间。
///
/// - `for_secs` 窗口外的旧样本忽略：它们不代表「持续」；
/// - 空窗口不触发：刚重启/刚建规则时不能凭 0 个样本报警；
/// - op 只认 gt/lt（入口已校验；这里再兜底成不触发，坏数据不产生误报）。
fn should_fire(rule: &Rule, samples: &[(i64, f64)], now: i64) -> bool {
    if rule.cooldown > 0 && now - rule.last_fired < rule.cooldown {
        return false;
    }
    let since = now - rule.for_secs.max(1);
    let mut n = 0usize;
    for (ts, value) in samples {
        if *ts < since {
            continue;
        }
        n += 1;
        let hit = match rule.op.as_str() {
            "gt" => *value > rule.threshold,
            "lt" => *value < rule.threshold,
            _ => false,
        };
        if !hit {
            return false;
        }
    }
    n > 0
}

/// 告警标题与正文。`message` 非空时支持几个简单占位符，避免每个规则手写一遍数值。
fn alert_text(rule: &Rule, last_value: f64) -> (String, String) {
    let title = format!("[Data2X] 指标告警：{}", rule.name);
    let body = if rule.message.trim().is_empty() {
        let label = if rule.label.trim().is_empty() {
            String::new()
        } else {
            format!("[{}] ", rule.label)
        };
        format!(
            "指标：{}{}\n条件：{} {}\n持续：{} 秒\n当前值：{:.2}",
            rule.metric, label, rule.op, rule.threshold, rule.for_secs, last_value
        )
    } else {
        rule.message
            .replace("{metric}", &rule.metric)
            .replace("{label}", &rule.label)
            .replace("{op}", &rule.op)
            .replace("{threshold}", &format!("{}", rule.threshold))
            .replace("{value}", &format!("{last_value:.2}"))
            .replace("{name}", &rule.name)
    };
    (title, body)
}

/// 按规则配置的渠道发送，返回发送成功的渠道数。
///
/// `channels` 为空 = 用默认（所有启用中的渠道）；非空 = 只发逗号分隔的渠道 id，
/// 且只发仍启用的（规则里配了但人已经把渠道停用，说明不想再收到）。
/// 每发一次写一行 `notify_log`，事件名用 `stat`，和现有 `run` / `change` / `test` 并列。
async fn send_rule_alert(state: &AppState, rule: &Rule, title: &str, body: &str) -> usize {
    let ids: Vec<i64> = rule
        .channels
        .split(',')
        .filter_map(|s| s.trim().parse::<i64>().ok())
        .collect();
    let mut rows: Vec<sqlx::sqlite::SqliteRow> = Vec::new();
    if ids.is_empty() {
        match sqlx::query("SELECT * FROM notify_channel WHERE enabled = 1 ORDER BY id")
            .fetch_all(&state.db)
            .await
        {
            Ok(v) => rows = v,
            Err(e) => {
                tracing::warn!("读取通知渠道失败：{e:#}");
                return 0;
            }
        }
    } else {
        for id in ids {
            match sqlx::query("SELECT * FROM notify_channel WHERE id = ? AND enabled = 1")
                .bind(id)
                .fetch_optional(&state.db)
                .await
            {
                Ok(Some(r)) => rows.push(r),
                Ok(None) => {
                    tracing::warn!("指标规则「{}」指定的渠道 {id} 不存在或已停用", rule.name)
                }
                Err(e) => tracing::warn!("读取通知渠道 {id} 失败：{e:#}"),
            }
        }
    }

    let mut sent = 0usize;
    for r in &rows {
        let name: String = r.get("name");
        let kind: String = r.get("kind");
        let webhook: String = r.get("webhook");
        let stored: String = r.get("secret");
        // secret 和 notify.rs 里的 load_row 一样是加密存的，发送前解密；
        // 不要直接 bind 密文，否则渠道那边只会返回 400。
        let secret = if stored.is_empty() {
            String::new()
        } else {
            crate::crypto::decrypt(&stored)
        };
        let appid: String = r.get("appid");
        let agent: String = r.get("agent");
        let mention: String = r.get("mention");
        let template: String = r.get("template");
        let openid: String = r.get("openid");

        let res = crate::notify::send_one(crate::notify::Payload {
            kind: &kind,
            webhook: &webhook,
            secret: &secret,
            appid: &appid,
            agent: &agent,
            mention: &mention,
            template: &template,
            openid: &openid,
            title,
            body,
        })
        .await;
        let (ok, status, ms, response) = match res {
            Ok(x) => (x.ok, x.status, x.ms, x.response),
            Err(e) => (false, 0, 0, format!("{e:?}")),
        };
        let body_tail: String = response.chars().take(600).collect();
        if let Err(e) = sqlx::query(
            "INSERT INTO notify_log (at, channel, event, run_id, ok, status, ms, body) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(crate::db::now())
        .bind(&name)
        .bind("stat")
        .bind(0i64)
        .bind(ok as i64)
        .bind(status)
        .bind(ms)
        .bind(&body_tail)
        .execute(&state.db)
        .await
        {
            tracing::warn!("写 notify_log 失败：{e:#}");
        }
        if ok {
            sent += 1;
        } else {
            tracing::warn!("指标告警发送失败：渠道 {name} / {response}");
        }
    }
    sent
}

// ────────────────────────────── Prometheus 导出 ──────────────────────────────

/// Prometheus 文本格式导出（`GET /metrics`）。
///
/// 数据取 `stat_sample` 最近 1 分钟；因为采集对齐到分钟，实际查询放宽到 2 分钟，
/// 保证「刚过分钟边界」时也至少有一个点。同一 `(name,label)` 取最新值。
pub async fn prometheus(state: &AppState) -> String {
    let cutoff = now_secs() - 120;
    let rows = match sqlx::query(
        "SELECT name, label, CAST(value AS REAL) AS value FROM stat_sample \
         WHERE ts >= ? ORDER BY ts, name, label",
    )
    .bind(cutoff)
    .fetch_all(&state.db)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!("Prometheus 指标读取失败：{e:#}");
            return "# DATA2X 指标暂不可用\n".to_string();
        }
    };

    let mut latest: BTreeMap<(String, String), f64> = BTreeMap::new();
    for r in &rows {
        let name: String = r.get("name");
        let label: String = r.get("label");
        let value: f64 = r.get("value");
        // NaN/Inf 不是合法 Prometheus 值，读到时跳过而不是输出坏样本。
        if value.is_finite() {
            latest.insert((name, label), value);
        }
    }

    let mut out = String::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for ((name, label), value) in &latest {
        let metric = prometheus_name(name);
        // HELP/TYPE 每个指标只输出一次；同一指标多个 label 是后续的样本行。
        if seen.insert(metric.clone()) {
            out.push_str(&format!(
                "# HELP {metric} {}\n# TYPE {metric} {}\n",
                help_text(name),
                metric_type(name)
            ));
        }
        out.push_str(&prom_line(&metric, label, *value));
    }
    if out.is_empty() {
        out.push_str("# 还没有采样数据\n");
    }
    out
}

/// `proc.rss_mb` → `d2x_proc_rss_mb`：Prometheus 指标名只允许 `[a-zA-Z0-9_]`。
fn prometheus_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 4);
    out.push_str("d2x_");
    for c in name.chars() {
        if c.is_ascii_alphanumeric() || c == '_' {
            out.push(c);
        } else {
            out.push('_');
        }
    }
    out
}

/// 已知指标的 HELP 文案；未知指标给一句通用说明（Prometheus 不要求 HELP 有意义，
/// 但运维 `curl /metrics` 时能直接看懂）。
fn help_text(name: &str) -> &'static str {
    match name {
        "proc.rss_mb" => "进程常驻内存（MB）",
        "proc.cpu_pct" => "进程 CPU 使用率（%，相对单核）",
        "host.load1" => "主机 1 分钟平均负载",
        "host.mem_avail_mb" => "主机可用内存（MB）",
        "host.disk_free_gb" => "数据目录所在磁盘可用空间（GB）",
        "run.running" => "正在运行的同步任务数",
        "run.queued" => "排队中的同步任务数",
        "sync.rows_total" => "最近 1 小时写入行数",
        "sync.fail_1h" => "最近 1 小时失败的运行数",
        "hana.pool_idle" => "HANA 空闲连接池条数",
        _ => "DATA2X 采集指标",
    }
}

/// 累计量用 counter，其余用 gauge。目前唯一累计语义的是 `*.rows_total`。
fn metric_type(name: &str) -> &'static str {
    if name.ends_with("_total") {
        "counter"
    } else {
        "gauge"
    }
}

/// 一行样本：`metric{label="v"} value`（无维度时省略花括号）。
fn prom_line(metric: &str, label: &str, value: f64) -> String {
    let labels = prom_labels(label);
    if labels.is_empty() {
        format!("{metric} {value}\n")
    } else {
        format!("{metric}{{{labels}}} {value}\n")
    }
}

/// 把库里的 `label` 列渲染成 Prometheus 标签。
///
/// 约定 `key:value`（如 `table:BSEG`）→ `key="BSEG"`；key 不合法或没有冒号时
/// 退化成 `label="<原值>"`，保证信息不丢。
fn prom_labels(label: &str) -> String {
    let label = label.trim();
    if label.is_empty() {
        return String::new();
    }
    match label.split_once(':') {
        Some((key, value)) if is_label_key(key) => {
            format!("{key}=\"{}\"", escape_label_value(value))
        }
        _ => format!("label=\"{}\"", escape_label_value(label)),
    }
}

fn is_label_key(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Prometheus 标签值转义规则：反斜杠、双引号、换行必须转义，其余原样。
fn escape_label_value(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            _ => out.push(c),
        }
    }
    out
}

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(op: &str, threshold: f64, for_secs: i64, cooldown: i64, last_fired: i64) -> Rule {
        Rule {
            id: 1,
            name: "测试规则".to_string(),
            metric: "proc.rss_mb".to_string(),
            label: String::new(),
            op: op.to_string(),
            threshold,
            for_secs,
            cooldown,
            channels: String::new(),
            message: String::new(),
            last_fired,
        }
    }

    /// 阈值判定的三种关键场景：窗口内全部满足才触发、有一个不满足不触发、
    /// 冷却未到不触发。窗口外的旧样本不能干扰判定。
    #[test]
    fn rule_fires_only_when_window_all_match_and_cooled() {
        let now = 1_000_000;
        let r = rule("gt", 80.0, 300, 3600, 0);
        assert!(should_fire(
            &r,
            &[(now - 240, 81.0), (now - 120, 90.0), (now, 85.0)],
            now
        ));
        // 中间有一个点回落到 79 → 「没有持续满足」→ 不触发
        assert!(!should_fire(
            &r,
            &[(now - 240, 81.0), (now - 120, 79.0), (now, 85.0)],
            now
        ));
        // 窗口外（早于 now-for_secs）的坏点应被忽略
        assert!(should_fire(
            &r,
            &[(now - 600, 10.0), (now - 60, 81.0), (now, 90.0)],
            now
        ));
        // 冷却期内不重复告警
        let cooling = rule("gt", 80.0, 300, 3600, now - 60);
        assert!(!should_fire(
            &cooling,
            &[(now - 60, 90.0), (now, 91.0)],
            now
        ));
        // 冷却结束可以再触发
        let ready = rule("gt", 80.0, 300, 3600, now - 3600);
        assert!(should_fire(&ready, &[(now - 60, 90.0), (now, 91.0)], now));
        // lt 方向同理
        let lt = rule("lt", 10.0, 300, 0, 0);
        assert!(should_fire(&lt, &[(now - 60, 5.0), (now, 9.0)], now));
        assert!(!should_fire(&lt, &[(now - 60, 5.0), (now, 11.0)], now));
        // 空窗口（刚重启/刚建规则）不触发
        assert!(!should_fire(&rule("gt", 1.0, 60, 0, 0), &[], now));
    }

    /// 小时归档的纯聚合：avg / max / min，空输入全 0。
    #[test]
    fn rollup_returns_avg_max_min() {
        let (avg, max, min) = rollup(&[(1, 1.0), (2, 3.0), (3, 2.0)]);
        assert!((avg - 2.0).abs() < 1e-9);
        assert_eq!(max, 3.0);
        assert_eq!(min, 1.0);
        assert_eq!(rollup(&[]), (0.0, 0.0, 0.0));
    }

    /// Prometheus 文本的合法性：label 值里的引号/反斜杠必须转义，
    /// 指标名里的点要换成下划线，累计量标 counter。
    #[test]
    fn prometheus_escapes_label_values_and_renders_series() {
        assert_eq!(escape_label_value("a\"b\\c\nd"), "a\\\"b\\\\c\\nd");
        assert_eq!(
            prom_line("d2x_sync_rows_total", "table:BSEG", 21_943_430.0),
            "d2x_sync_rows_total{table=\"BSEG\"} 21943430\n"
        );
        assert_eq!(
            prom_line("d2x_proc_rss_mb", "", 143.2),
            "d2x_proc_rss_mb 143.2\n"
        );
        assert_eq!(
            prom_line("d2x_x", "label:B\"SEG\\X", 1.0),
            "d2x_x{label=\"B\\\"SEG\\\\X\"} 1\n"
        );
        // 指标名不允许点，必须替换
        assert_eq!(prometheus_name("sync.rows_total"), "d2x_sync_rows_total");
        assert_eq!(metric_type("sync.rows_total"), "counter");
        assert_eq!(metric_type("proc.rss_mb"), "gauge");
    }
}
