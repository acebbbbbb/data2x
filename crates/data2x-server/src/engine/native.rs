//! 原生直连引擎：读源库 → 拼 CSV → 多路 stream load 写 Doris。
//!
//! 一个表 = 一个 reader 线程 + N 个 uploader 线程，中间用有界通道做背压。
//! 每个 chunk 一个 Doris label，重发安全（Doris 按 label 去重）。

use crate::engine::csv;
use crate::engine::doris::{stream_load, DorisTarget};
use crate::engine::source;
use crate::engine::spool::{Part, Spool};
use crate::meta::ConnCfg;
use anyhow::{anyhow, bail};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::sync_channel;
use std::sync::Arc;
use std::time::Instant;

/// uploader 线程存活计数：归零说明所有写 Doris 的线程都退出了，
/// 此时 reader 再往通道里塞数据只会永远阻塞（通道满 + 没人收），必须主动报错。
struct AliveGuard(Arc<AtomicUsize>);

impl Drop for AliveGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// 往有界通道里发数据，但**可被取消**、且上传线程全死时立即失败。
///
/// `SyncSender::send` 在通道满时会一直阻塞，若 uploader 因 stream load 失败全部退出，
/// reader 就会永远卡在 send 上——run 一直是 RUNNING、源库 gate 一直被占，
/// 其它任务全部被跳过（2026-12-08 的 VBRP 就是这样卡了 1h47m）。
fn send_cancellable<T>(
    tx: &std::sync::mpsc::SyncSender<T>,
    mut item: T,
    cancel: &AtomicBool,
    alive: &AtomicUsize,
    what: &str,
) -> anyhow::Result<()> {
    use std::sync::mpsc::TrySendError;
    loop {
        if cancel.load(Ordering::Relaxed) {
            bail!("已取消");
        }
        if alive.load(Ordering::Relaxed) == 0 {
            bail!("上传线程已全部退出（{what}），停止读取以免卡死");
        }
        match tx.try_send(item) {
            Ok(()) => return Ok(()),
            Err(TrySendError::Full(back)) => {
                item = back;
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(TrySendError::Disconnected(_)) => {
                bail!("上传线程已退出，无法发送数据");
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct Spec {
    pub run_id: i64,
    pub run_table_id: i64,
    pub src: ConnCfg,
    pub dst: DorisTarget,
    pub src_schema: String,
    pub src_table: String,
    pub dst_table: String,
    /// 源列名（顺序 = CSV 列序）
    pub src_columns: Vec<String>,
    /// 目标列名（顺序 = CSV 列序）
    pub dst_columns: Vec<String>,
    pub where_condition: Option<String>,
    /// 并发 uploader 数
    pub uploaders: usize,
    /// 每个 chunk 的目标字节数
    pub chunk_bytes: usize,
    /// 落盘缓冲目录（`None` = 旧的纯内存通道）。
    ///
    /// 目录按「任务/表」固定，不按 run 走：这样上一次崩溃剩下的 part
    /// 下一次运行能直接重放，而不是重新去 HANA 拉一遍。
    pub spool_dir: Option<std::path::PathBuf>,
    /// 并发切片（空 = 单 reader）。每个切片一条连接、一个 part 序号区间。
    pub slices: Vec<Slice>,
    /// reader 并发上限（切片多于它时只跑前面几个，剩下的留给下一轮）。
    pub readers: usize,
    /// 派生列：(目标列名, 源端表达式)。CSV 里排在 `src_columns` 之后、`dst_columns` 之尾。
    pub extra_exprs: Vec<(String, String)>,
}

/// 一个读取切片：`WHERE (predicate)` 附加在表 SQL 后面。
#[derive(Debug, Clone, Default)]
pub struct Slice {
    /// 断点续灌用的标识（已完成的切片不再重读），例如 `GJAHR=2026`
    pub label: String,
    /// SQL 条件本体（不带 WHERE），例如 `"GJAHR"='2026'`
    pub predicate: String,
}

impl Spec {
    /// 标识符加引号（HANA 双引号 / 其它反引号，内部引号翻倍）
    fn quote_ident(&self, c: &str) -> String {
        if source::is_hana(&self.src.kind) {
            format!("\"{}\"", c.replace('"', "\"\""))
        } else {
            format!("`{}`", c.replace('`', "``"))
        }
    }

    pub fn select_sql(&self) -> String {
        let mut cols = self
            .src_columns
            .iter()
            .map(|c| self.quote_ident(c))
            .collect::<Vec<_>>()
            .join(",");
        // 派生列排在最后：CSV 的列序 = src_columns 顺序 + 派生列顺序，
        // 而 dst_columns 也是「源列在前、派生列在后」，两边一一对应。
        for (name, expr) in &self.extra_exprs {
            cols.push(',');
            cols.push_str(&format!("({expr}) AS {}", self.quote_ident(name)));
        }
        let mut sql = format!(
            "SELECT {cols} FROM {}",
            if source::is_hana(&self.src.kind) {
                format!("\"{}\".\"{}\"", self.src_schema, self.src_table)
            } else {
                format!("`{}`.`{}`", self.src_schema, self.src_table)
            }
        );
        if let Some(w) = self
            .where_condition
            .as_ref()
            .filter(|w| !w.trim().is_empty())
        {
            // conf::where_clause 返回的是 “ WHERE ...”，这里只接受条件本体
            let mut cond = w.trim();
            if cond.len() >= 5 && cond[..5].eq_ignore_ascii_case("where") {
                cond = cond[5..].trim();
            }
            sql.push_str(" WHERE ");
            sql.push_str(cond);
        }
        sql
    }

    /// 在基础 SQL 后面再 AND 一个切片条件（切片并发读用）。
    ///
    /// 切片条件一定要用括号包住：WHERE 里可能已经是 `A OR B`，`AND` 的优先级
    /// 会把它变成 `A OR (B AND slice)`，读出来的行就错了。
    pub fn select_sql_sliced(&self, predicate: &str) -> String {
        let base = self.select_sql();
        let pred = predicate.trim();
        if pred.is_empty() {
            return base;
        }
        let has_where = self
            .where_condition
            .as_ref()
            .map(|w| !w.trim().is_empty())
            .unwrap_or(false);
        if has_where {
            format!("{base} AND ({pred})")
        } else {
            format!("{base} WHERE ({pred})")
        }
    }
}

#[derive(Default)]
pub struct Progress {
    pub rows_read: AtomicU64,
    pub rows_loaded: AtomicU64,
    pub bytes: AtomicU64,
    pub batches: AtomicU64,
}

impl Progress {
    pub fn snapshot(&self) -> (u64, u64, u64, u64) {
        (
            self.rows_read.load(Ordering::Relaxed),
            self.rows_loaded.load(Ordering::Relaxed),
            self.bytes.load(Ordering::Relaxed),
            self.batches.load(Ordering::Relaxed),
        )
    }
}

struct Chunk {
    seq: u64,
    body: Vec<u8>,
    rows: u64,
}

#[derive(Debug)]
pub struct Outcome {
    pub rows_read: u64,
    pub rows_loaded: u64,
    pub bytes: u64,
    pub batches: u64,
    pub secs: f64,
}

/// 同步执行一次整表同步（在 spawn_blocking 里调用）。
///
/// 有落盘目录就走「先落盘再上传」的 durable 通道，否则走原来的内存通道。
pub fn run_blocking(
    spec: &Spec,
    cancel: Arc<AtomicBool>,
    progress: Arc<Progress>,
) -> anyhow::Result<Outcome> {
    match spec.spool_dir.clone() {
        Some(dir) => run_spooled(spec, &dir, cancel, progress),
        None => run_memory(spec, cancel, progress),
    }
}

/// 内存通道：reader → 有界 channel → 多个 uploader。
///
/// 进程崩溃时这一批数据全丢（Doris 里没有，源库也不会补），
/// 这就是后来加 [`run_spooled`] 的原因；保留它是为了 `DATA2X_SPOOL=0` 时能对比/回退。
fn run_memory(
    spec: &Spec,
    cancel: Arc<AtomicBool>,
    progress: Arc<Progress>,
) -> anyhow::Result<Outcome> {
    let t0 = Instant::now();
    let sql = spec.select_sql();
    let uploaders = spec.uploaders.clamp(1, 16);
    let (tx, rx) = sync_channel::<Chunk>(uploaders * 2);
    let rx = Arc::new(std::sync::Mutex::new(rx));
    let alive = Arc::new(AtomicUsize::new(uploaders));

    // uploader 线程
    let mut handles = Vec::new();
    for tid in 0..uploaders {
        let rx = rx.clone();
        let alive_u = alive.clone();
        let spec_dst = spec.dst.clone();
        let table = spec.dst_table.clone();
        // 线程里要用，先克隆出来（spec 的借用活不到线程里）
        let dst_cols = spec.dst_columns.clone();
        let base_label = label_base(spec);
        let cancel_u = cancel.clone();
        let prog_u = progress.clone();
        handles.push(std::thread::spawn(move || -> anyhow::Result<()> {
            let _alive = AliveGuard(alive_u);
            let mut be_hint: Option<(String, u16)> = None;
            loop {
                let chunk = {
                    let guard = lock_poisoned_ok(&rx);
                    guard.recv()
                };
                let Ok(chunk) = chunk else { break };
                if cancel_u.load(Ordering::Relaxed) {
                    break;
                }
                let label = format!("{base_label}_{}_{}", tid, chunk.seq);
                match stream_load(
                    &spec_dst,
                    &table,
                    &label,
                    &dst_cols,
                    &chunk.body,
                    &mut be_hint,
                ) {
                    Ok(o) => {
                        prog_u.rows_loaded.fetch_add(
                            if o.rows == 0 { chunk.rows } else { o.rows },
                            Ordering::Relaxed,
                        );
                        prog_u.bytes.fetch_add(o.bytes, Ordering::Relaxed);
                        prog_u.batches.fetch_add(1, Ordering::Relaxed);
                    }
                    Err(e) => {
                        cancel_u.store(true, Ordering::Relaxed);
                        bail!(
                            "写入 Doris 失败（{} 行，label {label}）：{}",
                            chunk.rows,
                            e.message
                        );
                    }
                }
            }
            Ok(())
        }));
    }

    // reader（当前线程）
    let mut body: Vec<u8> = Vec::with_capacity(spec.chunk_bytes + 64 * 1024);
    let mut rows_in_chunk: u64 = 0;
    let mut seq: u64 = 0;
    let chunk_bytes = spec.chunk_bytes.max(256 * 1024);
    let kind_is_hana = source::is_hana(&spec.src.kind);
    let per_row_limit = 4 * 1024 * 1024; // 单行超过 4MB 直接发

    let flush =
        |body: &mut Vec<u8>, rows_in_chunk: &mut u64, seq: &mut u64| -> anyhow::Result<()> {
            if *rows_in_chunk == 0 {
                return Ok(());
            }
            let chunk = Chunk {
                seq: *seq,
                body: std::mem::take(body),
                rows: *rows_in_chunk,
            };
            *seq += 1;
            *rows_in_chunk = 0;
            send_cancellable(&tx, chunk, &cancel, &alive, "内存通道")?;
            Ok(())
        };

    let read_res = if kind_is_hana {
        source::stream_hana(&spec.src, &sql, |cells| {
            if cancel.load(Ordering::Relaxed) {
                bail!("已取消");
            }
            let before = body.len();
            for (i, v) in cells.iter().enumerate() {
                source::hana_cell(&mut body, v, i == 0);
            }
            csv::end_row(&mut body);
            rows_in_chunk += 1;
            progress.rows_read.fetch_add(1, Ordering::Relaxed);
            let grew = body.len() - before;
            if body.len() >= chunk_bytes || grew > per_row_limit {
                flush(&mut body, &mut rows_in_chunk, &mut seq)?;
            }
            Ok(())
        })
    } else {
        source::stream_mysql(&spec.src, &sql, |vals, bins| {
            if cancel.load(Ordering::Relaxed) {
                bail!("已取消");
            }
            let before = body.len();
            for (i, v) in vals.iter().enumerate() {
                let kind = bins.get(i).copied().unwrap_or(source::CellKind::Text);
                source::mysql_cell(&mut body, v, kind, i == 0);
            }
            csv::end_row(&mut body);
            rows_in_chunk += 1;
            progress.rows_read.fetch_add(1, Ordering::Relaxed);
            let grew = body.len() - before;
            if body.len() >= chunk_bytes || grew > per_row_limit {
                flush(&mut body, &mut rows_in_chunk, &mut seq)?;
            }
            Ok(())
        })
    };
    // 收尾：把最后一个 chunk 发出去（读失败也要发完已读的）
    let _ = flush(&mut body, &mut rows_in_chunk, &mut seq);
    drop(tx);

    // 上传失败时上传线程会把 cancel 置 true，读端随即报「已取消」——那是结果，不是原因。
    // 所以上传线程的错误优先取，否则用户永远只看到「已取消」，看不到 Doris 到底说了什么。
    let mut reader_err = read_res.err();
    let mut up_err: Option<anyhow::Error> = None;
    for h in handles {
        match h.join() {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                if up_err.is_none() {
                    up_err = Some(e);
                }
            }
            Err(_) => {
                if up_err.is_none() {
                    up_err = Some(anyhow!("上传线程崩溃"));
                }
            }
        }
    }
    if let Some(e) = up_err.or_else(|| reader_err.take()) {
        return Err(e);
    }

    let (rows_read, rows_loaded, bytes, batches) = progress.snapshot();
    let out = Outcome {
        rows_read,
        rows_loaded,
        bytes,
        batches,
        secs: t0.elapsed().as_secs_f64(),
    };
    if rows_loaded != rows_read {
        tracing::warn!(
            "原生同步行数不一致：读 {} / 写 {}（目标表 Unique Key 去重会造成差异）",
            rows_read,
            rows_loaded
        );
    }
    Ok(out)
}

/// 落盘通道：reader 线程把 CSV 分片先写进 spool 目录（fsync + 原子 rename），
/// uploader 线程再读文件 stream load 进 Doris，成功后 ack 删除。
///
/// 为什么值得多这一层：
/// 1. 进程崩溃/重启时「已从 HANA 读到、还没写进 Doris」的数据不会丢——part 还在盘上，
///    下次运行先重放（Doris 侧 UNIQUE 模型 + label，重复写是幂等的）；
/// 2. 多 reader 切片并发时每个 reader 各写自己的 part，写入侧只有一条队列，
///    对同一张目标表仍然是串行写（Doris 侧不会互相抢锁）；
/// 3. Doris 临时不可用时 uploader 退避重试，而不是把整次运行判死。
/// 落盘目录的「同步定义签名」：编码格式 + 源表 + 目标表 + 目标列 + 源 SQL。
///
/// 只用来判断盘上的分片还能不能接着用，不做任何安全用途，FNV-1a 够用（不引第三方哈希库）。
fn spool_sig(spec: &Spec) -> String {
    // 分片正文的编码规则变了就 bump：v1 是「数值/日期也 hex 编码」的老规则。
    let sql = spec.select_sql();
    let cols = spec.dst_columns.join(",");
    let mut s = String::with_capacity(256);
    s.push_str("fmt=2");
    for part in [
        spec.src.kind.as_str(),
        spec.src_schema.as_str(),
        spec.src_table.as_str(),
        spec.dst_table.as_str(),
        cols.as_str(),
        sql.as_str(),
    ] {
        s.push('|');
        s.push_str(part);
    }
    format!("{:016x}", fnv1a(s.as_bytes()))
}

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// Doris 报的是不是「这批数据本身不合格」。
///
/// 这一类错误重试多少次都是同一个结果，只会把失败拖长 60 多秒、还把真正的错误盖成「已取消」。
/// 剩下的（连接失败、超时、tablet 迁移、内存不足……）仍然按原来的策略退避重试。
fn load_error_retryable(msg: &str) -> bool {
    const FATAL: [&str; 8] = [
        "DATA_QUALITY_ERROR",
        "too many filtered rows",
        "Column count doesn't match",
        "Unknown column",
        "does not exist",
        "Access denied",
        "must be not null",
        "Label already exists",
    ];
    !FATAL.iter().any(|f| msg.contains(f))
}

fn run_spooled(
    spec: &Spec,
    dir: &std::path::Path,
    cancel: Arc<AtomicBool>,
    progress: Arc<Progress>,
) -> anyhow::Result<Outcome> {
    use crate::engine::spool::Spool;
    use std::sync::atomic::{AtomicU64, Ordering as O};
    use std::sync::mpsc::sync_channel;

    let t0 = Instant::now();
    // 盘上的旧分片只有在「本次同步定义和上次一致」时才可信，否则一律丢弃重读。
    let sig = spool_sig(spec);
    let spool = Arc::new(match Spool::open_for(dir, &sig) {
        Ok((sp, dropped)) => {
            if dropped > 0 {
                tracing::warn!(
                    dst = %spec.dst_table,
                    dropped,
                    "落盘目录里的旧分片与本次同步定义不一致（改过字段/WHERE/编码或来自旧版本），已丢弃并从头读取"
                );
            }
            sp
        }
        Err(e) => return Err(anyhow!("创建落盘目录 {} 失败：{e}", dir.display())),
    });
    let uploaders = spec.uploaders.clamp(1, 16);
    let (tx, rx) = sync_channel::<Part>(uploaders * 2);
    let rx = Arc::new(std::sync::Mutex::new(rx));
    let label_base = format!("d2x_{}_{}", spec.run_table_id, spec.run_id);
    let alive = Arc::new(AtomicUsize::new(uploaders));

    // ---- uploader 线程 ----
    let mut up_handles = Vec::new();
    for _ in 0..uploaders {
        let rx = rx.clone();
        let alive_u = alive.clone();
        let dst = spec.dst.clone();
        let table = spec.dst_table.clone();
        let dst_cols = spec.dst_columns.clone();
        let lb = label_base.clone();
        let cancel_u = cancel.clone();
        let prog_u = progress.clone();
        let spool_u = spool.clone();
        up_handles.push(std::thread::spawn(move || -> anyhow::Result<()> {
            let _alive = AliveGuard(alive_u);
            let mut be_hint: Option<(String, u16)> = None;
            loop {
                let part = {
                    let guard = lock_poisoned_ok(&rx);
                    guard.recv()
                };
                let Ok(part) = part else { break };
                if cancel_u.load(O::Relaxed) {
                    break;
                }
                let body = std::fs::read(&part.path)
                    .map_err(|e| anyhow!("读落盘分片失败 {}：{e}", part.path.display()))?;
                let label = format!("{lb}_p{}", part.seq);
                let mut last: Option<String> = None;
                let mut done = false;
                let mut delay = 2u64;
                // stream_load 内部已经重试 3 次；这里再包一层是为了熬过 Doris 重启/扩容。
                for _ in 0..5 {
                    match stream_load(&dst, &table, &label, &dst_cols, &body, &mut be_hint) {
                        Ok(o) => {
                            prog_u.rows_loaded.fetch_add(
                                if o.rows == 0 { part.rows } else { o.rows },
                                O::Relaxed,
                            );
                            prog_u.bytes.fetch_add(o.bytes, O::Relaxed);
                            prog_u.batches.fetch_add(1, O::Relaxed);
                            done = true;
                            break;
                        }
                        Err(e) => {
                            let msg = e.message;
                            // 数据本身不合格（strict 模式下的一行脏数据、列数不匹配……）重试
                            // 多少次都是同一个结果：立刻报出来，别让用户等 60 多秒还看不到原因。
                            let retryable = load_error_retryable(&msg);
                            last = Some(msg);
                            if !retryable {
                                break;
                            }
                            // 退避期间数据安全地躺在盘上，进程被杀也不丢。
                            let mut waited = 0u64;
                            while waited < delay * 1000 {
                                if cancel_u.load(O::Relaxed) {
                                    break;
                                }
                                std::thread::sleep(std::time::Duration::from_millis(100));
                                waited += 100;
                            }
                            delay = (delay * 2).min(30);
                        }
                    }
                }
                if !done {
                    cancel_u.store(true, O::Relaxed);
                    bail!(
                        "写入 Doris 失败（{} 行，label {label}{}）：{}",
                        part.rows,
                        if part.replayed {
                            "，重放的是上次运行留在盘上的旧分片"
                        } else {
                            ""
                        },
                        last.unwrap_or_else(|| "未知错误".into())
                    );
                }
                spool_u.ack(part.seq)?;
            }
            Ok(())
        }));
    }

    // ---- 上次崩溃留下的分片先重放 ----
    let pending = spool.pending().unwrap_or_default();
    if !pending.is_empty() {
        tracing::info!(
            "[{}] 重放上次残留的 {} 个落盘分片",
            spec.dst_table,
            pending.len()
        );
    }
    // 这里**不能**用 `?` 直接返回：通道可能被正在退避重试的 uploader 堵满，等它把 cancel
    // 置上时这边收到的是「已取消」，直接返回就把真正的 Doris 报错吞掉了（2026-12-11 的 run
    // 7297 就是这样把 DATA_QUALITY_ERROR 显示成「已取消」的）。先记下来，收尾时按
    // 「上传错误 > 重放错误 > 读取错误」的优先级报。
    let mut replay_err: Option<anyhow::Error> = None;
    for part in pending {
        if let Err(e) = send_cancellable(&tx, part, &cancel, &alive, "落盘分片重放") {
            replay_err = Some(e);
            break;
        }
    }

    // ---- 切片队列：已完成的切片跳过（断点续灌）----
    let done = spool.slices_done();
    let use_slices = !spec.slices.is_empty();
    let mut todo: Vec<Slice> = if replay_err.is_some() {
        // 重放已经失败：这一轮不再读源库，读出来也发不出去，只会白扫一遍大表。
        Vec::new()
    } else if use_slices {
        spec.slices
            .iter()
            .filter(|s| !done.contains(&s.label))
            .cloned()
            .collect()
    } else {
        vec![Slice::default()]
    };
    if use_slices && todo.is_empty() && replay_err.is_none() {
        tracing::info!("[{}] 所有切片此前已完成，只做落盘分片重放", spec.dst_table);
    }
    let readers = spec.readers.clamp(1, 8);
    let queue = Arc::new(std::sync::Mutex::new(
        todo.drain(..).rev().collect::<Vec<_>>(),
    ));
    let seq = Arc::new(AtomicU64::new(spool.next_seq()));

    // ---- reader 线程（从队列取切片，每条连接一个切片）----
    let mut rd_handles = Vec::new();
    for _ in 0..readers {
        let spec_t = spec.clone();
        let spool_r = spool.clone();
        let tx_r = tx.clone();
        let seq_r = seq.clone();
        let queue_r = queue.clone();
        let cancel_r = cancel.clone();
        let prog_r = progress.clone();
        let alive_r = alive.clone();
        rd_handles.push(std::thread::spawn(move || -> anyhow::Result<()> {
            let is_hana = source::is_hana(&spec_t.src.kind);
            let chunk_bytes = spec_t.chunk_bytes.max(256 * 1024);
            // 单行超过 4MB 直接发，否则一个超大行会把 chunk 撑爆内存
            let per_row_limit = 4 * 1024 * 1024;
            loop {
                let sl = {
                    let mut g = lock_poisoned_ok(&queue_r);
                    g.pop()
                };
                let Some(sl) = sl else { break };
                if cancel_r.load(O::Relaxed) {
                    bail!("已取消");
                }
                let sql = spec_t.select_sql_sliced(&sl.predicate);
                let mut body: Vec<u8> = Vec::with_capacity(chunk_bytes + 64 * 1024);
                let mut rows_in: u64 = 0;
                let res = if is_hana {
                    source::stream_hana(&spec_t.src, &sql, |cells| {
                        if cancel_r.load(O::Relaxed) {
                            bail!("已取消");
                        }
                        let before = body.len();
                        for (i, v) in cells.iter().enumerate() {
                            source::hana_cell(&mut body, v, i == 0);
                        }
                        csv::end_row(&mut body);
                        rows_in += 1;
                        prog_r.rows_read.fetch_add(1, O::Relaxed);
                        let grew = body.len() - before;
                        if body.len() >= chunk_bytes || grew > per_row_limit {
                            flush_part(
                                &spool_r,
                                &seq_r,
                                &tx_r,
                                &mut body,
                                &mut rows_in,
                                &cancel_r,
                                &alive_r,
                            )?;
                        }
                        Ok(())
                    })
                } else {
                    source::stream_mysql(&spec_t.src, &sql, |vals, bins| {
                        if cancel_r.load(O::Relaxed) {
                            bail!("已取消");
                        }
                        let before = body.len();
                        for (i, v) in vals.iter().enumerate() {
                            let kind = bins.get(i).copied().unwrap_or(source::CellKind::Text);
                            source::mysql_cell(&mut body, v, kind, i == 0);
                        }
                        csv::end_row(&mut body);
                        rows_in += 1;
                        prog_r.rows_read.fetch_add(1, O::Relaxed);
                        let grew = body.len() - before;
                        if body.len() >= chunk_bytes || grew > per_row_limit {
                            flush_part(
                                &spool_r,
                                &seq_r,
                                &tx_r,
                                &mut body,
                                &mut rows_in,
                                &cancel_r,
                                &alive_r,
                            )?;
                        }
                        Ok(())
                    })
                };
                res?;
                flush_part(
                    &spool_r,
                    &seq_r,
                    &tx_r,
                    &mut body,
                    &mut rows_in,
                    &cancel_r,
                    &alive_r,
                )?;
                if use_slices && !sl.label.is_empty() {
                    spool_r.mark_slice_done(&sl.label)?;
                }
            }
            Ok(())
        }));
    }
    drop(tx);

    // ---- 收尾：reader 的错误先收，uploader 的错误优先报（和内存通道同样的理由）----
    let mut reader_err: Option<anyhow::Error> = None;
    for h in rd_handles {
        match h.join() {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                if reader_err.is_none() {
                    reader_err = Some(e);
                }
            }
            Err(_) => {
                if reader_err.is_none() {
                    reader_err = Some(anyhow!("读取线程崩溃"));
                }
            }
        }
    }
    let mut up_err: Option<anyhow::Error> = None;
    for h in up_handles {
        match h.join() {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                if up_err.is_none() {
                    up_err = Some(e);
                }
            }
            Err(_) => {
                if up_err.is_none() {
                    up_err = Some(anyhow!("上传线程崩溃"));
                }
            }
        }
    }
    if let Some(e) = up_err.or(replay_err).or_else(|| reader_err.take()) {
        // 失败时**不**清理 spool：留到下次重放，这正是落盘的意义。
        return Err(e);
    }

    let (rows_read, rows_loaded, bytes, batches) = progress.snapshot();
    let out = Outcome {
        rows_read,
        rows_loaded,
        bytes,
        batches,
        secs: t0.elapsed().as_secs_f64(),
    };
    if rows_loaded != rows_read {
        tracing::warn!(
            "落盘通道行数不一致：读 {} / 写 {}（目标表 Unique Key 去重或分片重放会造成差异）",
            rows_read,
            rows_loaded
        );
    }
    // 整表同步完整成功才删目录；否则下一轮还要靠它续灌。
    let _ = spool.cleanup();
    Ok(out)
}

/// 把一个 chunk 落盘并投递给 uploader。
///
/// 背压有两层：`sync_channel` 的容量（内存里最多攒这么多分片）和盘上高水位
/// （Doris 慢/挂掉时 part 会堆积，超过 `DATA2X_SPOOL_MAX_MB` 就让 reader 等着）。
fn flush_part(
    spool: &Spool,
    seq: &std::sync::atomic::AtomicU64,
    tx: &std::sync::mpsc::SyncSender<Part>,
    body: &mut Vec<u8>,
    rows: &mut u64,
    cancel: &AtomicBool,
    alive: &AtomicUsize,
) -> anyhow::Result<()> {
    use std::sync::atomic::Ordering as O;
    if *rows == 0 {
        return Ok(());
    }
    let max = spool_max_bytes();
    while spool.bytes_on_disk() > max {
        if cancel.load(O::Relaxed) {
            bail!("已取消");
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    let s = seq.fetch_add(1, O::Relaxed);
    let part = spool.put(s, body, *rows)?;
    *rows = 0;
    body.clear();
    send_cancellable(tx, part, cancel, alive, "落盘分片上传")?;
    Ok(())
}

/// 盘上未上传数据的软上限，默认 4 GB。
fn spool_max_bytes() -> u64 {
    std::env::var("DATA2X_SPOOL_MAX_MB")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|m| m.saturating_mul(1024 * 1024))
        .unwrap_or(4 * 1024 * 1024 * 1024)
}

/// std::sync::Mutex 的「锁中毒」（持锁线程 panic）不该让整条同步链跟着挂。
/// 这里保护的只是一个 mpsc Receiver / 一个错误字符串，不清半个状态，
/// 所以中毒后取回内部值继续用是安全的。
fn lock_poisoned_ok<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 一个在跑的原生任务句柄（key = run_table.id）
#[derive(Clone)]
pub struct Handle {
    pub key: i64,
    /// 属于哪一次运行：`done(run_id)` 按它找句柄
    pub run_id: i64,
    /// 建立时刻：prune 用它做宽限，避免把「刚跑完、还没被自己的 run 取走」的句柄删掉
    pub started: std::time::Instant,
    pub cancel: Arc<AtomicBool>,
    pub progress: Arc<Progress>,
    pub done: Arc<AtomicBool>,
    pub err: Arc<std::sync::Mutex<Option<String>>>,
}

impl Handle {
    pub fn status(&self) -> (bool, Option<String>, (u64, u64, u64, u64)) {
        (
            self.done.load(Ordering::SeqCst),
            lock_poisoned_ok(&self.err).clone(),
            self.progress.snapshot(),
        )
    }
}

/// 进程内的原生任务表：runner 用它提交 / 查询 / 停止
#[derive(Default)]
pub struct Hub {
    tasks: tokio::sync::Mutex<std::collections::HashMap<i64, Handle>>,
}

impl Hub {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn start(&self, spec: Spec) -> Handle {
        let key = spec.run_table_id;
        let cancel = Arc::new(AtomicBool::new(false));
        let progress = Arc::new(Progress::default());
        let done = Arc::new(AtomicBool::new(false));
        let err: Arc<std::sync::Mutex<Option<String>>> = Arc::new(std::sync::Mutex::new(None));
        let h = Handle {
            key,
            run_id: spec.run_id,
            started: std::time::Instant::now(),
            cancel: cancel.clone(),
            progress: progress.clone(),
            done: done.clone(),
            err: err.clone(),
        };
        self.tasks.lock().await.insert(key, h.clone());
        let spec2 = spec.clone();
        tokio::task::spawn_blocking(move || {
            match run_blocking(&spec2, cancel, progress) {
                Ok(_) => {}
                Err(e) => {
                    *(lock_poisoned_ok(&err)) = Some(format!("{e:#}"));
                }
            }
            done.store(true, Ordering::SeqCst);
        });
        h
    }

    pub async fn get(&self, key: i64) -> Option<Handle> {
        self.tasks.lock().await.get(&key).cloned()
    }

    pub async fn cancel(&self, key: i64) {
        if let Some(h) = self.tasks.lock().await.get(&key) {
            h.cancel.store(true, Ordering::SeqCst);
        }
    }

    pub async fn remove(&self, key: i64) {
        self.tasks.lock().await.remove(&key);
    }

    /// 这次运行已经把所有表都写完了，句柄上的 done 置位。
    ///
    /// 引擎在清 `running` 标记**之前**调它：外部（界面、脚本）就算在
    /// `run` 状态翻成 SUCCEEDED 的那一瞬间再触发同一条运行，也一定不会
    /// 撞上「任务句柄丢失」。丢句柄那条路虽然可用，但会平白多一次建表/建连。
    pub async fn done(&self, run_id: i64) {
        let mut g = self.tasks.lock().await;
        for h in g.values_mut() {
            if h.run_id == run_id {
                h.done.store(true, Ordering::SeqCst);
            }
        }
    }

    /// 清掉已结束的句柄，避免长期驻留。
    ///
    /// 宽限期不是可有可无的：一个任务跑完后，句柄要等「它自己的那次 run」下一次轮询
    /// 才会被取走；而别的 run 结束时也会调 prune。曾经这里无条件删掉所有 done 句柄，
    /// 于是并发跑的另一个 run 会看到「任务句柄丢失（服务可能重启过）」，
    /// 被判失败后走重试，重试又用未渲染的 WHERE —— 实测表现为 HANA
    /// `cannot use parameter variable: YESTERDAY`（2026-11-15 那 5 次失败）。
    pub async fn prune(&self) {
        let mut g = self.tasks.lock().await;
        g.retain(|_, h| {
            !(h.done.load(Ordering::SeqCst)
                && h.started.elapsed() > std::time::Duration::from_secs(900))
        });
    }
}

/// 每次运行的 label 前缀必须唯一，否则 Doris 会把重复 label 的批次当成已提交而静默丢弃。
fn label_base(spec: &Spec) -> String {
    format!(
        "d2x_{}_{}_{}",
        spec.run_table_id,
        spec.run_id,
        chrono::Utc::now().timestamp_millis()
    )
}

/// 是否启用落盘缓冲：默认开（断点续灌就是这个能力），`DATA2X_SPOOL=0` 回退到内存通道。
pub fn spool_enabled() -> bool {
    match std::env::var("DATA2X_SPOOL")
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
    {
        Some(v) => !matches!(v.as_str(), "0" | "false" | "off" | "no"),
        None => true,
    }
}

/// 单表 reader 并发数。切片数多于它时，reader 线程轮流从队列里取切片。
pub fn readers() -> usize {
    std::env::var("DATA2X_READERS")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(4)
        .clamp(1, 8)
}

/// 落盘根目录：`DATA2X_SPOOL_DIR` → `<DATA2X_DB 所在目录>/spool` → `<cwd>/data/spool`。
pub fn spool_root() -> std::path::PathBuf {
    if let Ok(p) = std::env::var("DATA2X_SPOOL_DIR") {
        if !p.trim().is_empty() {
            return std::path::PathBuf::from(p);
        }
    }
    let base = match std::env::var("DATA2X_DB")
        .ok()
        .filter(|p| !p.trim().is_empty())
    {
        Some(p) => std::path::Path::new(&p)
            .parent()
            .map(|d| d.to_path_buf())
            .unwrap_or_else(|| std::path::PathBuf::from(".")),
        None => std::env::current_dir()
            .unwrap_or_else(|_| std::path::PathBuf::from("."))
            .join("data"),
    };
    base.join("spool")
}

/// 落盘目录名里只留可移植字符（Windows 上 `:` `/` 都是非法字符）。
pub fn spool_key(src_schema: &str, src_table: &str, dst_db: &str, dst_table: &str) -> String {
    let clean = |s: &str| -> String {
        s.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    };
    format!(
        "{}_{}__{}_{}",
        clean(src_schema),
        clean(src_table),
        clean(dst_db),
        clean(dst_table)
    )
}

/// 某张表的落盘目录：不含 run_id，所以崩溃后下一轮还能找到上一轮的 part。
pub fn spool_dir_for(
    src_schema: &str,
    src_table: &str,
    dst_db: &str,
    dst_table: &str,
) -> Option<std::path::PathBuf> {
    if !spool_enabled() {
        return None;
    }
    Some(spool_root().join(spool_key(src_schema, src_table, dst_db, dst_table)))
}

/// 这个落盘目录里有没有「上次没做完」的痕迹：未 ack 的分片，或已完成的切片标记。
///
/// 用来判断能不能在开跑前 TRUNCATE 目标表：断点续灌依赖「上一轮已经写进 Doris 的行」，
/// 清空会把那些行抹掉，重放又只重放没 ack 的 part，结果就是少一截数据。
pub fn spool_has_state(dir: &std::path::Path) -> bool {
    let Ok(sp) = Spool::open(dir) else {
        return false;
    };
    sp.pending().map(|p| !p.is_empty()).unwrap_or(false) || sp.slices_done_len() > 0
}

/// 批量导入的默认参数：单表 4 路、8MB 一块。
/// `DATA2X_UPLOADERS=1..16` 可以强制指定写入并发（调参 / 压测用）。
pub fn default_uploaders(parallelism: i32) -> usize {
    if let Ok(v) = std::env::var("DATA2X_UPLOADERS") {
        if let Ok(n) = v.trim().parse::<usize>() {
            return n.clamp(1, 16);
        }
    }
    // 用户显式设了就尊重：原来的 .max(4) 会把「只要1路」的任务强制拉到 4 路
    (parallelism.max(1) as usize).clamp(1, 8)
}

pub fn default_chunk_bytes() -> usize {
    if let Ok(v) = std::env::var("DATA2X_CHUNK_MB") {
        if let Ok(n) = v.trim().parse::<usize>() {
            return n.clamp(1, 256) * 1024 * 1024;
        }
    }
    8 * 1024 * 1024
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(where_condition: Option<&str>) -> Spec {
        Spec {
            run_id: 1,
            run_table_id: 2,
            src: ConnCfg {
                kind: "hana".into(),
                host: "h".into(),
                port: 3,
                database: None,
                username: "u".into(),
                password: "p".into(),
                options: None,
            },
            dst: DorisTarget {
                host: "d".into(),
                port: 8030,
                user: "u".into(),
                password: "p".into(),
                db: "db".into(),
            },
            src_schema: "S".into(),
            src_table: "T".into(),
            dst_table: "t".into(),
            src_columns: vec!["A".into()],
            dst_columns: vec!["A".into()],
            where_condition: where_condition.map(|s| s.to_string()),
            uploaders: 1,
            chunk_bytes: 1024,
            spool_dir: None,
            slices: Vec::new(),
            readers: 1,
            extra_exprs: Vec::new(),
        }
    }

    /// 切片条件必须带括号：基础 WHERE 是 `A OR B` 时，
    /// 直接拼 `AND slice` 会变成 `A OR (B AND slice)`，行就串了。
    #[test]
    fn sliced_sql_wraps_predicate() {
        let s = spec(Some("WHERE \"A\"='1' OR \"B\"='2'"));
        let sql = s.select_sql_sliced("\"GJAHR\"='2026'");
        assert!(sql.ends_with("AND (\"GJAHR\"='2026')"), "{sql}");
        assert!(sql.contains("OR \"B\"='2'"), "{sql}");
    }

    /// 原来没有 WHERE 时要补一个，不能拼出 `... FROM "S"."T" AND (...)`。
    #[test]
    fn sliced_sql_adds_where_when_missing() {
        let s = spec(None);
        let sql = s.select_sql_sliced("\"GJAHR\"='2026'");
        assert!(sql.ends_with("WHERE (\"GJAHR\"='2026')"), "{sql}");
    }

    /// 派生列追加在源列之后，并且用目标列名当别名：
    /// CSV 的列序是「源列 + 派生列」，Doris 的列清单也是这个顺序。
    #[test]
    fn extra_columns_are_appended_after_source_columns() {
        let mut s = spec(None);
        s.extra_exprs = vec![("GJAHR".into(), "SUBSTR(ERDAT,1,4)".into())];
        let sql = s.select_sql();
        assert!(
            sql.contains(r#",(SUBSTR(ERDAT,1,4)) AS "GJAHR" FROM "S"."T""#),
            "{sql}"
        );
    }

    /// 空切片条件等于不切片，SQL 必须原样返回（否则会多出一对空括号）。
    #[test]
    fn empty_slice_keeps_sql_unchanged() {
        let s = spec(Some("WHERE \"A\"='1'"));
        assert_eq!(s.select_sql_sliced("  "), s.select_sql());
    }

    /// 上传线程全部退出后，reader 不能永远卡在通道上——必须立刻报错退出。
    #[test]
    fn send_aborts_when_all_uploaders_died() {
        let (tx, _rx) = std::sync::mpsc::sync_channel::<u8>(1);
        tx.try_send(1).ok(); // 先把通道塞满
        let alive = std::sync::atomic::AtomicUsize::new(0);
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let t0 = std::time::Instant::now();
        let err = send_cancellable(&tx, 2u8, &cancel, &alive, "测试").unwrap_err();
        assert!(format!("{err}").contains("上传线程已全部退出"), "{err}");
        assert!(t0.elapsed().as_secs() < 2, "不能在满通道上干等");
    }

    /// 取消标志置位后，send 也要尽快返回（人工停止要能真正停下来）。
    #[test]
    fn send_aborts_on_cancel() {
        let (tx, _rx) = std::sync::mpsc::sync_channel::<u8>(1);
        tx.try_send(1).ok();
        let alive = std::sync::atomic::AtomicUsize::new(1);
        let cancel = std::sync::atomic::AtomicBool::new(true);
        let err = send_cancellable(&tx, 2u8, &cancel, &alive, "测试").unwrap_err();
        assert!(format!("{err}").contains("已取消"), "{err}");
    }

    /// 有接收方且通道有空位时正常发送。
    #[test]
    fn send_succeeds_with_live_receiver() {
        let (tx, rx) = std::sync::mpsc::sync_channel::<u8>(2);
        let alive = std::sync::atomic::AtomicUsize::new(1);
        let cancel = std::sync::atomic::AtomicBool::new(false);
        send_cancellable(&tx, 7u8, &cancel, &alive, "测试").unwrap();
        assert_eq!(rx.recv().unwrap(), 7);
    }

    /// Doris 判定数据本身不合格时，重试只会把失败拖长 60 多秒，必须立刻放弃。
    #[test]
    fn load_error_classifies_data_quality_as_fatal() {
        let real = "[DATA_QUALITY_ERROR]Encountered unqualified data, stop processing";
        assert!(!load_error_retryable(real));
        assert!(!load_error_retryable(
            "too many filtered rows. Filtered 12000 rows"
        ));
        assert!(!load_error_retryable(
            "Column count doesn't match. columns: 3, values: 2"
        ));
        assert!(!load_error_retryable("Unknown column 'FOO' in table"));
    }

    /// 连接、超时、tablet 迁移这类问题换一次就可能好，仍要退避重试。
    #[test]
    fn load_error_keeps_transient_failures_retryable() {
        assert!(load_error_retryable("connect timeout after 30s"));
        assert!(load_error_retryable(
            "tablet 12345 is under migration, try later"
        ));
        assert!(load_error_retryable("[-235]Failed to commit"));
    }

    /// 签名要把「影响分片内容」的每一项都覆盖到：任一变化都必须换签名，否则旧分片会被误用。
    #[test]
    fn spool_sig_changes_with_projection_and_filter() {
        let base = spec(None);
        let sig = spool_sig(&base);
        assert_eq!(sig, spool_sig(&base), "同一定义必须稳定");

        let mut cols = spec(None);
        cols.dst_columns = vec!["A".into(), "B".into()];
        assert_ne!(sig, spool_sig(&cols), "换目标列必须换签名");

        let filtered = spec(Some("WHERE 1=1"));
        assert_ne!(sig, spool_sig(&filtered), "换 WHERE 必须换签名");

        let mut other = spec(None);
        other.dst_table = "t2".into();
        assert_ne!(sig, spool_sig(&other), "换目标表必须换签名");
    }
}
