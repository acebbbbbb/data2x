//! SQLite 热备：`VACUUM INTO` 快照 + 恢复完整性校验 + 轮转 + 恢复演练。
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
//! 5. **P2-08：`integrity=ok` 不再只等于「SQLite 自己能打开」**。加密连接凭据
//!    依赖同目录的 `.d2xkey`，只带 db 的备份恢复后所有连接密码都解不开。因此
//!    一次备份现在同时给出：
//!    - `db_integrity`：`PRAGMA integrity_check` 的结论（数据库自身是否健康）；
//!    - `recovery_integrity`：DB + 密钥 + 加密凭据可解密 + 必要 dbt 配置 + 全部
//!      sha256 都对得上，才叫 `ok`；key 缺失/复制失败/解密失败都标 `fail:...`；
//!    - `integrity`（旧字段，兼容前端）：两者都 `ok` 才是 `ok`，否则取失败原因；
//!    - `ok` / `recoverable`：是否真正可用于恢复；为 false 时仍返回 200（备份
//!      文件已生成，调用方要看结论），只有 IO/DB 级失败才 5xx。
//!
//!    每个备份旁另写 `<stem>.manifest.json` + `<stem>.manifest.sha256`，列出
//!    db、密钥、dbt 配置（`profiles.yml`、`dbt_project.yml`）每个文件的字节数
//!    与 sha256；`verify_backup` 可完整重算校验并实际用备份内密钥解密库里的
//!    `enc:v1:` 凭据。
//!
//! ## 离线恢复步骤（无进程内依赖）
//!
//! 1. 停掉 data2x 服务（或确认没有进程占用 `data2x.db` 与 `.d2xkey`）；
//! 2. 校验：比对 `<stem>.manifest.sha256` 与 `sha256sum <stem>.manifest.json`，
//!    再按 manifest 的 `files[].sha256` 校验 `<stem>.db`、`<stem>.key`、
//!    `<stem>.dbt-profiles.yml`、`<stem>.dbt-dbt_project.yml`；
//! 3. 还原到数据目录：`<stem>.db` → `data/data2x.db`，`<stem>.key` →
//!    `data/.d2xkey`，`<stem>.dbt-profiles.yml` → `data/dbt/profiles.yml`，
//!    `<stem>.dbt-dbt_project.yml` → `data/dbt/dbt_project.yml`；
//! 4. 重启服务，确认登录与连接测试正常（连接密码应能被 `.d2xkey` 解密）。
//!
//! 演练不需要手工操作：`restore_drill(备份目录, 文件名, 空临时目录)` 会把上述
//! 文件还原到临时目录，重跑 DB 完整性校验并用**还原目录里的**密钥逐条解密
//! 还原库里的加密凭据，全部通过才 `ok=true`。单测入口：
//! `cargo test -p data2x-server engine::backup::tests::restore_drill -- --nocapture`
//! （测试临时目录用仓库 `data/_testtmp`，运行前设置 `TMP`/`TEMP`）。

use crate::state::AppState;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use chrono::{DateTime, Datelike, Local, SecondsFormat};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{Row, SqlitePool};
use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, ReadBuf};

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
/// `backup_log.message` 的上限（多条问题拼起来可能超过 MAX_TEXT）。
const MAX_MESSAGE: usize = 1200;
/// 备份清单格式版本。
pub const MANIFEST_VERSION: u32 = 1;
/// 加密凭据前缀，与 `crypto.rs` 保持一致（不能直接引用私有常量）。
const ENC_PREFIX: &str = "enc:v1:";
/// 备份随附的必要 dbt 配置（相对共享的 `paths::dbt_dir`）。
const DBT_CONFIG_SOURCES: [&str; 2] = ["profiles.yml", "dbt_project.yml"];

// ---- 下载限制（P2-09） ----

/// 单个备份下载的大小上限（字节）。默认 1 GiB。
pub const DOWNLOAD_MAX_BYTES_ENV: &str = "DATA2X_BACKUP_DOWNLOAD_MAX_BYTES";
/// 同时进行的备份下载数上限。默认 2。
pub const DOWNLOAD_CONCURRENCY_ENV: &str = "DATA2X_BACKUP_DOWNLOAD_CONCURRENCY";
/// 单次备份下载从开始流式发送到读完的总时限（秒）。默认 1800。
pub const DOWNLOAD_TIMEOUT_ENV: &str = "DATA2X_BACKUP_DOWNLOAD_TIMEOUT_SECS";
/// 默认 1 GiB（与旧注释宣称的上限一致，现在真正生效）。
pub const DEFAULT_DOWNLOAD_MAX_BYTES: u64 = 1024 * 1024 * 1024;
/// 默认允许 2 个并发下载（管理员 + 备份脚本同时拉取）。
pub const DEFAULT_DOWNLOAD_CONCURRENCY: usize = 2;
/// 默认单次下载总时限 30 分钟。
pub const DEFAULT_DOWNLOAD_TIMEOUT_SECS: u64 = 1800;
/// 流式传输的分块大小。
const STREAM_CHUNK_BYTES: usize = 64 * 1024;

/// 下载审计结果值（写进 `backup_download_audit.result`，也进结构化日志）。
pub(crate) const DL_OK: &str = "ok";
pub(crate) const DL_ABORTED: &str = "aborted";
pub(crate) const DL_TIMEOUT: &str = "timeout";
pub(crate) const DL_STREAM_FAILED: &str = "stream_failed";
pub(crate) const DL_REJECTED_BUSY: &str = "rejected_busy";
pub(crate) const DL_REJECTED_TOO_LARGE: &str = "rejected_too_large";
pub(crate) const DL_NOT_FOUND: &str = "not_found";
pub(crate) const DL_ERROR: &str = "error";
const DL_STARTED: &str = "started";

/// 上次自动备份的「本地日期序数」（`NaiveDate::num_days_from_ce`）。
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

fn stem_of(db_name: &str) -> &str {
    db_name.strip_suffix(".db").unwrap_or(db_name)
}

/// 备份的密钥副本文件名：`xxx.db` → `xxx.key`（同名前缀）。
pub(crate) fn key_name(db_name: &str) -> String {
    format!("{}.key", stem_of(db_name))
}

/// 备份清单：`xxx.db` → `xxx.manifest.json`。
pub(crate) fn manifest_name(db_name: &str) -> String {
    format!("{}.manifest.json", stem_of(db_name))
}

/// 备份清单的 sha256 摘要文件：`xxx.db` → `xxx.manifest.sha256`，内容为
/// `<hex>  <manifest 文件名>\n`（与 `sha256sum` 输出兼容，取首个空白前字段）。
pub(crate) fn manifest_sha_name(db_name: &str) -> String {
    format!("{}.manifest.sha256", stem_of(db_name))
}

/// dbt 配置副本：`<stem>.dbt-profiles.yml` / `<stem>.dbt-dbt_project.yml`。
fn dbt_backup_name(db_name: &str, source: &str) -> String {
    format!("{}.dbt-{}", stem_of(db_name), source)
}

/// 一个备份名对应的全部辅助文件（删除/轮转时一起清理）。
fn backup_aux_names(db_name: &str) -> Vec<String> {
    let mut names = vec![
        key_name(db_name),
        manifest_name(db_name),
        manifest_sha_name(db_name),
    ];
    for source in DBT_CONFIG_SOURCES {
        names.push(dbt_backup_name(db_name, source));
    }
    names
}

/// 删除一份备份及其密钥、manifest、dbt 配置副本；不存在的文件视为已清理。
/// 删除列表接口与轮转共用，避免新增辅助文件后漏删。
pub(crate) async fn remove_backup_files(dir: &Path, name: &str) {
    remove_quiet(dir.join(name)).await;
    for aux in backup_aux_names(name) {
        remove_quiet(dir.join(aux)).await;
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

fn now_text() -> String {
    Local::now().to_rfc3339_opts(SecondsFormat::Secs, false)
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn sha256_bytes(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

/// 流式计算文件 sha256 与字节数（不把大文件读进内存）。
async fn sha256_file(path: &Path) -> std::io::Result<(u64, String)> {
    let mut file = tokio::fs::File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((total, hex(&hasher.finalize())))
}

// ---- 下载限制 / 审计 / 流式读取（P2-09） ----

/// 下载限制配置；每次请求从环境变量读取，便于运维热调整与单测覆盖。
#[derive(Debug, Clone, Copy)]
pub(crate) struct DownloadLimits {
    pub(crate) max_bytes: u64,
    pub(crate) concurrency: usize,
    pub(crate) timeout: Duration,
}

impl DownloadLimits {
    pub(crate) fn from_env() -> Self {
        fn positive<T: std::str::FromStr + PartialOrd + From<u8>>(key: &str, default: T) -> T {
            std::env::var(key)
                .ok()
                .and_then(|raw| raw.trim().parse::<T>().ok())
                .filter(|v| *v > T::from(0))
                .unwrap_or(default)
        }
        let max_bytes = positive::<u64>(DOWNLOAD_MAX_BYTES_ENV, DEFAULT_DOWNLOAD_MAX_BYTES);
        let concurrency = positive::<usize>(DOWNLOAD_CONCURRENCY_ENV, DEFAULT_DOWNLOAD_CONCURRENCY);
        let secs = positive::<u64>(DOWNLOAD_TIMEOUT_ENV, DEFAULT_DOWNLOAD_TIMEOUT_SECS);
        Self {
            max_bytes,
            concurrency,
            timeout: Duration::from_secs(secs),
        }
    }
}

/// 当前正在进行的下载数（测试可断言归零）。
pub(crate) fn active_downloads() -> usize {
    ACTIVE_DOWNLOADS.load(Ordering::Acquire)
}

static ACTIVE_DOWNLOADS: AtomicUsize = AtomicUsize::new(0);

/// 下载并发闸门：原子计数 + RAII 令牌，令牌随响应体释放。
/// 用原子计数而不是固定容量 Semaphore，是因为上限每次请求从 env 读取。
#[derive(Debug)]
pub(crate) struct DownloadSlot;

impl Drop for DownloadSlot {
    fn drop(&mut self) {
        ACTIVE_DOWNLOADS.fetch_sub(1, Ordering::AcqRel);
    }
}

/// 尝试占用一个下载并发名额；达到上限返回 `None`（调用方回 429）。
pub(crate) fn try_acquire_download_slot(limit: usize) -> Option<DownloadSlot> {
    let limit = limit.max(1);
    loop {
        let current = ACTIVE_DOWNLOADS.load(Ordering::Acquire);
        if current >= limit {
            return None;
        }
        if ACTIVE_DOWNLOADS
            .compare_exchange_weak(current, current + 1, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            return Some(DownloadSlot);
        }
    }
}

const AUDIT_DDL: &str = "CREATE TABLE IF NOT EXISTS backup_download_audit ( \
    id INTEGER PRIMARY KEY AUTOINCREMENT, \
    at TEXT NOT NULL, \
    user TEXT NOT NULL, \
    file TEXT NOT NULL, \
    bytes INTEGER NOT NULL DEFAULT 0, \
    total_bytes INTEGER NOT NULL DEFAULT 0, \
    result TEXT NOT NULL, \
    finished_at TEXT, \
    note TEXT NOT NULL DEFAULT '' \
)";

async fn ensure_audit_table(db: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query(AUDIT_DDL).execute(db).await?;
    Ok(())
}

/// 写一条已完结的下载审计（被拒绝/404/出错等没有流式体的场景）。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn audit_record(
    db: &SqlitePool,
    user: &str,
    file: &str,
    bytes: u64,
    total_bytes: u64,
    result: &str,
    note: &str,
) {
    if let Err(e) = ensure_audit_table(db).await {
        tracing::warn!(user, file, result, error = %e, "备份下载审计表初始化失败");
        return;
    }
    let at = now_text();
    let res = sqlx::query(
        "INSERT INTO backup_download_audit (at, user, file, bytes, total_bytes, result, finished_at, note) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&at)
    .bind(user)
    .bind(file)
    .bind(bytes as i64)
    .bind(total_bytes as i64)
    .bind(result)
    .bind(&at)
    .bind(clip(note, MAX_MESSAGE))
    .execute(db)
    .await;
    if let Err(e) = res {
        tracing::warn!(user, file, result, error = %e, "写备份下载审计失败");
    }
    tracing::info!(user, file, bytes, total_bytes, result, "备份下载审计");
}

/// 下载开始时先落一行 `started`，拿到 row id；流式传输结束（含断开/超时）时
/// 由 `audit_finish` 补上实际字节数与最终结果。即使进程中途崩溃，也会留下
/// 一条 `started` 记录可查。
pub(crate) async fn audit_start(
    db: &SqlitePool,
    user: &str,
    file: &str,
    total_bytes: u64,
) -> Option<i64> {
    if let Err(e) = ensure_audit_table(db).await {
        tracing::warn!(user, file, error = %e, "备份下载审计表初始化失败");
        return None;
    }
    let at = now_text();
    match sqlx::query(
        "INSERT INTO backup_download_audit (at, user, file, bytes, total_bytes, result, finished_at, note) \
         VALUES (?, ?, ?, 0, ?, ?, NULL, '')",
    )
    .bind(&at)
    .bind(user)
    .bind(file)
    .bind(total_bytes as i64)
    .bind(DL_STARTED)
    .execute(db)
    .await
    {
        Ok(done) => {
            tracing::info!(user, file, total_bytes, "备份下载开始");
            Some(done.last_insert_rowid())
        }
        Err(e) => {
            tracing::warn!(user, file, error = %e, "写备份下载审计（开始）失败");
            None
        }
    }
}

/// 更新开始时写入的审计行；若当时没写成功（row_id=None），补插一条完整记录。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn audit_finish(
    db: &SqlitePool,
    row_id: Option<i64>,
    user: &str,
    file: &str,
    bytes: u64,
    total_bytes: u64,
    result: &str,
    note: &str,
) {
    let finished = now_text();
    let mut updated = false;
    if let Some(id) = row_id {
        match sqlx::query(
            "UPDATE backup_download_audit SET bytes = ?, total_bytes = ?, result = ?, finished_at = ?, note = ? WHERE id = ?",
        )
        .bind(bytes as i64)
        .bind(total_bytes as i64)
        .bind(result)
        .bind(&finished)
        .bind(clip(note, MAX_MESSAGE))
        .bind(id)
        .execute(db)
        .await
        {
            Ok(done) if done.rows_affected() > 0 => updated = true,
            Ok(_) => {}
            Err(e) => tracing::warn!(user, file, result, error = %e, "更新备份下载审计失败"),
        }
    }
    if !updated {
        audit_record(db, user, file, bytes, total_bytes, result, note).await;
    }
    tracing::info!(user, file, bytes, total_bytes, result, note, "备份下载结束");
}

/// 流式下载的审计令牌：随读取器一起进入响应体，读取结束/断开时由读取器收尾。
#[derive(Debug, Clone)]
pub(crate) struct DownloadAuditToken {
    pub(crate) db: SqlitePool,
    pub(crate) row_id: Option<i64>,
    pub(crate) user: String,
    pub(crate) file: String,
    pub(crate) total_bytes: u64,
}

/// 有超时与字节数上限保护的异步读取器：
/// - 从创建起计时，总时限到了返回 `TimedOut`；
/// - 最多读出 `expected_bytes`（metadata 大小）；文件在传输中变短则报
///   `UnexpectedEof` 并记 `stream_failed`，避免客户端把截断文件当完整备份；
/// - 持有一个下载并发令牌与审计令牌，读取完成/出错/响应体被丢弃时结束审计并
///   释放并发名额。文件只按 64KiB 分块读，不整文件进内存。
pub(crate) struct GuardedDownloadReader<R> {
    inner: R,
    sleep: Pin<Box<tokio::time::Sleep>>,
    scratch: Vec<u8>,
    expected_bytes: u64,
    bytes_read: u64,
    audit: Option<DownloadAuditToken>,
    slot: Option<DownloadSlot>,
    done: bool,
}

impl<R> GuardedDownloadReader<R> {
    fn finish(&mut self, result: &'static str, note: &'static str) {
        if self.done {
            return;
        }
        self.done = true;
        if let Some(audit) = self.audit.take() {
            let bytes = self.bytes_read;
            let total = audit.total_bytes;
            match tokio::runtime::Handle::try_current() {
                Ok(handle) => {
                    handle.spawn(async move {
                        audit_finish(
                            &audit.db,
                            audit.row_id,
                            &audit.user,
                            &audit.file,
                            bytes,
                            total,
                            result,
                            note,
                        )
                        .await;
                    });
                }
                Err(_) => {
                    tracing::warn!(user = %audit.user, file = %audit.file, bytes, result, note, "下载审计无法落库：无 tokio 运行时");
                }
            }
        }
    }
}

impl<R> GuardedDownloadReader<R> {
    fn new(
        inner: R,
        expected_bytes: u64,
        max_bytes: u64,
        timeout: Duration,
        audit: DownloadAuditToken,
        slot: DownloadSlot,
    ) -> Self {
        Self {
            inner,
            sleep: Box::pin(tokio::time::sleep(timeout)),
            scratch: vec![0u8; STREAM_CHUNK_BYTES],
            expected_bytes: expected_bytes.min(max_bytes),
            bytes_read: 0,
            audit: Some(audit),
            slot: Some(slot),
            done: false,
        }
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for GuardedDownloadReader<R> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        // 1) 总时限。超时后返回错误，由 hyper 中断响应（Content-Length 未读满，
        //    客户端会得到不完整响应而不是误以为下载成功）。
        if self.sleep.as_mut().poll(cx).is_ready() {
            self.finish(DL_TIMEOUT, "备份下载超时");
            return Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "备份下载超时",
            )));
        }
        // 2) 已经读满 metadata 声明的大小：直接 EOF（读到内容之后多出的字节不再发送）。
        if self.bytes_read >= self.expected_bytes {
            self.finish(DL_OK, "");
            return Poll::Ready(Ok(()));
        }
        let want = buf
            .remaining()
            .min((self.expected_bytes - self.bytes_read) as usize)
            .min(self.scratch.len());
        if want == 0 {
            return Poll::Ready(Ok(()));
        }
        // 先只借用 `inner` / `scratch` 两个字段完成一次读取，把结果拿到块外，
        // 这样块结束后才能再调用 `self.finish`（否则 `self` 被整体借走）。
        let (read_err, n) = {
            let this = self.as_mut().get_mut();
            let mut tmp = ReadBuf::new(&mut this.scratch[..want]);
            match Pin::new(&mut this.inner).poll_read(cx, &mut tmp) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(e)) => (Some(e), 0usize),
                Poll::Ready(Ok(())) => (None, tmp.filled().len()),
            }
        };
        if let Some(e) = read_err {
            self.finish(DL_STREAM_FAILED, "读取备份文件失败");
            return Poll::Ready(Err(e));
        }
        if n == 0 {
            if self.bytes_read < self.expected_bytes {
                // 文件在传输中被截断/改短：不能静默当成功。
                self.finish(DL_STREAM_FAILED, "备份文件在传输中变短");
                return Poll::Ready(Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "备份文件在传输中变短（可能被并发修改或截断）",
                )));
            }
            self.finish(DL_OK, "");
            return Poll::Ready(Ok(()));
        }
        buf.put_slice(&self.scratch[..n]);
        self.bytes_read += n as u64;
        if self.bytes_read >= self.expected_bytes {
            self.finish(DL_OK, "");
        }
        Poll::Ready(Ok(()))
    }
}

impl<R> Drop for GuardedDownloadReader<R> {
    fn drop(&mut self) {
        if !self.done {
            self.finish(DL_ABORTED, "客户端提前断开或响应体被丢弃");
        }
        // 先结束审计，再释放并发名额；slot 字段在 drop 后自动释放。
        self.slot.take();
    }
}

/// 把打开的文件包装成有超时/上限/审计保护的流式响应体。
pub(crate) fn download_body(
    file: tokio::fs::File,
    expected_bytes: u64,
    limits: DownloadLimits,
    audit: DownloadAuditToken,
    slot: DownloadSlot,
) -> axum::body::Body {
    let reader = GuardedDownloadReader::new(
        file,
        expected_bytes,
        limits.max_bytes,
        limits.timeout,
        audit,
        slot,
    );
    axum::body::Body::new(tower_http::services::fs::AsyncReadBody::with_capacity(
        reader,
        STREAM_CHUNK_BYTES,
    ))
}

// ---- 备份清单 / 校验 / 恢复演练 ----

/// 清单里的单个文件条目。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackupFile {
    /// `db` | `key` | `dbt_config`。
    pub role: String,
    /// 备份目录内的文件名。
    pub file: String,
    /// 来源：`.d2xkey` / `profiles.yml` / `dbt_project.yml`；db 无来源。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub bytes: u64,
    pub sha256: String,
}

/// 备份清单：记录 DB、密钥、dbt 配置的字节数与 sha256，以及生成时的完整性结论。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackupManifest {
    pub version: u32,
    pub backup: String,
    pub created_at: String,
    pub trigger: String,
    pub db_integrity: String,
    pub recovery_integrity: String,
    pub encrypted_credentials: usize,
    pub key_included: bool,
    pub dbt_config_included: bool,
    pub files: Vec<BackupFile>,
}

#[derive(Debug, Clone)]
pub(crate) enum ManifestRead {
    Valid {
        manifest: BackupManifest,
        manifest_sha256: String,
    },
    Missing,
    Invalid {
        verdict: String,
    },
}

fn is_plain_file_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains(':')
        && !name.contains('\0')
}

/// 读取并校验备份清单：sidecar 摘要必须与清单字节一致、JSON 可解析、备份名
/// 对得上、文件条目都是普通文件名、DB 文件存在且大小与清单一致。
/// 只做 stat，不重算大文件 hash（列表接口用它，保持轻量）；完整校验走
/// `verify_backup`。
pub(crate) async fn read_manifest_checked(dir: &Path, name: &str) -> ManifestRead {
    let manifest_file = manifest_name(name);
    let bytes = match tokio::fs::read(dir.join(&manifest_file)).await {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return ManifestRead::Missing,
        Err(_) => {
            return ManifestRead::Invalid {
                verdict: "fail:manifest_unreadable".to_string(),
            }
        }
    };
    let actual_sha = sha256_bytes(&bytes);
    let expected_sha = match tokio::fs::read_to_string(dir.join(manifest_sha_name(name))).await {
        Ok(raw) => raw
            .split_whitespace()
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return ManifestRead::Invalid {
                verdict: "fail:manifest_hash_missing".to_string(),
            }
        }
        Err(_) => {
            return ManifestRead::Invalid {
                verdict: "fail:manifest_hash_unreadable".to_string(),
            }
        }
    };
    if expected_sha != actual_sha {
        return ManifestRead::Invalid {
            verdict: "fail:manifest_hash_mismatch".to_string(),
        };
    }
    let manifest: BackupManifest = match serde_json::from_slice(&bytes) {
        Ok(m) => m,
        Err(_) => {
            return ManifestRead::Invalid {
                verdict: "fail:manifest_invalid".to_string(),
            }
        }
    };
    if manifest.version != MANIFEST_VERSION {
        return ManifestRead::Invalid {
            verdict: "fail:manifest_version_unsupported".to_string(),
        };
    }
    if manifest.backup != name {
        return ManifestRead::Invalid {
            verdict: "fail:manifest_backup_mismatch".to_string(),
        };
    }
    if manifest.files.is_empty() || manifest.files.iter().any(|f| !is_plain_file_name(&f.file)) {
        return ManifestRead::Invalid {
            verdict: "fail:manifest_invalid".to_string(),
        };
    }
    let Some(db_entry) = manifest
        .files
        .iter()
        .find(|f| f.role == "db" && f.file == name)
    else {
        return ManifestRead::Invalid {
            verdict: "fail:manifest_db_entry_missing".to_string(),
        };
    };
    match tokio::fs::metadata(dir.join(name)).await {
        Ok(meta) if meta.is_file() => {
            if meta.len() != db_entry.bytes {
                return ManifestRead::Invalid {
                    verdict: "fail:backup_size_mismatch".to_string(),
                };
            }
        }
        _ => {
            return ManifestRead::Invalid {
                verdict: "fail:backup_file_missing".to_string(),
            }
        }
    }
    ManifestRead::Valid {
        manifest,
        manifest_sha256: actual_sha,
    }
}

/// 单个文件在完整校验中的逐项结果。
#[derive(Debug, Clone, Serialize)]
pub struct FileCheck {
    pub role: String,
    pub file: String,
    pub source: Option<String>,
    pub expected_bytes: u64,
    pub actual_bytes: Option<u64>,
    pub sha256_expected: String,
    pub sha256_actual: Option<String>,
    pub ok: bool,
}

/// `verify_backup` 的完整校验报告。
#[derive(Debug, Clone, Serialize)]
pub struct VerifyReport {
    pub backup: String,
    pub ok: bool,
    /// `ok` 或 `fail:<原因>`（首个失败原因）。
    pub verdict: String,
    pub db_integrity: String,
    pub recovery_integrity: String,
    pub manifest_file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_sha256: Option<String>,
    pub key_included: bool,
    pub encrypted_credentials: usize,
    pub decrypted_credentials: usize,
    pub files: Vec<FileCheck>,
    pub problems: Vec<String>,
    /// 参与校验的清单原文（清单缺失/损坏时为 None），供列表接口透传给调用方。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest: Option<BackupManifest>,
}

impl VerifyReport {
    /// 旧字段 `integrity` 的口径（与写入时一致）：数据库自身失败时用
    /// `db_integrity` 的具体报错；否则 `ok` 或失败原因（`fail:...`）。
    pub fn effective_integrity(&self) -> String {
        if self.db_integrity != "ok" && self.db_integrity != "unknown" {
            self.db_integrity.clone()
        } else if self.ok {
            "ok".to_string()
        } else {
            self.verdict.clone()
        }
    }
}

/// `restore_drill` 中还原出的单个文件。
#[derive(Debug, Clone, Serialize)]
pub struct RestoredFile {
    pub role: String,
    pub source: Option<String>,
    /// 相对还原目录的路径：`data2x.db` / `.d2xkey` / `dbt/profiles.yml` ...
    pub path: String,
    pub bytes: u64,
    pub sha256: String,
    pub ok: bool,
}

/// 恢复演练结果：`ok=true` 表示还原出的 DB 通过 integrity_check，且用还原
/// 目录里的 `.d2xkey` 能把还原库中的全部加密凭据逐条解密。
#[derive(Debug, Clone, Serialize)]
pub struct RestoreDrillReport {
    pub ok: bool,
    pub verdict: String,
    pub backup: String,
    pub restore_dir: String,
    pub verify: VerifyReport,
    pub restored: Vec<RestoredFile>,
    pub restored_db_integrity: String,
    pub restored_encrypted_credentials: usize,
    pub restored_decrypted_credentials: usize,
    pub problems: Vec<String>,
}

fn verify_failure(backup: &str, verdict: &str, detail: &str) -> VerifyReport {
    VerifyReport {
        backup: backup.to_string(),
        ok: false,
        verdict: verdict.to_string(),
        db_integrity: "unknown".to_string(),
        recovery_integrity: verdict.to_string(),
        manifest_file: manifest_name(backup),
        manifest_sha256: None,
        key_included: false,
        encrypted_credentials: 0,
        decrypted_credentials: 0,
        files: Vec::new(),
        problems: vec![detail.to_string()],
        manifest: None,
    }
}

fn mark_fail(verdict: &mut Option<String>, problems: &mut Vec<String>, code: &str, detail: String) {
    problems.push(detail);
    if verdict.is_none() {
        *verdict = Some(format!("fail:{code}"));
    }
}

/// 用备份内密钥直接解密一条 `enc:v1:` 密文（不依赖进程全局 KEY）。
fn decrypt_with_key(key: &[u8], stored: &str) -> Result<String, String> {
    let rest = stored
        .strip_prefix(ENC_PREFIX)
        .ok_or_else(|| "不是 enc:v1: 密文".to_string())?;
    let buf = B64
        .decode(rest)
        .map_err(|e| format!("base64 解码失败：{e}"))?;
    if buf.len() < 12 + 16 {
        return Err("密文长度异常".to_string());
    }
    if key.len() != 32 {
        return Err("密钥长度不是 32 字节".to_string());
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("密钥非法：{e}"))?;
    let (nonce, ct) = buf.split_at(12);
    let pt = cipher
        .decrypt(Nonce::from_slice(nonce), ct)
        .map_err(|_| "AES-GCM 认证失败（密钥不匹配或密文损坏）".to_string())?;
    Ok(String::from_utf8_lossy(&pt).into_owned())
}

struct EncryptedScan {
    ciphertexts: Vec<String>,
}

/// 只读打开备份/还原后的 DB，扫描 `conn.password` 与 `conn.data_ro_password`
/// 中的 `enc:v1:` 密文。旧库没有 `data_ro_password` 列时回退到只扫 `password`。
async fn scan_encrypted_credentials(path: &Path) -> Result<EncryptedScan, String> {
    let pool = open_read_only(path).await?;
    let full = sqlx::query("SELECT password, data_ro_password FROM conn")
        .fetch_all(&pool)
        .await;
    let mut raw_values: Vec<String> = Vec::new();
    match full {
        Ok(rows) => {
            for row in &rows {
                if let Ok(Some(v)) = row.try_get::<Option<String>, _>("password") {
                    raw_values.push(v);
                }
                if let Ok(Some(v)) = row.try_get::<Option<String>, _>("data_ro_password") {
                    raw_values.push(v);
                }
            }
        }
        Err(e)
            if e.to_string()
                .to_ascii_lowercase()
                .contains("no such column") =>
        {
            let rows = sqlx::query("SELECT password FROM conn")
                .fetch_all(&pool)
                .await
                .map_err(|e2| format!("读取连接凭据失败：{e2}"))?;
            for row in &rows {
                if let Ok(Some(v)) = row.try_get::<Option<String>, _>("password") {
                    raw_values.push(v);
                }
            }
        }
        Err(e) => {
            pool.close().await;
            return Err(format!("读取连接凭据失败：{e}"));
        }
    }
    pool.close().await;
    let ciphertexts = raw_values
        .into_iter()
        .filter(|v| v.starts_with(ENC_PREFIX))
        .collect();
    Ok(EncryptedScan { ciphertexts })
}

/// 完整校验一个备份（不改动备份文件）：
/// 1. 清单 sidecar sha256；
/// 2. 清单列的每个文件（db/key/dbt 配置）重新流式算 sha256 与字节数；
/// 3. 备份 DB 重跑 `PRAGMA integrity_check`；
/// 4. 用备份里的 key 逐条解密备份 DB 中的 `enc:v1:` 凭据（证明 key 与 DB 配对）。
///
/// 任一环节失败 → `ok=false`、`verdict=fail:<首个原因>`、`problems` 列明细。
pub async fn verify_backup(dir: &Path, name: &str) -> VerifyReport {
    if !is_plain_file_name(name) {
        return verify_failure(name, "fail:invalid_name", "非法的备份文件名");
    }
    let (manifest, manifest_sha256) = match read_manifest_checked(dir, name).await {
        ManifestRead::Valid {
            manifest,
            manifest_sha256,
        } => (manifest, manifest_sha256),
        ManifestRead::Missing => {
            return verify_failure(
                name,
                "fail:manifest_missing",
                "缺少备份清单（manifest），无法校验完整性；旧版备份请重新备份",
            )
        }
        ManifestRead::Invalid { verdict } => {
            return verify_failure(name, &verdict, &format!("备份清单校验失败：{verdict}"))
        }
    };

    let mut problems: Vec<String> = Vec::new();
    let mut verdict: Option<String> = None;

    if manifest.db_integrity != "ok" {
        mark_fail(
            &mut verdict,
            &mut problems,
            "db_integrity",
            format!(
                "生成备份时数据库完整性校验未通过：{}",
                manifest.db_integrity
            ),
        );
    }
    if manifest.recovery_integrity != "ok" {
        problems.push(format!(
            "生成备份时恢复完整性已判定失败：{}",
            manifest.recovery_integrity
        ));
        if verdict.is_none() {
            verdict = Some(manifest.recovery_integrity.clone());
        }
    }

    let mut files_out: Vec<FileCheck> = Vec::with_capacity(manifest.files.len());
    let mut role_files: BTreeMap<String, String> = BTreeMap::new();
    for f in &manifest.files {
        role_files
            .entry(f.role.clone())
            .or_insert_with(|| f.file.clone());
        let path = dir.join(&f.file);
        let check = match sha256_file(&path).await {
            Ok((len, sha)) => {
                let ok = len == f.bytes && sha == f.sha256;
                if !ok {
                    if sha != f.sha256 {
                        mark_fail(
                            &mut verdict,
                            &mut problems,
                            "sha256_mismatch",
                            format!(
                                "文件 {} 的 sha256 不匹配（清单 {}，实际 {}）",
                                f.file, f.sha256, sha
                            ),
                        );
                    } else {
                        mark_fail(
                            &mut verdict,
                            &mut problems,
                            "size_mismatch",
                            format!(
                                "文件 {} 的大小不匹配（清单 {} 字节，实际 {} 字节）",
                                f.file, f.bytes, len
                            ),
                        );
                    }
                }
                FileCheck {
                    role: f.role.clone(),
                    file: f.file.clone(),
                    source: f.source.clone(),
                    expected_bytes: f.bytes,
                    actual_bytes: Some(len),
                    sha256_expected: f.sha256.clone(),
                    sha256_actual: Some(sha),
                    ok,
                }
            }
            Err(e) => {
                mark_fail(
                    &mut verdict,
                    &mut problems,
                    "file_missing",
                    format!("备份文件 {} 缺失或无法读取：{e}", f.file),
                );
                FileCheck {
                    role: f.role.clone(),
                    file: f.file.clone(),
                    source: f.source.clone(),
                    expected_bytes: f.bytes,
                    actual_bytes: None,
                    sha256_expected: f.sha256.clone(),
                    sha256_actual: None,
                    ok: false,
                }
            }
        };
        files_out.push(check);
    }

    let db_integrity = verify_integrity(&dir.join(name)).await;
    if db_integrity != "ok" {
        mark_fail(
            &mut verdict,
            &mut problems,
            "db_integrity",
            format!("数据库完整性校验未通过：{db_integrity}"),
        );
    }

    // 用备份侧 key 文件字节（不是进程全局 KEY）尝试解密。
    let key_raw: Option<Vec<u8>> = match role_files.get("key") {
        Some(key_file) if is_plain_file_name(key_file) => {
            tokio::fs::read(dir.join(key_file)).await.ok()
        }
        _ => None,
    };

    let (encrypted_actual, decrypted_credentials) = match scan_encrypted_credentials(
        &dir.join(name),
    )
    .await
    {
        Ok(scan) => {
            let encrypted = scan.ciphertexts.len();
            if encrypted != manifest.encrypted_credentials {
                mark_fail(
                    &mut verdict,
                    &mut problems,
                    "credential_count_mismatch",
                    format!(
                        "清单记录加密凭据 {} 个，实际扫描到 {} 个",
                        manifest.encrypted_credentials, encrypted
                    ),
                );
            }
            let decrypted = if encrypted == 0 {
                0
            } else {
                match key_raw.as_deref() {
                    Some(k) if k.len() == 32 => {
                        let mut count = 0usize;
                        let mut failure: Option<String> = None;
                        for ct in &scan.ciphertexts {
                            match decrypt_with_key(k, ct) {
                                Ok(_) => count += 1,
                                Err(e) => {
                                    failure = Some(e);
                                    break;
                                }
                            }
                        }
                        if let Some(e) = failure {
                            mark_fail(
                                &mut verdict,
                                &mut problems,
                                "credential_decrypt_failed",
                                format!("用备份密钥解密连接凭据失败：{e}"),
                            );
                        }
                        count
                    }
                    Some(k) => {
                        mark_fail(
                            &mut verdict,
                            &mut problems,
                            "key_invalid",
                            format!("备份中的密钥长度 {} 字节，应为 32 字节", k.len()),
                        );
                        0
                    }
                    None => {
                        mark_fail(
                            &mut verdict,
                            &mut problems,
                            "key_missing",
                            format!(
                                "库中有 {encrypted} 个加密连接凭据，但备份中缺少可用的密钥文件，恢复后无法解密"
                            ),
                        );
                        0
                    }
                }
            };
            (encrypted, decrypted)
        }
        Err(e) => {
            mark_fail(
                &mut verdict,
                &mut problems,
                "credential_scan_failed",
                format!("读取备份中的连接凭据失败：{e}"),
            );
            (0, 0)
        }
    };

    let ok = verdict.is_none() && problems.is_empty();
    let final_verdict = verdict.unwrap_or_else(|| "ok".to_string());
    let recovery_integrity = if ok {
        "ok".to_string()
    } else {
        final_verdict.clone()
    };
    VerifyReport {
        backup: name.to_string(),
        ok,
        verdict: final_verdict,
        db_integrity,
        recovery_integrity,
        manifest_file: manifest_name(name),
        manifest_sha256: Some(manifest_sha256),
        key_included: manifest.key_included,
        encrypted_credentials: encrypted_actual,
        decrypted_credentials,
        files: files_out,
        problems,
        manifest: Some(manifest),
    }
}

/// 恢复演练：把一个备份真正还原到**空临时目录**并验证可用。
///
/// - 先跑 `verify_backup`；源备份不通过就直接失败，不复制任何文件；
/// - 还原布局：`data2x.db`、`.d2xkey`、`dbt/profiles.yml`、`dbt/dbt_project.yml`；
/// - 校验每个还原文件的 sha256，重跑 `PRAGMA integrity_check`；
/// - 用**还原目录里的** `.d2xkey` 逐条解密还原库中的加密凭据。全部通过才
///   `ok=true`。目标目录必须不存在或为空（避免覆盖数据）；演练目录含密钥与
///   完整数据库副本，演练完请手工删除。
pub async fn restore_drill(
    backups_dir: &Path,
    name: &str,
    target_dir: &Path,
) -> anyhow::Result<RestoreDrillReport> {
    if !is_plain_file_name(name) || !name.ends_with(".db") {
        anyhow::bail!("非法的备份文件名：{name}");
    }
    let verify = verify_backup(backups_dir, name).await;
    let restore_dir = target_dir.to_string_lossy().into_owned();
    if !verify.ok {
        return Ok(RestoreDrillReport {
            ok: false,
            verdict: format!("verify_failed:{}", verify.verdict),
            backup: name.to_string(),
            restore_dir,
            verify,
            restored: Vec::new(),
            restored_db_integrity: "not_run".to_string(),
            restored_encrypted_credentials: 0,
            restored_decrypted_credentials: 0,
            problems: vec!["源备份未通过完整性校验，未执行还原".to_string()],
        });
    }
    let manifest = match read_manifest_checked(backups_dir, name).await {
        ManifestRead::Valid { manifest, .. } => manifest,
        _ => anyhow::bail!("备份清单在恢复演练期间失效：{name}"),
    };

    // 目标目录必须不存在或为空：避免把演练文件写进一个已有数据目录。
    if target_dir.exists() {
        let mut entries = tokio::fs::read_dir(target_dir).await?;
        if entries.next_entry().await?.is_some() {
            anyhow::bail!("恢复演练目标目录 {} 非空，拒绝覆盖", target_dir.display());
        }
    }
    tokio::fs::create_dir_all(target_dir.join("dbt")).await?;

    let mut restored: Vec<RestoredFile> = Vec::new();
    let mut problems: Vec<String> = Vec::new();
    let mut all_ok = true;
    let mut restored_key: Option<Vec<u8>> = None;

    for f in &manifest.files {
        let src = backups_dir.join(&f.file);
        let (rel, dst): (String, PathBuf) = match f.role.as_str() {
            "db" => ("data2x.db".to_string(), target_dir.join("data2x.db")),
            "key" => (".d2xkey".to_string(), target_dir.join(".d2xkey")),
            "dbt_config" => {
                let source = f.source.as_deref().unwrap_or(f.file.as_str());
                let safe_source = if DBT_CONFIG_SOURCES.contains(&source) {
                    source.to_string()
                } else {
                    f.file.clone()
                };
                if !is_plain_file_name(&safe_source) {
                    all_ok = false;
                    problems.push(format!("dbt 配置来源文件名非法：{safe_source}"));
                    continue;
                }
                (
                    format!("dbt/{safe_source}"),
                    target_dir.join("dbt").join(&safe_source),
                )
            }
            other => {
                all_ok = false;
                problems.push(format!("未知的备份文件角色 {other}，跳过 {}", f.file));
                continue;
            }
        };
        tokio::fs::copy(&src, &dst).await.map_err(|e| {
            anyhow::anyhow!("还原 {} -> {} 失败：{e}", src.display(), dst.display())
        })?;
        let (len, sha) = sha256_file(&dst).await?;
        let ok = len == f.bytes && sha == f.sha256;
        if !ok {
            all_ok = false;
            problems.push(format!(
                "还原后的文件 {rel} 校验不一致（期望 {} 字节/{}，实际 {} 字节/{}）",
                f.bytes, f.sha256, len, sha
            ));
        }
        if f.role == "key" {
            restored_key = tokio::fs::read(&dst).await.ok();
        }
        restored.push(RestoredFile {
            role: f.role.clone(),
            source: f.source.clone(),
            path: rel,
            bytes: len,
            sha256: sha,
            ok,
        });
    }

    let restored_db = target_dir.join("data2x.db");
    let restored_db_integrity = verify_integrity(&restored_db).await;
    if restored_db_integrity != "ok" {
        all_ok = false;
        problems.push(format!(
            "还原后的数据库完整性校验未通过：{restored_db_integrity}"
        ));
    }

    let mut restored_encrypted = 0usize;
    let mut restored_decrypted = 0usize;
    match scan_encrypted_credentials(&restored_db).await {
        Ok(scan) => {
            restored_encrypted = scan.ciphertexts.len();
            if restored_encrypted > 0 {
                match restored_key.as_deref() {
                    Some(k) if k.len() == 32 => {
                        for ct in &scan.ciphertexts {
                            match decrypt_with_key(k, ct) {
                                Ok(_) => restored_decrypted += 1,
                                Err(e) => {
                                    all_ok = false;
                                    problems
                                        .push(format!("还原后用还原目录密钥解密连接凭据失败：{e}"));
                                    break;
                                }
                            }
                        }
                    }
                    Some(k) => {
                        all_ok = false;
                        problems.push(format!(
                            "还原目录中的密钥长度 {} 字节，应为 32 字节",
                            k.len()
                        ));
                    }
                    None => {
                        all_ok = false;
                        problems.push("还原目录中缺少密钥，无法解密加密连接凭据".to_string());
                    }
                }
            }
        }
        Err(e) => {
            all_ok = false;
            problems.push(format!("扫描还原后数据库的加密凭据失败：{e}"));
        }
    }
    if restored_encrypted != manifest.encrypted_credentials {
        all_ok = false;
        problems.push(format!(
            "还原后加密凭据数 {} 与清单 {} 不一致",
            restored_encrypted, manifest.encrypted_credentials
        ));
    }

    Ok(RestoreDrillReport {
        ok: all_ok,
        verdict: if all_ok {
            "ok".to_string()
        } else {
            "fail:restore_verify".to_string()
        },
        backup: name.to_string(),
        restore_dir,
        verify,
        restored,
        restored_db_integrity,
        restored_encrypted_credentials: restored_encrypted,
        restored_decrypted_credentials: restored_decrypted,
        problems,
    })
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
    let done: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM backup_log WHERE trigger='auto' AND at LIKE ? \
         AND bytes > 0 AND integrity = 'ok'",
    )
    .bind(&today)
    .fetch_one(&state.db)
    .await?;
    // 先查库再占位：同一分钟内后续的 tick 靠这里/内存标记二选一挡掉。
    if done > 0 {
        return Ok(());
    }

    match run_once(state, "auto").await {
        Ok(value) => {
            let integrity = value
                .get("integrity")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let recovery = value
                .get("recovery_integrity")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("unknown");
            let file = value
                .get("file")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if integrity == "ok" && recovery == "ok" {
                // 只有真正可用的一轮才盖章；失败记录（bytes=0 或完整性失败）
                // 不占当天成功记录名额，02:30 这一分钟里的后续 tick 会再试。
                LAST_AUTO_DAY.store(day, Ordering::Relaxed);
                tracing::info!("自动备份完成：{file}");
            } else {
                tracing::warn!(
                    "自动备份已生成 {file}，但完整性/恢复完整性校验未通过：integrity={integrity} recovery={recovery}"
                );
            }
        }
        // run_once 失败时已经往 backup_log 写了一行失败记录，这里只留日志线索。
        Err(e) => tracing::warn!("自动备份失败（backup_log 已记失败原因）：{e:#}"),
    }
    Ok(())
}

/// 备份的目录布局：测试可注入临时目录，生产由 `BackupLocation::from_state` 推导。
#[derive(Debug, Clone)]
struct BackupLocation {
    /// 数据目录（`.d2xkey` 所在处）。
    data_dir: PathBuf,
    backups_dir: PathBuf,
    /// dbt 配置目录（`profiles.yml`、`dbt_project.yml`）；不存在不算错误。
    dbt_dir: Option<PathBuf>,
}

impl BackupLocation {
    fn from_state(state: &AppState) -> Self {
        let data = data_dir();
        let dbt_dir = Some(crate::paths::dbt_dir(&state.cfg.work_dir));
        Self {
            backups_dir: data.join("backups"),
            data_dir: data,
            dbt_dir,
        }
    }
}

/// 生成一次备份后返回的内存结果（manifest 已落盘）。
struct SnapshotOutcome {
    db_bytes: u64,
    db_integrity: String,
    recovery_integrity: String,
    integrity: String,
    recoverable: bool,
    encrypted_credentials: usize,
    decrypted_credentials: usize,
    key_included: bool,
    dbt_config_included: bool,
    manifest: BackupManifest,
    manifest_sha256: String,
    problems: Vec<String>,
    message: String,
}

/// 立即备份一次，返回记录（供 API 与手动触发）。
///
/// 返回体保留旧字段 `{"file","bytes","integrity","trigger"}`，并新增
/// `ok` / `recoverable` / `db_integrity` / `recovery_integrity` /
/// `key_included` / `dbt_config_included` / `encrypted_credentials` /
/// `decrypted_credentials` / `manifest_file` / `manifest_sha256` / `manifest` /
/// `problems` / `message`。
///
/// `integrity` 为 `fail:...` 时仍然是 `Ok`——备份文件已经产出了，调用方要看
/// 的是校验结论，而不是一个 500；真正的 IO/数据库错误才走 `Err`。
pub async fn run_once(state: &AppState, trigger: &str) -> anyhow::Result<serde_json::Value> {
    // 串行：tick 与管理员点「立即备份」可能同时进来。
    let _guard = BACKUP_LOCK.lock().await;
    let now = Local::now();
    let loc = BackupLocation::from_state(state);
    run_once_in(state, trigger, now, &loc).await
}

/// `run_once` 的可注入版本（时间与目录布局显式传入，便于单测 key 缺失/复制失败）。
async fn run_once_in(
    state: &AppState,
    trigger: &str,
    now: DateTime<Local>,
    loc: &BackupLocation,
) -> anyhow::Result<serde_json::Value> {
    let at = now.to_rfc3339_opts(SecondsFormat::Secs, false);
    // 只有自动备份在每月 1 号打月度标记；手动备份由人决定去留，不参与月度轮转。
    let monthly = trigger == "auto" && now.day() == 1;
    let dir = &loc.backups_dir;
    let name = unique_name(dir, now, monthly);

    match write_snapshot(state, loc, &name, &at, trigger).await {
        Ok(outcome) => {
            // 先落库再轮转：轮转按 id 倒序挑最旧的，新行必须在候选里。
            insert_log(
                state,
                &at,
                &name,
                outcome.db_bytes,
                &outcome.integrity,
                trigger,
                &outcome.message,
            )
            .await?;
            // 轮转失败不该把「备份成功」变成 500——文件是好的，只是清理没做干净。
            rotate(state, dir).await;
            let SnapshotOutcome {
                db_bytes,
                db_integrity,
                recovery_integrity,
                integrity,
                recoverable,
                encrypted_credentials,
                decrypted_credentials,
                key_included,
                dbt_config_included,
                manifest,
                manifest_sha256,
                problems,
                message,
            } = outcome;
            Ok(serde_json::json!({
                "ok": recoverable,
                "file": name,
                "bytes": db_bytes,
                "integrity": integrity,
                "trigger": trigger,
                "recoverable": recoverable,
                "db_integrity": db_integrity,
                "recovery_integrity": recovery_integrity,
                "key_included": key_included,
                "dbt_config_included": dbt_config_included,
                "encrypted_credentials": encrypted_credentials,
                "decrypted_credentials": decrypted_credentials,
                "manifest_file": manifest_name(&name),
                "manifest_sha256": manifest_sha256,
                "manifest": manifest,
                "problems": problems,
                "message": message,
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

/// 真正干活的一段：建目录 → `VACUUM INTO` → 算 DB hash → 拷密钥 → 拷 dbt 配置
/// → 完整性校验 → 用备份密钥试解密凭据 → 写 manifest 与 sidecar。
///
/// 密钥缺失/复制失败/解密失败等都归结为 `recovery_integrity=fail:...`，仍返回
/// `Ok(outcome)` 让调用方拿到完整结论；只有 DB 快照、manifest 落盘等基础设施
/// 级失败才 `Err`。manifest 写完之前 `recovery_integrity` 就按真实问题定稿。
async fn write_snapshot(
    state: &AppState,
    loc: &BackupLocation,
    name: &str,
    at: &str,
    trigger: &str,
) -> anyhow::Result<SnapshotOutcome> {
    let dir = &loc.backups_dir;
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|e| anyhow::anyhow!("创建备份目录 {} 失败：{e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(0o700);
        tokio::fs::set_permissions(dir, perms)
            .await
            .map_err(|e| anyhow::anyhow!("收紧备份目录 {} 权限失败：{e}", dir.display()))?;
    }

    let path = dir.join(name);
    // 必须用 VACUUM INTO：WAL 下直接拷 .db 会漏掉还没 checkpoint 的提交，
    // 拷出来的库可能缺最近几秒的数据、甚至页不一致。
    // 目标文件必须不存在（SQLite 的硬性要求），`unique_name` 已经保证。
    sqlx::query("VACUUM INTO ?")
        .bind(path.to_string_lossy().to_string())
        .execute(&state.db)
        .await
        .map_err(|e| anyhow::anyhow!("VACUUM INTO {} 失败：{e}", path.display()))?;

    let db_bytes = tokio::fs::metadata(&path)
        .await
        .map_err(|e| anyhow::anyhow!("读取备份文件 {} 失败：{e}", path.display()))?
        .len();
    let (_, db_sha) = sha256_file(&path)
        .await
        .map_err(|e| anyhow::anyhow!("计算备份文件 {} 的 sha256 失败：{e}", path.display()))?;

    // 先收集失败项 (code, 明细)；第一个失败项的 code 就是 recovery_integrity。
    let mut issues: Vec<(String, String)> = Vec::new();
    let mut files: Vec<BackupFile> = vec![BackupFile {
        role: "db".to_string(),
        file: name.to_string(),
        source: None,
        bytes: db_bytes,
        sha256: db_sha,
    }];

    // 1) 密钥：必须随备份一起落盘并校验复制结果。缺失/写失败/读失败都是不可恢复。
    let key_src = loc.data_dir.join(".d2xkey");
    let key_dst_name = key_name(name);
    let key_dst = dir.join(&key_dst_name);
    let mut key_bytes: Option<Vec<u8>> = None;
    let mut key_included = false;
    match tokio::fs::read(&key_src).await {
        Ok(raw) => {
            let raw_sha = sha256_bytes(&raw);
            match write_private_copy(&key_dst, &raw).await {
                Ok(()) => match sha256_file(&key_dst).await {
                    Ok((len, copied_sha)) if copied_sha == raw_sha && len == raw.len() as u64 => {
                        key_included = true;
                        key_bytes = Some(raw.clone());
                        files.push(BackupFile {
                            role: "key".to_string(),
                            file: key_dst_name.clone(),
                            source: Some(".d2xkey".to_string()),
                            bytes: raw.len() as u64,
                            sha256: raw_sha,
                        });
                        if raw.len() != 32 {
                            issues.push((
                                "key_invalid".to_string(),
                                format!(
                                    "密钥文件长度 {} 字节，应为 32 字节；恢复后加密凭据无法解密",
                                    raw.len()
                                ),
                            ));
                        }
                    }
                    Ok(_) => {
                        remove_quiet(key_dst.clone()).await;
                        issues.push((
                            "key_copy_failed".to_string(),
                            "密钥复制后校验不一致，已移除不可信的密钥副本".to_string(),
                        ));
                    }
                    Err(e) => {
                        remove_quiet(key_dst.clone()).await;
                        issues.push((
                            "key_copy_failed".to_string(),
                            format!("密钥复制后读取校验失败：{e}"),
                        ));
                    }
                },
                Err(e) => {
                    issues.push((
                        "key_copy_failed".to_string(),
                        format!("复制密钥 {} 失败：{e}", key_src.display()),
                    ));
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            issues.push((
                "key_missing".to_string(),
                format!(
                    "未找到密钥文件 {}；备份缺少 .d2xkey，恢复后加密连接凭据无法解密，标记为不可恢复",
                    key_src.display()
                ),
            ));
        }
        Err(e) => {
            issues.push((
                "key_copy_failed".to_string(),
                format!("读取密钥文件 {} 失败：{e}", key_src.display()),
            ));
        }
    }

    // 2) 必要 dbt 配置（存在就带；不存在说明没启用 dbt，不算失败）。
    let mut dbt_config_included = false;
    if let Some(dbt_dir) = &loc.dbt_dir {
        for source in DBT_CONFIG_SOURCES {
            let src = dbt_dir.join(source);
            match tokio::fs::read(&src).await {
                Ok(raw) => {
                    let dst_name = dbt_backup_name(name, source);
                    let dst = dir.join(&dst_name);
                    let raw_sha = sha256_bytes(&raw);
                    match write_private_copy(&dst, &raw).await {
                        Ok(()) => match sha256_file(&dst).await {
                            Ok((len, copied_sha))
                                if copied_sha == raw_sha && len == raw.len() as u64 =>
                            {
                                dbt_config_included = true;
                                files.push(BackupFile {
                                    role: "dbt_config".to_string(),
                                    file: dst_name,
                                    source: Some(source.to_string()),
                                    bytes: raw.len() as u64,
                                    sha256: raw_sha,
                                });
                            }
                            Ok(_) => {
                                remove_quiet(dst.clone()).await;
                                issues.push((
                                    "dbt_config_copy_failed".to_string(),
                                    format!("dbt 配置 {source} 复制后校验不一致，已移除副本"),
                                ));
                            }
                            Err(e) => {
                                remove_quiet(dst.clone()).await;
                                issues.push((
                                    "dbt_config_copy_failed".to_string(),
                                    format!("dbt 配置 {source} 复制后读取校验失败：{e}"),
                                ));
                            }
                        },
                        Err(e) => {
                            issues.push((
                                "dbt_config_copy_failed".to_string(),
                                format!("复制 dbt 配置 {source} 失败：{e}"),
                            ));
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    issues.push((
                        "dbt_config_copy_failed".to_string(),
                        format!("读取 dbt 配置 {} 失败：{e}", src.display()),
                    ));
                }
            }
        }
    }

    // 3) DB 自身完整性。
    let db_integrity = verify_integrity(&path).await;
    if db_integrity != "ok" {
        issues.insert(
            0,
            (
                "db_integrity".to_string(),
                format!("数据库完整性校验未通过：{db_integrity}"),
            ),
        );
    }

    // 4) 凭据可解密性：扫描快照里的 enc:v1: 密文，用备份内 key 明文试解密。
    let mut encrypted_credentials = 0usize;
    let mut decrypted_credentials = 0usize;
    match scan_encrypted_credentials(&path).await {
        Ok(scan) => {
            encrypted_credentials = scan.ciphertexts.len();
            if encrypted_credentials > 0 {
                match key_bytes.as_deref() {
                    Some(k) if k.len() == 32 => {
                        let mut count = 0usize;
                        let mut failure: Option<String> = None;
                        for ct in &scan.ciphertexts {
                            match decrypt_with_key(k, ct) {
                                Ok(_) => count += 1,
                                Err(e) => {
                                    failure = Some(e);
                                    break;
                                }
                            }
                        }
                        decrypted_credentials = count;
                        if let Some(e) = failure {
                            issues.push((
                                "credential_decrypt_failed".to_string(),
                                format!(
                                    "备份库中的加密连接凭据无法用备份密钥解密（密钥与库不配对或密文损坏）：{e}"
                                ),
                            ));
                        }
                    }
                    // 密钥缺失/读写失败/key_invalid 已在上面记为 issue；这里只补明细。
                    Some(_) => {}
                    None => {
                        if !issues
                            .iter()
                            .any(|(code, _)| code == "key_missing" || code == "key_copy_failed")
                        {
                            issues.push((
                                "key_missing".to_string(),
                                format!("库中有 {encrypted_credentials} 个加密连接凭据，但备份没有可用的 .d2xkey，恢复后无法解密"),
                            ));
                        }
                    }
                }
            }
        }
        Err(e) => {
            issues.push((
                "credential_scan_failed".to_string(),
                format!("读取备份库中的连接凭据失败：{e}"),
            ));
        }
    }

    let recovery_integrity = issues
        .first()
        .map(|(code, _)| format!("fail:{code}"))
        .unwrap_or_else(|| "ok".to_string());
    // 旧字段 integrity：DB 自己有更具体的错误就沿用；DB 健康而恢复不完整时用恢复失败原因。
    let integrity = if db_integrity != "ok" {
        db_integrity.clone()
    } else {
        recovery_integrity.clone()
    };
    let recoverable = db_integrity == "ok" && recovery_integrity == "ok";
    let problems: Vec<String> = issues.iter().map(|(_, detail)| detail.clone()).collect();
    let message = clip(&problems.join("；"), MAX_MESSAGE);

    let manifest = BackupManifest {
        version: MANIFEST_VERSION,
        backup: name.to_string(),
        created_at: at.to_string(),
        trigger: trigger.to_string(),
        db_integrity: db_integrity.clone(),
        recovery_integrity: recovery_integrity.clone(),
        encrypted_credentials,
        key_included,
        dbt_config_included,
        files,
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|e| anyhow::anyhow!("序列化备份清单失败：{e}"))?;
    let manifest_file = manifest_name(name);
    tokio::fs::write(dir.join(&manifest_file), &manifest_bytes)
        .await
        .map_err(|e| anyhow::anyhow!("写备份清单 {manifest_file} 失败：{e}"))?;
    let manifest_sha256 = sha256_bytes(&manifest_bytes);
    let sidecar = manifest_sha_name(name);
    tokio::fs::write(
        dir.join(&sidecar),
        format!("{manifest_sha256}  {manifest_file}\n"),
    )
    .await
    .map_err(|e| anyhow::anyhow!("写备份清单摘要 {sidecar} 失败：{e}"))?;

    Ok(SnapshotOutcome {
        db_bytes,
        db_integrity,
        recovery_integrity,
        integrity,
        recoverable,
        encrypted_credentials,
        decrypted_credentials,
        key_included,
        dbt_config_included,
        manifest,
        manifest_sha256,
        problems,
        message,
    })
}

/// 只读打开某个 SQLite 文件；`create_if_missing(false)` 是硬要求：文件不存在时
/// 必须报错，而不是悄悄建个空库、然后 `integrity_check` 返回 ok。
async fn open_read_only(path: &Path) -> Result<SqlitePool, String> {
    let opts = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .read_only(true)
        .busy_timeout(Duration::from_secs(10));
    SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(opts)
        .await
        .map_err(|e| format!("打开备份文件失败：{e}"))
}

/// 用独立连接打开备份文件跑 `PRAGMA integrity_check`。
async fn verify_integrity(path: &Path) -> String {
    let pool = match open_read_only(path).await {
        Ok(pool) => pool,
        Err(e) => return format!("fail:{}", clip(&e, MAX_TEXT)),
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

/// 写备份里的敏感副本：普通 `tokio::fs::write` 在 Unix 上通常是 0644，
/// 会把原本 0600 的 `.d2xkey` / dbt profiles 在备份目录里暴露给其他本机用户。
async fn write_private_copy(path: &Path, raw: &[u8]) -> std::io::Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    std::io::Write::write_all(&mut file, raw)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = file.metadata()?.permissions();
        perms.set_mode(0o600);
        std::fs::set_permissions(path, perms)?;
    }
    file.sync_all()?;
    Ok(())
}

/// 轮转：非月度自动备份留 `KEEP_AUTO` 份、月度留 `KEEP_MONTHLY` 份。
/// 只处理 `trigger='auto'`、`file` 非空且确实写出了字节的记录；失败占位记录
/// `bytes=0` 不能占用保留名额，否则连续失败会自动把仅剩的有效备份轮转掉。
/// 手动备份不参与。
///
/// 全程 best-effort：任何一步失败只 warn，不影响「本次备份成功」这个事实。
async fn rotate(state: &AppState, dir: &Path) {
    let rows = match sqlx::query(
        "SELECT file, bytes FROM backup_log \
         WHERE trigger='auto' AND file <> '' AND bytes > 0 ORDER BY id DESC",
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
        // db + 密钥 + manifest + dbt 配置副本一起清理；文件可能早被运维手工清掉，不存在不算错误。
        remove_backup_files(dir, name).await;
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
        Err(e) => tracing::warn!("备份清理：删除 {} 失败：{e}", path.display()),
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
        // manifest 与 sidecar 同名前缀
        assert_eq!(
            manifest_name("data2x-20261205-023000.db"),
            "data2x-20261205-023000.manifest.json"
        );
        assert_eq!(
            manifest_sha_name("data2x-20261205-023000.db"),
            "data2x-20261205-023000.manifest.sha256"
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

    // ---- P2-08：恢复完整性、清单校验、恢复演练 ----

    use std::time::{SystemTime, UNIX_EPOCH};

    const KEY_A: [u8; 32] = [0x11; 32];
    const KEY_B: [u8; 32] = [0x22; 32];

    fn temp_root(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("d2x-backup-{tag}-{}-{nanos}", std::process::id()))
    }

    /// 与 `api::system` 测试相同的 AppState 夹具；这里显式传目录，避免动进程级
    /// 环境变量（`run_once_in` 不读 `DATA2X_DB`）。
    async fn test_state(root: &Path) -> AppState {
        let db_path = root.join("state.db");
        let db = crate::db::open(db_path.to_str().expect("临时库路径须为 UTF-8"))
            .await
            .expect("打开临时 SQLite 失败");
        let cfg = crate::state::Settings {
            engine: "native".into(),
            st_url: "http://127.0.0.1:1".into(),
            work_dir: root.join("runs").to_string_lossy().to_string(),
            retries: 0,
            poll_ms: 1000,
            webhook: None,
            webhook_kind: "dingtalk".into(),
            webhook_on: "fail".into(),
            max_runs: 1,
            role: "all".into(),
            internal_token: "backup-test-token".into(),
            executor_url: None,
            notify_url: None,
            deps: vec![],
            auth_on: false,
            session_hours: 1,
        };
        AppState {
            db,
            st: crate::engine::seatunnel::StClient::new("http://127.0.0.1:1"),
            native: std::sync::Arc::new(crate::engine::native::Hub::new()),
            running: Default::default(),
            sem: std::sync::Arc::new(tokio::sync::Semaphore::new(1)),
            gate: std::sync::Arc::new(crate::engine::resource::Gate::new()),
            limiter: std::sync::Arc::new(crate::engine::ratelimit::Limiter::default()),
            cfg: std::sync::Arc::new(cfg),
        }
    }

    fn loc_for(root: &Path, with_dbt: bool) -> BackupLocation {
        let data_dir = root.join("data");
        BackupLocation {
            backups_dir: data_dir.join("backups"),
            dbt_dir: with_dbt.then(|| data_dir.join("dbt")),
            data_dir,
        }
    }

    async fn write_key(loc: &BackupLocation, key: &[u8; 32]) {
        tokio::fs::create_dir_all(&loc.data_dir)
            .await
            .expect("创建 data 目录");
        tokio::fs::write(loc.data_dir.join(".d2xkey"), key)
            .await
            .expect("写测试密钥");
    }

    async fn write_dbt(loc: &BackupLocation) {
        let dbt = loc.dbt_dir.as_ref().expect("该用例应配置 dbt 目录");
        tokio::fs::create_dir_all(dbt).await.expect("创建 dbt 目录");
        tokio::fs::write(dbt.join("profiles.yml"), "data2x:\n  target: dev\n")
            .await
            .expect("写 profiles.yml");
        tokio::fs::write(
            dbt.join("dbt_project.yml"),
            "name: data2x\nversion: '1.0'\n",
        )
        .await
        .expect("写 dbt_project.yml");
    }

    /// 用与 `crypto.rs` 相同的格式（`enc:v1:` + base64(12B nonce + AES-256-GCM 密文)）
    /// 生成测试密文；直接构造固定 nonce，仅用于测试。
    fn encrypt_for_test(key: &[u8; 32], plain: &str) -> String {
        let cipher = Aes256Gcm::new_from_slice(key).expect("测试密钥应为 32 字节");
        let nonce = [0x5Au8; 12];
        let ct = cipher
            .encrypt(Nonce::from_slice(&nonce), plain.as_bytes())
            .expect("测试加密");
        let mut buf = nonce.to_vec();
        buf.extend_from_slice(&ct);
        format!("{ENC_PREFIX}{}", B64.encode(buf))
    }

    async fn seed_conn_with(db: &SqlitePool, password: &str, ro_password: Option<&str>) {
        sqlx::query(
            "INSERT INTO conn (name, kind, host, port, database, username, password, data_ro_password, created_at, updated_at) \
             VALUES ('c1', 'mysql', '127.0.0.1', 3306, 'demo', 'u', ?, ?, '2026-12-16T00:00:00+08:00', '2026-12-16T00:00:00+08:00')",
        )
        .bind(password)
        .bind(ro_password)
        .execute(db)
        .await
        .expect("插入测试连接");
    }

    async fn latest_log(state: &AppState, name: &str) -> (String, String, i64) {
        let row = sqlx::query(
            "SELECT integrity, message, bytes FROM backup_log WHERE file = ? ORDER BY id DESC LIMIT 1",
        )
        .bind(name)
        .fetch_one(&state.db)
        .await
        .expect("应写入 backup_log");
        (
            row.get::<String, _>("integrity"),
            row.get::<String, _>("message"),
            row.get::<i64, _>("bytes"),
        )
    }

    /// key 缺失：即使 DB 自身完好，也必须判「不可恢复」，不能只给 warning 仍报 ok。
    #[tokio::test]
    async fn key_missing_marks_backup_unrecoverable_and_restore_refuses() {
        let root = temp_root("key-missing");
        tokio::fs::create_dir_all(&root)
            .await
            .expect("创建测试目录");
        let state = test_state(&root).await;
        // 库里有加密凭据，但 data 目录下没有 .d2xkey
        let enc = encrypt_for_test(&KEY_A, "p@ssw0rd");
        seed_conn_with(&state.db, &enc, None).await;
        let loc = loc_for(&root, false);
        let now = at(2031, 1, 2, 3, 4, 5);
        let name = backup_name(now, false);

        let v = run_once_in(&state, "manual", now, &loc)
            .await
            .expect("key 缺失应产出结论而不是 IO 报错");
        assert_eq!(v["ok"], false);
        assert_eq!(v["recoverable"], false);
        assert_eq!(v["integrity"].as_str(), Some("fail:key_missing"));
        assert_eq!(v["db_integrity"].as_str(), Some("ok"));
        assert_eq!(v["recovery_integrity"].as_str(), Some("fail:key_missing"));
        assert_eq!(v["key_included"], false);
        assert_eq!(v["encrypted_credentials"].as_u64(), Some(1));
        assert_eq!(v["decrypted_credentials"].as_u64(), Some(0));
        assert_eq!(v["file"].as_str(), Some(name.as_str()));
        assert_eq!(v["trigger"].as_str(), Some("manual"));
        assert!(v["bytes"].as_u64().unwrap_or(0) > 0);
        let problems = v["problems"].as_array().expect("problems 应为数组");
        assert!(
            problems
                .iter()
                .any(|p| p.as_str().unwrap_or("").contains("未找到密钥文件")),
            "应说明 key 缺失：{problems:?}"
        );
        let manifest = &v["manifest"];
        assert_eq!(
            manifest["recovery_integrity"].as_str(),
            Some("fail:key_missing")
        );
        let files = manifest["files"]
            .as_array()
            .expect("manifest.files 应为数组");
        assert!(
            files.iter().all(|f| f["role"] != "key"),
            "缺 key 时不应伪造 key 条目"
        );
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["role"].as_str(), Some("db"));

        // DB 和清单都落盘；key 副本不存在
        assert!(loc.backups_dir.join(&name).is_file());
        assert!(loc.backups_dir.join(manifest_name(&name)).is_file());
        assert!(loc.backups_dir.join(manifest_sha_name(&name)).is_file());
        assert!(!loc.backups_dir.join(key_name(&name)).exists());
        let manifest_bytes = tokio::fs::read(loc.backups_dir.join(manifest_name(&name)))
            .await
            .expect("读清单");
        assert_eq!(
            v["manifest_sha256"].as_str(),
            Some(sha256_bytes(&manifest_bytes).as_str())
        );
        let sidecar = tokio::fs::read_to_string(loc.backups_dir.join(manifest_sha_name(&name)))
            .await
            .expect("读 sidecar");
        assert_eq!(
            sidecar.split_whitespace().next(),
            Some(sha256_bytes(&manifest_bytes).as_str())
        );

        // backup_log 不能记成 ok
        let (integrity, message, bytes) = latest_log(&state, &name).await;
        assert_eq!(integrity, "fail:key_missing");
        assert!(message.contains("不可恢复"), "message={message}");
        assert_eq!(Some(bytes as u64), v["bytes"].as_u64());

        let report = verify_backup(&loc.backups_dir, &name).await;
        assert!(!report.ok);
        assert_eq!(report.verdict, "fail:key_missing");
        assert_eq!(report.db_integrity, "ok");
        assert_eq!(report.encrypted_credentials, 1);
        assert_eq!(report.decrypted_credentials, 0);
        assert!(!report.key_included);
        assert!(
            report
                .problems
                .iter()
                .any(|p| p.contains("缺少可用的密钥文件")),
            "{:?}",
            report.problems
        );

        // 恢复演练必须直接拒绝，不能复制一份解不开的库还报成功
        let target = root.join("restore-drill");
        let drill = restore_drill(&loc.backups_dir, &name, &target)
            .await
            .expect("演练本身不应 IO 报错");
        assert!(!drill.ok);
        assert_eq!(drill.verdict, "verify_failed:fail:key_missing");
        assert!(drill.restored.is_empty());
        assert!(drill.problems.iter().any(|p| p.contains("未执行还原")));
        assert!(!target.exists(), "源备份未通过校验时不应创建还原目录");

        state.db.close().await;
        let _ = std::fs::remove_dir_all(&root);
    }

    /// key 复制失败：在目标位置放一个同名目录让写入失败；不能仍报 ok。
    #[tokio::test]
    async fn key_copy_failure_marks_backup_unrecoverable() {
        let root = temp_root("key-copy-fail");
        tokio::fs::create_dir_all(&root)
            .await
            .expect("创建测试目录");
        let state = test_state(&root).await;
        let loc = loc_for(&root, false);
        write_key(&loc, &KEY_A).await;
        let enc = encrypt_for_test(&KEY_A, "p@ssw0rd");
        seed_conn_with(&state.db, &enc, None).await;
        tokio::fs::create_dir_all(&loc.backups_dir)
            .await
            .expect("创建备份目录");

        let now = at(2031, 1, 2, 3, 4, 6);
        let name = backup_name(now, false);
        // 让 key 的目标路径被目录占住：copy/write 必然失败（Windows: 拒绝访问/Is a directory）
        let blocked = loc.backups_dir.join(key_name(&name));
        tokio::fs::create_dir_all(&blocked)
            .await
            .expect("预占 key 目标路径");

        let v = run_once_in(&state, "manual", now, &loc)
            .await
            .expect("key 复制失败应产出结论而不是整次备份报错");
        assert_eq!(v["ok"], false);
        assert_eq!(v["recoverable"], false);
        assert_eq!(v["db_integrity"].as_str(), Some("ok"));
        assert_eq!(
            v["recovery_integrity"].as_str(),
            Some("fail:key_copy_failed")
        );
        assert_eq!(v["integrity"].as_str(), Some("fail:key_copy_failed"));
        assert_eq!(v["key_included"], false);
        assert_eq!(v["encrypted_credentials"].as_u64(), Some(1));
        assert_eq!(v["decrypted_credentials"].as_u64(), Some(0));
        let problems = v["problems"].as_array().expect("problems 应为数组");
        assert!(
            problems
                .iter()
                .any(|p| p.as_str().unwrap_or("").contains("复制密钥")),
            "{problems:?}"
        );
        let files = v["manifest"]["files"].as_array().expect("manifest.files");
        assert!(files.iter().all(|f| f["role"] != "key"));
        // 没留下半截 key 文件；预占目录原样保留
        assert!(blocked.is_dir());
        assert!(!blocked.is_file());

        let (integrity, message, _) = latest_log(&state, &name).await;
        assert_eq!(integrity, "fail:key_copy_failed");
        assert!(message.contains("复制密钥"), "message={message}");

        let report = verify_backup(&loc.backups_dir, &name).await;
        assert!(!report.ok);
        assert_eq!(report.verdict, "fail:key_copy_failed");
        assert_eq!(report.db_integrity, "ok");
        assert_eq!(report.decrypted_credentials, 0);

        let target = root.join("restore-drill");
        let drill = restore_drill(&loc.backups_dir, &name, &target)
            .await
            .expect("演练本身不应 IO 报错");
        assert!(!drill.ok);
        assert_eq!(drill.verdict, "verify_failed:fail:key_copy_failed");
        assert!(!target.exists());

        state.db.close().await;
        let _ = std::fs::remove_dir_all(&root);
    }

    /// key 文件在、sha256 也对，但与 DB 里的密文不配对：必须靠实际解密检出。
    #[tokio::test]
    async fn key_mismatch_fails_credential_decryption_and_recovery() {
        let root = temp_root("key-mismatch");
        tokio::fs::create_dir_all(&root)
            .await
            .expect("创建测试目录");
        let state = test_state(&root).await;
        let loc = loc_for(&root, false);
        // 备份时的 key 是 A，库里密文却是用 B 加密的
        write_key(&loc, &KEY_A).await;
        let enc = encrypt_for_test(&KEY_B, "p@ssw0rd");
        seed_conn_with(&state.db, &enc, None).await;
        let now = at(2031, 1, 2, 3, 4, 7);
        let name = backup_name(now, false);

        let v = run_once_in(&state, "manual", now, &loc)
            .await
            .expect("应产出结论");
        assert_eq!(v["ok"], false);
        assert_eq!(v["recoverable"], false);
        assert_eq!(v["db_integrity"].as_str(), Some("ok"));
        assert_eq!(
            v["recovery_integrity"].as_str(),
            Some("fail:credential_decrypt_failed")
        );
        assert_eq!(
            v["integrity"].as_str(),
            Some("fail:credential_decrypt_failed")
        );
        assert_eq!(v["key_included"], true, "key 复制成功，但内容不配对");
        assert_eq!(v["encrypted_credentials"].as_u64(), Some(1));
        assert_eq!(v["decrypted_credentials"].as_u64(), Some(0));
        let problems = v["problems"].as_array().expect("problems");
        assert!(
            problems
                .iter()
                .any(|p| p.as_str().unwrap_or("").contains("无法用备份密钥解密")),
            "{problems:?}"
        );

        let report = verify_backup(&loc.backups_dir, &name).await;
        assert!(!report.ok);
        assert_eq!(report.verdict, "fail:credential_decrypt_failed");
        assert_eq!(report.decrypted_credentials, 0);
        assert_eq!(
            report.files.iter().filter(|f| f.ok).count(),
            2,
            "db 与 key 文件本身完整"
        );
        assert!(
            report
                .problems
                .iter()
                .any(|p| p.contains("用备份密钥解密连接凭据失败")),
            "{:?}",
            report.problems
        );

        let drill = restore_drill(&loc.backups_dir, &name, &root.join("restore-drill"))
            .await
            .expect("演练本身不应 IO 报错");
        assert!(!drill.ok);
        assert_eq!(
            drill.verdict,
            "verify_failed:fail:credential_decrypt_failed"
        );
        assert!(drill.restored.is_empty());

        state.db.close().await;
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 成功备份 → 校验通过；之后改 key、改清单 hash、改 DB、改清单不更新
    /// sidecar、删 key 五种篡改都必须被 verify_backup 判失败。
    #[tokio::test]
    async fn verify_detects_key_hash_manifest_and_db_tampering() {
        let root = temp_root("tamper");
        tokio::fs::create_dir_all(&root)
            .await
            .expect("创建测试目录");
        let state = test_state(&root).await;
        let loc = loc_for(&root, true);
        write_key(&loc, &KEY_A).await;
        write_dbt(&loc).await;
        let enc_pw = encrypt_for_test(&KEY_A, "p@ssw0rd");
        let enc_ro = encrypt_for_test(&KEY_A, "ro-pass");
        seed_conn_with(&state.db, &enc_pw, Some(&enc_ro)).await;
        let now = at(2031, 1, 2, 3, 4, 8);
        let name = backup_name(now, false);

        let v = run_once_in(&state, "manual", now, &loc)
            .await
            .expect("成功备份");
        assert_eq!(v["ok"], true);
        assert_eq!(v["recoverable"], true);
        assert_eq!(v["integrity"].as_str(), Some("ok"));
        assert_eq!(v["db_integrity"].as_str(), Some("ok"));
        assert_eq!(v["recovery_integrity"].as_str(), Some("ok"));
        assert_eq!(v["key_included"], true);
        assert_eq!(v["dbt_config_included"], true);
        assert_eq!(v["encrypted_credentials"].as_u64(), Some(2));
        assert_eq!(v["decrypted_credentials"].as_u64(), Some(2));
        assert_eq!(v["trigger"].as_str(), Some("manual"));

        let manifest_path = loc.backups_dir.join(manifest_name(&name));
        let sidecar_path = loc.backups_dir.join(manifest_sha_name(&name));
        let manifest_bytes = tokio::fs::read(&manifest_path).await.expect("读清单");
        let sidecar_bytes = tokio::fs::read(&sidecar_path).await.expect("读 sidecar");
        let manifest_sha = sha256_bytes(&manifest_bytes);
        assert_eq!(v["manifest_sha256"].as_str(), Some(manifest_sha.as_str()));
        assert_eq!(
            v["manifest_file"].as_str(),
            Some(manifest_name(&name).as_str())
        );
        let sidecar_text = String::from_utf8_lossy(&sidecar_bytes);
        assert!(
            sidecar_text.starts_with(&format!("{manifest_sha}  {}", manifest_name(&name))),
            "sidecar={sidecar_text}"
        );
        let roles: Vec<&str> = v["manifest"]["files"]
            .as_array()
            .expect("manifest.files")
            .iter()
            .map(|f| f["role"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(roles, vec!["db", "key", "dbt_config", "dbt_config"]);
        for f in v["manifest"]["files"].as_array().unwrap() {
            assert_eq!(f["sha256"].as_str().map(str::len), Some(64), "{f}");
        }
        let (integrity, _, bytes) = latest_log(&state, &name).await;
        assert_eq!(integrity, "ok");
        assert_eq!(Some(bytes as u64), v["bytes"].as_u64());

        let report = verify_backup(&loc.backups_dir, &name).await;
        assert!(report.ok, "{:?}", report.problems);
        assert_eq!(report.verdict, "ok");
        assert_eq!(report.files.len(), 4);
        assert!(report.files.iter().all(|f| f.ok));
        assert_eq!(report.encrypted_credentials, 2);
        assert_eq!(report.decrypted_credentials, 2);
        assert_eq!(
            report.effective_integrity(),
            "ok",
            "旧字段 integrity 在恢复完整时才是 ok"
        );
        assert_eq!(report.manifest.as_ref().map(|m| m.files.len()), Some(4));

        // (a) 改 key 一个字节：sha256 不匹配，且用坏 key 解密失败
        let key_path = loc.backups_dir.join(key_name(&name));
        let mut key_raw = tokio::fs::read(&key_path).await.expect("读 key 副本");
        assert_eq!(key_raw.len(), 32);
        key_raw[0] ^= 0xff;
        tokio::fs::write(&key_path, &key_raw)
            .await
            .expect("篡改 key");
        let report = verify_backup(&loc.backups_dir, &name).await;
        assert!(!report.ok);
        assert_eq!(report.verdict, "fail:sha256_mismatch");
        assert_eq!(report.decrypted_credentials, 0);
        let key_check = report
            .files
            .iter()
            .find(|f| f.role == "key")
            .expect("key 条目");
        assert!(!key_check.ok);
        assert!(
            report
                .problems
                .iter()
                .any(|p| p.contains("sha256 不匹配") && p.contains(&key_name(&name))),
            "{:?}",
            report.problems
        );
        assert!(
            report
                .problems
                .iter()
                .any(|p| p.contains("用备份密钥解密连接凭据失败")),
            "{:?}",
            report.problems
        );
        assert_eq!(report.effective_integrity(), "fail:sha256_mismatch");

        // (b) 还原 key；改清单里的 DB sha256 并同步重算 sidecar —— 即使清单
        //     sidecar 自洽，重算文件 hash 仍能检出。
        tokio::fs::write(&key_path, KEY_A).await.expect("还原 key");
        let mut manifest_val: serde_json::Value =
            serde_json::from_slice(&manifest_bytes).expect("解析清单");
        manifest_val["files"][0]["sha256"] = serde_json::Value::String("0".repeat(64));
        let forged_manifest = serde_json::to_vec_pretty(&manifest_val).expect("序列化伪造清单");
        let forged_sha = sha256_bytes(&forged_manifest);
        tokio::fs::write(&manifest_path, &forged_manifest)
            .await
            .expect("写伪造清单");
        tokio::fs::write(
            &sidecar_path,
            format!("{forged_sha}  {}\n", manifest_name(&name)),
        )
        .await
        .expect("写匹配伪造清单的 sidecar");
        let report = verify_backup(&loc.backups_dir, &name).await;
        assert!(!report.ok);
        assert_eq!(report.verdict, "fail:sha256_mismatch");
        let db_check = report
            .files
            .iter()
            .find(|f| f.role == "db")
            .expect("db 条目");
        assert!(!db_check.ok);
        assert_eq!(db_check.sha256_expected, "0".repeat(64));
        assert!(report
            .problems
            .iter()
            .any(|p| p.contains("sha256 不匹配") && p.contains(&name)));

        // 还原清单与 sidecar，再改 DB 末字节（文件长度不变）→ 仍检出 hash 不匹配
        tokio::fs::write(&manifest_path, &manifest_bytes)
            .await
            .expect("还原清单");
        tokio::fs::write(&sidecar_path, &sidecar_bytes)
            .await
            .expect("还原 sidecar");
        let db_path = loc.backups_dir.join(&name);
        let original_db = tokio::fs::read(&db_path).await.expect("读 DB 备份");
        let mut tampered_db = original_db.clone();
        let last = tampered_db.len() - 1;
        tampered_db[last] ^= 0xff;
        tokio::fs::write(&db_path, &tampered_db)
            .await
            .expect("篡改 DB");
        let report = verify_backup(&loc.backups_dir, &name).await;
        assert!(!report.ok);
        assert_eq!(report.verdict, "fail:sha256_mismatch");
        assert!(!report.files.iter().find(|f| f.role == "db").unwrap().ok);
        assert!(report
            .problems
            .iter()
            .any(|p| p.contains("sha256 不匹配") && p.contains(&name)));

        // (c) 还原 DB；只改清单（追加一个空格）不更新 sidecar → manifest_hash_mismatch
        tokio::fs::write(&db_path, &original_db)
            .await
            .expect("还原 DB");
        let mut changed_manifest = manifest_bytes.clone();
        changed_manifest.push(b' ');
        tokio::fs::write(&manifest_path, &changed_manifest)
            .await
            .expect("改清单");
        let report = verify_backup(&loc.backups_dir, &name).await;
        assert!(!report.ok);
        assert_eq!(report.verdict, "fail:manifest_hash_mismatch");
        assert!(report.manifest.is_none());
        assert!(report
            .problems
            .iter()
            .any(|p| p.contains("manifest_hash_mismatch")));

        // (d) 还原清单；删掉 key 文件 → 缺文件 + 无法解密（即使清单仍声称带了 key）
        tokio::fs::write(&manifest_path, &manifest_bytes)
            .await
            .expect("再次还原清单");
        tokio::fs::remove_file(&key_path)
            .await
            .expect("删 key 副本");
        let report = verify_backup(&loc.backups_dir, &name).await;
        assert!(!report.ok);
        assert_eq!(report.verdict, "fail:file_missing");
        assert_eq!(report.decrypted_credentials, 0);
        assert!(
            report.problems.iter().any(|p| p.contains("恢复后无法解密")),
            "{:?}",
            report.problems
        );

        state.db.close().await;
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 完整恢复演练：备份 → 还原到空临时目录 → 校验文件/打开还原库/用还原目录
    /// 的 key 解密全部凭据；并验证非空目标目录会被拒绝。
    #[tokio::test]
    async fn restore_drill_restores_db_key_dbt_and_decrypts_credentials() {
        let root = temp_root("restore-ok");
        tokio::fs::create_dir_all(&root)
            .await
            .expect("创建测试目录");
        let state = test_state(&root).await;
        let loc = loc_for(&root, true);
        write_key(&loc, &KEY_A).await;
        write_dbt(&loc).await;
        let enc_pw = encrypt_for_test(&KEY_A, "p@ssw0rd");
        let enc_ro = encrypt_for_test(&KEY_A, "ro-pass");
        seed_conn_with(&state.db, &enc_pw, Some(&enc_ro)).await;
        let now = at(2031, 1, 2, 3, 4, 9);
        let name = backup_name(now, false);

        let v = run_once_in(&state, "manual", now, &loc)
            .await
            .expect("成功备份");
        assert_eq!(v["ok"], true);
        assert_eq!(v["integrity"].as_str(), Some("ok"));
        assert_eq!(v["encrypted_credentials"].as_u64(), Some(2));
        assert_eq!(v["decrypted_credentials"].as_u64(), Some(2));

        let target = root.join("restore-target");
        let report = restore_drill(&loc.backups_dir, &name, &target)
            .await
            .expect("恢复演练不应报错");
        assert!(report.ok, "恢复演练应成功：{:?}", report.problems);
        assert_eq!(report.verdict, "ok");
        assert_eq!(report.backup, name);
        assert_eq!(report.restored_db_integrity, "ok");
        assert_eq!(report.restored.len(), 4);
        assert!(
            report.restored.iter().all(|f| f.ok),
            "{:?}",
            report.restored
        );
        assert_eq!(report.restored_encrypted_credentials, 2);
        assert_eq!(report.restored_decrypted_credentials, 2);
        assert!(report.problems.is_empty(), "{:?}", report.problems);
        assert!(report.verify.ok);
        assert_eq!(report.verify.verdict, "ok");
        let paths: Vec<&str> = report.restored.iter().map(|f| f.path.as_str()).collect();
        assert!(paths.contains(&"data2x.db"), "{paths:?}");
        assert!(paths.contains(&".d2xkey"), "{paths:?}");
        assert!(paths.contains(&"dbt/profiles.yml"), "{paths:?}");
        assert!(paths.contains(&"dbt/dbt_project.yml"), "{paths:?}");

        // 还原目录里确实有 DB、key、dbt 配置，内容与备份一致
        let restored_db = target.join("data2x.db");
        assert!(restored_db.is_file());
        assert_eq!(
            tokio::fs::read(target.join(".d2xkey"))
                .await
                .expect("读还原 key"),
            KEY_A.to_vec()
        );
        assert_eq!(
            tokio::fs::read(target.join("dbt/profiles.yml"))
                .await
                .expect("读还原 profiles.yml"),
            tokio::fs::read(loc.dbt_dir.as_ref().unwrap().join("profiles.yml"))
                .await
                .expect("读源 profiles.yml")
        );
        assert_eq!(
            tokio::fs::read(target.join("dbt/dbt_project.yml"))
                .await
                .expect("读还原 dbt_project.yml"),
            tokio::fs::read(loc.dbt_dir.as_ref().unwrap().join("dbt_project.yml"))
                .await
                .expect("读源 dbt_project.yml")
        );

        // 不依赖进程全局 KEY：用还原目录里的 .d2xkey 打开还原库并解密两条凭据
        let pool = open_read_only(&restored_db)
            .await
            .expect("还原后的 DB 应能只读打开");
        let row = sqlx::query("SELECT password, data_ro_password FROM conn")
            .fetch_one(&pool)
            .await
            .expect("查询还原库中的连接");
        let restored_key = tokio::fs::read(target.join(".d2xkey"))
            .await
            .expect("读还原 key");
        let pw: String = row.get("password");
        let ro: String = row
            .try_get::<Option<String>, _>("data_ro_password")
            .unwrap()
            .expect("只读密码应存在");
        assert_eq!(
            decrypt_with_key(&restored_key, &pw).expect("主密码应能解密"),
            "p@ssw0rd"
        );
        assert_eq!(
            decrypt_with_key(&restored_key, &ro).expect("只读密码应能解密"),
            "ro-pass"
        );
        pool.close().await;

        // 目标目录非空必须拒绝，避免覆盖真实数据目录
        let err = restore_drill(&loc.backups_dir, &name, &root)
            .await
            .expect_err("非空目标目录必须拒绝");
        let text = format!("{err:#}");
        assert!(text.contains("非空"), "{text}");

        state.db.close().await;
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 手工恢复演练入口（不新增 HTTP 路由）：
    /// ```powershell
    /// $env:D2X_RESTORE_BACKUP_DIR="E:\...\data\backups"
    /// $env:D2X_RESTORE_BACKUP_NAME="data2x-20261216-023000.db"
    /// $env:D2X_RESTORE_TARGET_DIR="E:\...\data\_testtmp\restore-drill-manual"
    /// cargo test -p data2x-server engine::backup::tests::restore_drill_cli -- --ignored --nocapture
    /// ```
    /// 打印 `RESTORE_DRILL_REPORT {json}`；`ok=true` 才退出成功。目标目录须不存在或为空。
    #[tokio::test]
    #[ignore = "手工恢复演练：设置 D2X_RESTORE_BACKUP_DIR / D2X_RESTORE_BACKUP_NAME / D2X_RESTORE_TARGET_DIR 后加 --ignored 运行"]
    async fn restore_drill_cli() {
        let backups = std::env::var("D2X_RESTORE_BACKUP_DIR")
            .unwrap_or_else(|_| panic!("缺少 D2X_RESTORE_BACKUP_DIR（备份所在目录）"));
        let name = std::env::var("D2X_RESTORE_BACKUP_NAME").unwrap_or_else(|_| {
            panic!("缺少 D2X_RESTORE_BACKUP_NAME（如 data2x-20261216-023000.db）")
        });
        let target = std::env::var("D2X_RESTORE_TARGET_DIR")
            .unwrap_or_else(|_| panic!("缺少 D2X_RESTORE_TARGET_DIR（须不存在或为空目录）"));
        let report = restore_drill(Path::new(&backups), &name, Path::new(&target))
            .await
            .expect("恢复演练执行失败（IO/参数错误）");
        println!(
            "RESTORE_DRILL_REPORT {}",
            serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string())
        );
        assert!(report.ok, "恢复演练未通过：{:?}", report.problems);
    }

    // ---- P2-09：流式读取器（超时 / 截断 / 不超发 / 审计收尾） ----

    async fn audit_fixture(
        tag: &str,
        total: u64,
    ) -> (PathBuf, SqlitePool, i64, DownloadAuditToken, DownloadSlot) {
        let root = temp_root(tag);
        tokio::fs::create_dir_all(&root)
            .await
            .expect("创建测试目录");
        let db = crate::db::open(root.join("state.db").to_str().expect("路径为 UTF-8"))
            .await
            .expect("打开临时 SQLite");
        let row_id = audit_start(&db, "tester", "sample.db", total)
            .await
            .expect("写入下载开始审计");
        let slot = try_acquire_download_slot(usize::MAX).expect("获取下载名额");
        let token = DownloadAuditToken {
            db: db.clone(),
            row_id: Some(row_id),
            user: "tester".to_string(),
            file: "sample.db".to_string(),
            total_bytes: total,
        };
        (root, db, row_id, token, slot)
    }

    async fn wait_download_audit(db: &SqlitePool, id: i64) -> (String, i64, String) {
        for _ in 0..300 {
            let row =
                sqlx::query("SELECT result, bytes, note FROM backup_download_audit WHERE id = ?")
                    .bind(id)
                    .fetch_optional(db)
                    .await
                    .expect("查询下载审计");
            if let Some(row) = row {
                let result: String = row.get("result");
                if result != DL_STARTED {
                    return (result, row.get::<i64, _>("bytes"), row.get("note"));
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("下载审计行 {id} 未在 3s 内收尾");
    }

    /// 底层源比 metadata 承诺的多，也只送出声明字节；成功后审计为 ok。
    #[tokio::test]
    async fn guarded_reader_streams_only_declared_bytes_and_audits_ok() {
        let (root, db, row_id, token, slot) = audit_fixture("reader-ok", 10).await;
        let mut reader = GuardedDownloadReader::new(
            &b"0123456789EXTRA"[..],
            10,
            100,
            Duration::from_secs(30),
            token,
            slot,
        );
        let mut out = Vec::new();
        reader.read_to_end(&mut out).await.expect("读取应成功");
        assert_eq!(out, b"0123456789");
        drop(reader);
        let (result, bytes, note) = wait_download_audit(&db, row_id).await;
        assert_eq!(result, DL_OK);
        assert_eq!(bytes, 10);
        assert_eq!(note, "");
        db.close().await;
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 源文件读到一半就 EOF（传输中被截断/改短）：必须报错并记 stream_failed。
    #[tokio::test]
    async fn guarded_reader_flags_truncated_file_and_audits_failure() {
        let (root, db, row_id, token, slot) = audit_fixture("reader-short", 10).await;
        let mut reader = GuardedDownloadReader::new(
            &b"short"[..],
            10,
            100,
            Duration::from_secs(30),
            token,
            slot,
        );
        let mut out = Vec::new();
        let err = reader
            .read_to_end(&mut out)
            .await
            .expect_err("截断必须报错，不能静默当成功");
        assert_eq!(err.kind(), std::io::ErrorKind::UnexpectedEof);
        assert_eq!(out, b"short");
        drop(reader);
        let (result, bytes, note) = wait_download_audit(&db, row_id).await;
        assert_eq!(result, DL_STREAM_FAILED);
        assert_eq!(bytes, 5);
        assert!(note.contains("变短"), "note={note}");
        db.close().await;
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 源端一直不产出数据：总时限到了必须结束并记 timeout，不能挂住连接。
    #[tokio::test]
    async fn guarded_reader_times_out_and_audits_timeout() {
        let (root, db, row_id, token, slot) = audit_fixture("reader-timeout", 10).await;
        let (tx, rx) = tokio::io::duplex(8);
        let mut reader =
            GuardedDownloadReader::new(rx, 10, 100, Duration::from_millis(40), token, slot);
        let mut out = Vec::new();
        let err = tokio::time::timeout(Duration::from_secs(5), reader.read_to_end(&mut out))
            .await
            .expect("读取不应卡死")
            .expect_err("超时必须报错");
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(out.is_empty());
        drop(reader);
        let (result, bytes, note) = wait_download_audit(&db, row_id).await;
        assert_eq!(result, DL_TIMEOUT);
        assert_eq!(bytes, 0);
        assert!(note.contains("超时"), "note={note}");
        drop(tx);
        db.close().await;
        let _ = std::fs::remove_dir_all(&root);
    }
}
