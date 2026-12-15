//! SQLite 热备：`VACUUM INTO` 快照 + 完整性校验 + 轮转。
//!
//! 为什么不用文件拷贝：WAL 模式下只拷 `.db` 会拿到半截数据（最近的提交还在
//! `-wal` 里），`VACUUM INTO` 在同一个连接上把整库重写成一个新文件，天然一致，
//! 也不需要停服务。
//!
//! 设计取舍：
//! 1. 失败也写一行 `backup_log`：这张表是运维唯一能看到的「昨晚到底备没备」，
//!    只打 `tracing::warn!` 的话日志一轮转就查不到了，事故复盘时只能猜。
//! 2. 轮转只动 `trigger='auto'`：手动备份是管理员特意点的，被按天规则删掉属于
//!    「越权销账」；要删请走 `DELETE /api/system/backup/{name}`。
//! 3. 轮转先删日志行再删文件：反过来的话，文件删成功而删行失败，列表里会留下
//!    一条指向空气的记录（下载 404），比孤儿文件更难排查。
//! 4. 备份之间用进程内 Mutex 串行：两次 `VACUUM INTO` 并发会争同一个 SQLite
//!    读锁、还可能在同一秒撞文件名；备份是低频操作，串行没有成本。

use crate::state::AppState;
use chrono::{DateTime, Datelike, Local, SecondsFormat};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::Row;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

/// 自动备份时刻（本地时间，写死而不是做成 job）：备份是数据库自保行为，
/// 不该依赖用户在任务表里配一条 cron——那条被误删时没人会发现备份也没了。
const AUTO_AT: &str = "02:30";
/// 普通自动备份保留份数。
const KEEP_AUTO: usize = 14;
/// 月度备份保留份数。
const KEEP_MONTHLY: usize = 3;
/// 月度备份文件名标记；轮转按它把月度与普通分开计数。
const MONTHLY_MARK: &str = "-monthly";
/// 写进 `backup_log.integrity/message` 的单条文本上限，避免一条很长的
/// SQLite 报错把列撑爆、把列表接口拖慢。
const MAX_TEXT: usize = 240;

/// 上一次自动备份的「本地日期序数」（`NaiveDate::num_days_from_ce`）。
///
/// tick 每 15 秒一轮，02:30 这一分钟会进来 4 次。查库也能防重，但 Atomic
/// 比较比一次 SQL 便宜得多，而最常见的重复恰好就发生在同一分钟里。
/// 进程重启后它是 0，由 `backup_log` 的查询兜底。
static LAST_AUTO_DAY: AtomicI64 = AtomicI64::new(0);

/// 串行化备份（进程内）。用 tokio 的 Mutex 是因为要跨 `.await` 持有，
/// `std::sync::Mutex` 在这里会卡住执行器线程。
static BACKUP_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 数据目录：与 `boot::init` 完全一致的推导——`DATA2X_DB` 的父目录，
/// 没设就是 `<cwd>/data`。
///
/// 为什么复制一份而不是抽公共函数：本次改动被限定在 `backup.rs` / `system.rs`
/// 两个文件里，抽到 `boot.rs` 会越界。两处推导必须保持同源（备份、`.d2xkey`、
/// 日志都挂在这个目录下），改 `boot.rs` 时记得同步这里。
pub fn data_dir() -> PathBuf {
    let db_path = std::env::var("DATA2X_DB").unwrap_or_else(|_| {
        let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        base.join("data")
            .join("data2x.db")
            .to_string_lossy()
            .to_string()
    });
    Path::new(&db_path)
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// 备份文件名：`data2x-YYYYMMDD-HHMMSS.db`，月度备份再加 `-monthly` 后缀。
///
/// 纯函数（不读时钟）是为了能单测：文件名格式一旦漂移，轮转的月度分类和
/// 前端按名排序都会跟着错。
fn backup_name(now: DateTime<Local>, monthly: bool) -> String {
    let stamp = now.format("data2x-%Y%m%d-%H%M%S").to_string();
    if monthly {
        format!("{stamp}{MONTHLY_MARK}.db")
    } else {
        format!("{stamp}.db")
    }
}

/// 备份的密钥副本文件名：`xxx.db` → `xxx.key`（同名前缀）。
///
/// 暴露给 `api/system.rs` 的删除接口用：删 db 时把同名密钥一起删掉，
/// 否则目录里会留一堆已经没用的 `.key`，恢复时还容易被旧密钥误导。
pub(crate) fn key_name(db_name: &str) -> String {
    match db_name.strip_suffix(".db") {
        Some(stem) => format!("{stem}.key"),
        None => format!("{db_name}.key"),
    }
}

/// 生成目录内不冲突的文件名：同一秒内连点两次「立即备份」时，给后来者加
/// `-2`、`-3` 后缀。`VACUUM INTO` 的目标文件必须不存在，撞名会直接报错。
fn unique_name(dir: &Path, now: DateTime<Local>, monthly: bool) -> String {
    let base = backup_name(now, monthly);
    if !dir.join(&base).exists() {
        return base;
    }
    let stem = base.strip_suffix(".db").unwrap_or(&base);
    for seq in 2..1000 {
        let candidate = format!("{stem}-{seq}.db");
        if !dir.join(&candidate).exists() {
            return candidate;
        }
    }
    // 极端情况（同一秒 1000 次备份）放弃唯一化，让 VACUUM 报错而不是死循环。
    base
}

/// 轮转挑选：`files` 按「新 → 旧」排好（调用方用 id DESC 提供），
/// 普通备份留 `keep` 份、月度备份留 `monthly_keep` 份，其余返回应删除的文件名。
///
/// 两类分开计数，是一套很常见的「日备 + 月备」保留策略：日备保近期回滚，
/// 月备保长期审计。`u64` 是文件字节数，留给调用方打日志/统计，挑选本身只看顺序。
fn pick_evict(files: &[(String, u64)], keep: usize, monthly_keep: usize) -> Vec<String> {
    let mut normal = 0usize;
    let mut monthly = 0usize;
    let mut evict = Vec::new();
    for (name, _bytes) in files {
        if name.contains(MONTHLY_MARK) {
            monthly += 1;
            if monthly > monthly_keep {
                evict.push(name.clone());
            }
        } else {
            normal += 1;
            if normal > keep {
                evict.push(name.clone());
            }
        }
    }
    evict
}

/// 把 `PRAGMA integrity_check` 的输出归一成 `ok` / `fail:<首行>`。
///
/// 正常库返回单行 `ok`；损坏时返回多行（首行是错误摘要）。只认「全部行都是 ok」
/// 为成功，避免把 `ok\nok` 这类异常输出误判成健康。
fn integrity_verdict(raw: &str) -> String {
    let lines: Vec<&str> = raw
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return "fail:integrity_check 无输出".to_string();
    }
    if lines.iter().all(|line| line.eq_ignore_ascii_case("ok")) {
        return "ok".to_string();
    }
    format!("fail:{}", clip(lines[0], MAX_TEXT))
}

/// 截断文本（按字符而不是字节，中文报错不会被切成乱码）。
fn clip(text: &str, max: usize) -> String {
    let mut out: String = text.chars().take(max).collect();
    if text.chars().count() > max {
        out.push('…');
    }
    out
}

/// 每日 02:30 自动备份（内部判断时间，重复调用无副作用）。
pub async fn tick(state: &AppState) -> anyhow::Result<()> {
    let now = Local::now();
    if now.format("%H:%M").to_string() != AUTO_AT {
        return Ok(());
    }
    let day = i64::from(now.date_naive().num_days_from_ce());
    if LAST_AUTO_DAY.load(Ordering::Relaxed) == day {
        return Ok(());
    }
    // 跨重启防重：进程在 02:30 中间重启的话，内存标记是 0，只能靠库里的记录。
    let today = format!("{}%", now.format("%Y-%m-%d"));
    let done: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM backup_log WHERE trigger='auto' AND at LIKE ?")
            .bind(&today)
            .fetch_one(&state.db)
            .await?;
    // 先查库再占位：同一分钟内后续的 tick 靠这里/内存标记二选一挡掉。
    if done > 0 {
        return Ok(());
    }

    match run_once(state, "auto").await {
        Ok(value) => {
            // 只有真跑完一轮才盖章：万一连一条记录都没写成（例如建目录就失败），
            // 02:30 这一分钟里后面还有 3 次 tick 可以重试，不至于丢掉一整天的备份。
            LAST_AUTO_DAY.store(day, Ordering::Relaxed);
            let integrity = value
                .get("integrity")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let file = value
                .get("file")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if integrity == "ok" {
                tracing::info!("自动备份完成：{file}");
            } else {
                tracing::warn!("自动备份已生成 {file}，但完整性校验未通过：{integrity}");
            }
        }
        // run_once 失败时已经往 backup_log 写了一行失败记录，这里只留日志线索。
        Err(e) => tracing::warn!("自动备份失败（backup_log 已记失败原因）：{e:#}"),
    }
    Ok(())
}

/// 立即备份一次，返回记录（供 API 与手动触发）。
///
/// 返回体固定为 `{"file","bytes","integrity","trigger"}`：`integrity` 为
/// `fail:...` 时仍然是 `Ok`——备份文件已经产出了，调用方要看的是校验结论，
/// 而不是一个 500；真正的 IO/数据库错误才走 `Err`。
pub async fn run_once(state: &AppState, trigger: &str) -> anyhow::Result<serde_json::Value> {
    // 串行：tick 与管理员点「立即备份」可能同时进来。
    let _guard = BACKUP_LOCK.lock().await;

    let now = Local::now();
    let at = now.to_rfc3339_opts(SecondsFormat::Secs, false);
    // 只有自动备份在每月 1 号打月度标记；手动备份由人决定去留，不参与月度轮转。
    let monthly = trigger == "auto" && now.day() == 1;
    let dir = data_dir().join("backups");
    let name = unique_name(&dir, now, monthly);

    match write_snapshot(state, &dir, &name).await {
        Ok((bytes, integrity, message)) => {
            // 先落库再轮转：轮转按 id 倒序挑最旧的，新行必须在候选里。
            insert_log(state, &at, &name, bytes, &integrity, trigger, &message).await?;
            // 轮转失败不该把「备份成功」变成 500——文件是好的，只是清理没做干净。
            rotate(state, &dir).await;
            Ok(serde_json::json!({
                "file": name,
                "bytes": bytes,
                "integrity": integrity,
                "trigger": trigger,
            }))
        }
        Err(e) => {
            let detail = format!("{e:#}");
            // 失败也留痕；这一步再失败就真的没地方记了，只能放弃。
            let _ = insert_log(
                state,
                &at,
                &name,
                0,
                &format!("fail:{}", clip(&detail, MAX_TEXT)),
                trigger,
                &detail,
            )
            .await;
            Err(e)
        }
    }
}

/// 真正干活的一段：建目录 → `VACUUM INTO` → 取大小 → 拷密钥 → 完整性校验。
/// 返回 `(字节数, integrity 结论, message)`；`message` 收集所有「不致命但要人知道」
/// 的警告（缺密钥、校验失败），最后一起落进 `backup_log.message`。
async fn write_snapshot(
    state: &AppState,
    dir: &Path,
    name: &str,
) -> anyhow::Result<(u64, String, String)> {
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|e| anyhow::anyhow!("创建备份目录 {} 失败：{e}", dir.display()))?;

    let path = dir.join(name);
    // 必须用 VACUUM INTO：WAL 下直接拷 .db 会漏掉还没 checkpoint 的提交，
    // 拷出来的库可能缺最近几秒的数据、甚至页不一致。
    // 目标文件必须不存在（SQLite 的硬性要求），`unique_name` 已经保证。
    sqlx::query("VACUUM INTO ?")
        .bind(path.to_string_lossy().to_string())
        .execute(&state.db)
        .await
        .map_err(|e| anyhow::anyhow!("VACUUM INTO {} 失败：{e}", path.display()))?;

    let bytes = tokio::fs::metadata(&path)
        .await
        .map_err(|e| anyhow::anyhow!("读取备份文件 {} 失败：{e}", path.display()))?
        .len();

    let mut warnings: Vec<String> = Vec::new();
    // 密钥丢了，备份里的连接密码就永远解不开（见 crypto.rs），所以和 db 一起拷。
    let key_src = data_dir().join(".d2xkey");
    let key_dst = dir.join(key_name(name));
    match tokio::fs::copy(&key_src, &key_dst).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            warnings.push(format!(
                "未找到 {}，本次备份不含密钥；用它恢复后连接密码需要重填",
                key_src.display()
            ));
            tracing::warn!("备份 {name} 未找到密钥文件 {}", key_src.display());
        }
        Err(e) => {
            warnings.push(format!("拷贝密钥失败：{e}；用它恢复后连接密码需要重填"));
            tracing::warn!("备份 {name} 拷贝密钥失败：{e}");
        }
    }

    let integrity = verify_integrity(&path).await;
    if integrity != "ok" {
        warnings.push(format!("完整性校验未通过：{integrity}"));
    }
    Ok((bytes, integrity, warnings.join("；")))
}

/// 用独立连接打开备份文件跑 `PRAGMA integrity_check`。
///
/// `create_if_missing(false)` 是硬要求：文件不存在时必须报错，而不是悄悄建个
/// 空库、然后 `integrity_check` 返回 ok——那会把「根本没备份」伪装成「备份健康」。
async fn verify_integrity(path: &Path) -> String {
    let opts = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .read_only(true)
        .busy_timeout(Duration::from_secs(10));
    let pool = match SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(opts)
        .await
    {
        Ok(pool) => pool,
        Err(e) => return format!("fail:{}", clip(&format!("打开备份文件失败：{e}"), MAX_TEXT)),
    };
    let rows: Result<Vec<String>, sqlx::Error> = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_all(&pool)
        .await;
    // 先关连接再判定：Windows 上文件句柄没释放时，后续轮转/删除会失败。
    pool.close().await;
    match rows {
        Ok(items) => integrity_verdict(&items.join("\n")),
        Err(e) => format!(
            "fail:{}",
            clip(&format!("integrity_check 执行失败：{e}"), MAX_TEXT)
        ),
    }
}

/// 落一行备份记录。
///
/// 成功路径返回错误（写不进库 = 无法追溯，必须让调用方知道）；失败路径由
/// `run_once` 用 `let _ =` 兜住——那时已经没别的可做了。
#[allow(clippy::too_many_arguments)]
async fn insert_log(
    state: &AppState,
    at: &str,
    file: &str,
    bytes: u64,
    integrity: &str,
    trigger: &str,
    message: &str,
) -> anyhow::Result<()> {
    sqlx::query(
        "INSERT INTO backup_log (at, file, bytes, integrity, trigger, message) \
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(at)
    .bind(file)
    .bind(bytes as i64)
    .bind(integrity)
    .bind(trigger)
    .bind(message)
    .execute(&state.db)
    .await?;
    Ok(())
}

/// 轮转：非月度自动备份留 `KEEP_AUTO` 份、月度留 `KEEP_MONTHLY` 份。
/// 只处理 `trigger='auto'` 且 `file` 非空的记录；手动备份不参与。
///
/// 全程 best-effort：任何一步失败只 warn，不影响「本次备份成功」这个事实。
async fn rotate(state: &AppState, dir: &Path) {
    let rows = match sqlx::query(
        "SELECT file, bytes FROM backup_log \
         WHERE trigger='auto' AND file <> '' ORDER BY id DESC",
    )
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!("备份轮转跳过（查备份记录失败）：{e}");
            return;
        }
    };
    let files: Vec<(String, u64)> = rows
        .iter()
        .map(|row| {
            let bytes: i64 = row.get("bytes");
            (row.get::<String, _>("file"), bytes.max(0) as u64)
        })
        .collect();
    let evict = pick_evict(&files, KEEP_AUTO, KEEP_MONTHLY);
    if evict.is_empty() {
        return;
    }

    let mut deleted = 0usize;
    for name in &evict {
        // 先删日志行，再删文件。顺序反了的话，删文件成功而删行失败会留下幽灵记录。
        if let Err(e) = sqlx::query("DELETE FROM backup_log WHERE trigger='auto' AND file = ?")
            .bind(name)
            .execute(&state.db)
            .await
        {
            tracing::warn!("备份轮转：删除日志行 {name} 失败，保留对应文件：{e}");
            continue;
        }
        // 文件可能早被运维手工清掉了，不存在不算错误。
        remove_quiet(dir.join(name)).await;
        remove_quiet(dir.join(key_name(name))).await;
        deleted += 1;
    }
    if deleted > 0 {
        tracing::info!("备份轮转：清理了 {deleted} 份旧备份");
    }
}

/// 删文件；不存在视为成功（幂等清理）。
async fn remove_quiet(path: PathBuf) {
    match tokio::fs::remove_file(&path).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => tracing::warn!("备份轮转：删除 {} 失败：{e}", path.display()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    /// 测试用本地时间；中国时区没有夏令时，`single()` 不会歧义。
    fn at(y: i32, m: u32, d: u32, h: u32, min: u32, s: u32) -> DateTime<Local> {
        Local
            .with_ymd_and_hms(y, m, d, h, min, s)
            .single()
            .expect("测试用时间应是合法且无歧义的本地时间")
    }

    #[test]
    fn backup_name_format() {
        assert_eq!(
            backup_name(at(2026, 12, 5, 2, 30, 0), false),
            "data2x-20261205-023000.db"
        );
        assert_eq!(
            backup_name(at(2026, 1, 1, 0, 0, 9), true),
            "data2x-20260101-000009-monthly.db"
        );
        // 轮转靠这个标记分类，月度名必须能被识别出来
        assert!(backup_name(at(2026, 1, 1, 0, 0, 9), true).contains(MONTHLY_MARK));
        assert!(!backup_name(at(2026, 1, 1, 0, 0, 9), false).contains(MONTHLY_MARK));
        // 密钥副本与 db 同名前缀
        assert_eq!(
            key_name("data2x-20261205-023000.db"),
            "data2x-20261205-023000.key"
        );
    }

    #[test]
    fn rotation_keeps_newest_and_splits_monthly() {
        // 新 → 旧：16 份普通（12/16 到 12/01）+ 4 份月度（08/05 到 08/02）
        let mut files: Vec<(String, u64)> = Vec::new();
        for i in 0..16 {
            files.push((format!("data2x-202612{:02}-000000.db", 16 - i), 100));
        }
        for i in 0..4 {
            files.push((format!("data2x-202608{:02}-000000-monthly.db", 5 - i), 200));
        }
        let evict = pick_evict(&files, KEEP_AUTO, KEEP_MONTHLY);
        assert_eq!(evict.len(), 3);
        // 普通备份：留最近 14 份，最旧的两天被淘汰
        assert_eq!(evict[0], "data2x-20261202-000000.db");
        assert_eq!(evict[1], "data2x-20261201-000000.db");
        // 月度备份：留最近 3 份，最旧的一份被淘汰
        assert_eq!(evict[2], "data2x-20260802-000000-monthly.db");

        // 刚好到保留份数时一份都不删：14 份普通 + 3 份月度
        let mut exact: Vec<(String, u64)> = (0..KEEP_AUTO)
            .map(|i| (format!("data2x-202612{:02}-000000.db", 14 - i), 100))
            .collect();
        exact.extend(
            (0..KEEP_MONTHLY)
                .map(|i| (format!("data2x-202608{:02}-000000-monthly.db", 3 - i), 200)),
        );
        assert!(pick_evict(&exact, KEEP_AUTO, KEEP_MONTHLY).is_empty());
    }

    #[test]
    fn integrity_verdict_only_accepts_clean_ok() {
        assert_eq!(integrity_verdict("ok"), "ok");
        assert_eq!(integrity_verdict("  ok \n"), "ok");
        // 空输出不能算健康
        assert!(integrity_verdict("   ").starts_with("fail:"));
        // SQLite 损坏时的典型多行输出
        let broken = "*** in database main ***\nPage 3 is never used";
        assert_eq!(integrity_verdict(broken), "fail:*** in database main ***");
        // 超长报错按字符截断，不会把列撑爆
        let long = "x".repeat(MAX_TEXT + 50);
        let verdict = integrity_verdict(&long);
        assert!(verdict.starts_with("fail:"));
        assert_eq!(
            verdict.chars().count(),
            "fail:".chars().count() + MAX_TEXT + 1
        );
    }

    /// `VACUUM INTO ?` 的参数绑定是本次实现的命门：如果 sqlx 的 SQLite 驱动
    /// 不接受 VACUUM 带参数，生产上会在第一次备份就失败。顺带验证快照能通过
    /// `PRAGMA integrity_check`。
    ///
    /// 用 `std::env::temp_dir()` 与 spool 的测试保持一致；DSH 沙箱下要
    /// `TMP=data/_testtmp` 才跑得起来（见 docs/HANDOFF_2026-12-05.md）。
    #[tokio::test]
    async fn vacuum_into_bound_path_yields_healthy_snapshot() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root =
            std::env::temp_dir().join(format!("d2x-backup-test-{}-{nanos}", std::process::id()));
        tokio::fs::create_dir_all(&root)
            .await
            .expect("创建测试目录");

        let db = root.join("src.db");
        let pool = crate::db::open(db.to_string_lossy().as_ref())
            .await
            .expect("打开测试库");
        let target = root.join("snap.db");
        sqlx::query("VACUUM INTO ?")
            .bind(target.to_string_lossy().to_string())
            .execute(&pool)
            .await
            .expect("VACUUM INTO 必须接受绑定参数");
        assert!(target.exists(), "快照文件应已生成");
        assert_eq!(verify_integrity(&target).await, "ok");

        pool.close().await;
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 损坏/根本不是 SQLite 的文件必须判 `fail:`，不能因为「能打开连接」就放行。
    /// SQLite 是惰性打开：连接成功不代表文件是库，真正的错误要等第一条查询。
    #[tokio::test]
    async fn verify_integrity_flags_corrupt_file() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root =
            std::env::temp_dir().join(format!("d2x-backup-bad-{}-{nanos}", std::process::id()));
        tokio::fs::create_dir_all(&root)
            .await
            .expect("创建测试目录");
        // 不是 SQLite 魔数的垃圾文件
        let bad = root.join("garbage.db");
        tokio::fs::write(&bad, b"this is definitely not a sqlite database")
            .await
            .expect("写测试文件");
        let verdict = verify_integrity(&bad).await;
        assert!(verdict.starts_with("fail:"), "应判失败，实际：{verdict}");

        // 文件不存在同样不能判 ok（否则「没备份」会伪装成「备份健康」）
        let missing = root.join("missing.db");
        let verdict = verify_integrity(&missing).await;
        assert!(verdict.starts_with("fail:"), "应判失败，实际：{verdict}");

        let _ = std::fs::remove_dir_all(&root);
    }
}
