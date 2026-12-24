//! 落盘缓冲（spool）：在「读源库」和「写 Doris」之间垫一层磁盘分片。
//!
//! 为什么需要它：
//! - Doris 挂掉/进程被 kill 时，已经读出来的数据还在磁盘上，重启后可以接着上传，
//!   不用回头重扫源库大表（源库那边一次全表扫描的代价才是真贵的）；
//! - 读得快、写得慢的峰值由磁盘吸收，`bytes_on_disk` 给上游当背压信号，
//!   不再依赖 mpsc 的内存队列（进程崩了内存队列里的数据直接蒸发）；
//! - 大表按切片并发时，每个 reader 各写自己的分片文件，彼此没有共享状态。
//!
//! 目录里的文件协议（seq 一律 12 位十进制补零，所以文件名字典序 == seq 数值序）：
//! - `p{seq:012}.tmp`  正在写、还没 sync+rename 的半成品，**不是**可上传数据
//! - `p{seq:012}.csv`  已落盘的分片正文，它存在本身就代表「这批数据完整、可以上传」
//! - `p{seq:012}.json` 分片元数据 `{"rows":N,"bytes":M}`，断点续灌算进度用
//! - `slices.done`     已整体落盘的切片名，一行一个，只追加不改写
//!
//! 并发模型：不维护内存索引、不拿全局锁，**目录本身是唯一真相**。
//! 多个线程同时 put 不同 seq 写的是不同文件；pending/ack 与 put 竞争最坏就是某次扫描
//! 少看到一个分片，下一轮扫描会补上（pending 是幂等的）。而内存索引一旦要跟磁盘同步，
//! 每个操作都得加锁，还多了一个「索引和磁盘不一致」的故障模式，不划算。
//!
//! `next_seq` 只用于启动时由调度方一次性分配 seq 区间，不能拿来运行时并发分配：
//! 它不是原子计数器，两个线程同时调会拿到同一个值。

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

// 扩展名统一带前导点，这样 `p{seq:012}{ext}` 就是完整文件名，解析时也直接 strip_suffix。
const CSV_EXT: &str = ".csv";
const JSON_EXT: &str = ".json";
const TMP_EXT: &str = ".tmp";
const SLICES_DONE: &str = "slices.done";
const SEQ_HIGH_WATER: &str = "seq.high-water";
/// 本轮源端读取已全部成功结束。只有看到这个标记，恢复时才允许跳过重读；
/// 半途崩溃（哪怕已经有部分分片 ack）必须从空表重新开始，避免重复写入。
const READ_COMPLETE: &str = "read.complete";
// 同步定义签名：残留分片还能不能接着用，全看这一行。
const SIG_FILE: &str = ".sig";

/// 盘上的分片为什么不能继续用（DATA-01）。只在确实发现旧的/不可信状态时返回 Some。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpoolResetReason {
    /// 目录里没有 `.sig`，但残留了分片（老版本目录）：无法证明与本次定义一致。
    MissingSignature,
    /// `.sig` 不是当前格式（旧 FNV 指纹、`fmt=2|...`、未知版本或截断内容）。
    LegacySignature,
    /// `.sig` 是当前格式，但与本次同步定义不同（换连接/端点/库表/字段/WHERE/派生列/编码版本）。
    SignatureChanged,
}

/// `open_for` 的结果：丢弃了多少旧分片，以及（如果有）原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SpoolOpen {
    pub dropped: usize,
    pub reason: Option<SpoolResetReason>,
}

/// 当前签名格式：`v2:sha256:<64 位 hex>`（DATA-01）。旧格式一律不可信。
fn is_current_sig(s: &str) -> bool {
    match s.trim().strip_prefix("v2:sha256:") {
        Some(h) => h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()),
        None => false,
    }
}

/// 一个已落盘的分片（`.csv` 正文 + `.json` 元数据）。
#[derive(Debug, Clone)]
pub struct Part {
    pub seq: u64,
    pub rows: u64,
    pub bytes: u64,
    pub path: PathBuf,
    /// 这块数据是上次运行留在盘上、这次重放的（只影响报错文案：让用户知道不是新读的数据脏）
    pub replayed: bool,
}

/// 分片元数据文件的内容，字段顺序就是写出来的 JSON 字段顺序。
#[derive(Debug, Serialize, Deserialize)]
struct Meta {
    rows: u64,
    bytes: u64,
}

/// 一个落盘缓冲目录。
#[derive(Debug, Clone)]
pub struct Spool {
    root: PathBuf,
}

impl Spool {
    /// 打开（不存在就创建）目录。
    pub fn open(root: &Path) -> std::io::Result<Spool> {
        fs::create_dir_all(root)?;
        Ok(Spool {
            root: root.to_path_buf(),
        })
    }

    /// 打开目录，并让盘上的残留分片和「本次同步定义」对齐。
    ///
    /// 断点续灌的前提是：下次重放的分片和这次是同一种编码、同样列序、同一份数据。这个前提
    /// 会因为改代码（CSV 编码/列顺序）、改任务（字段/WHERE/切片列）、换目标表而失效。那时
    /// 重放旧分片只会把毒数据一遍遍喂给 Doris——2026-12-11 的 SRM 同步就卡在这里：13 个
    /// hex 编码时代的旧分片被反复重放，每次都失败，用户看到的却是「已取消」。
    ///
    /// 所以目录里放一行签名：
    /// - 一致：原样续灌；
    /// - 不一致，或压根没有（老版本目录）：残留分片与 `slices.done` 一起丢掉，从头读。
    ///
    /// DATA-01：`.sig` 只接受当前格式 `v2:sha256:<64hex>` 且与本次定义完全相同才保留分片。
    /// 无签名/旧格式（旧 FNV、`fmt=2|...`、未知版本）/签名不同 → 分片与 `slices.done` 一起作废重读。
    /// 返回丢弃数量与原因，日志由调用方记（这里拿不到同步上下文）。
    pub fn open_for(root: &Path, sig: &str) -> std::io::Result<(Spool, SpoolOpen)> {
        let spool = Spool::open(root)?;
        let want = sig.trim();
        if want.is_empty() {
            return Ok((spool, SpoolOpen::default()));
        }
        let raw = fs::read_to_string(root.join(SIG_FILE)).unwrap_or_default();
        let have = raw.trim();
        if is_current_sig(want) && have == want {
            return Ok((spool, SpoolOpen::default()));
        }
        let dropped = spool.wipe_parts()?;
        // 签名写失败不该阻断同步：最坏是下次又把这一轮的分片当旧分片丢掉，重读一遍源库。
        let _ = write_sync(&root.join(SIG_FILE), want.as_bytes());
        let reason = if !is_current_sig(have) {
            if have.is_empty() {
                // 空目录首次建立（没有旧分片可丢）不算“发现旧状态”，不告警。
                if dropped > 0 {
                    Some(SpoolResetReason::MissingSignature)
                } else {
                    None
                }
            } else {
                Some(SpoolResetReason::LegacySignature)
            }
        } else {
            Some(SpoolResetReason::SignatureChanged)
        };
        Ok((spool, SpoolOpen { dropped, reason }))
    }

    /// 丢掉残留分片、半成品和切片断点，保留目录本身。返回丢掉的分片数。
    fn wipe_parts(&self) -> std::io::Result<usize> {
        let mut dropped = 0usize;
        for entry in fs::read_dir(&self.root)?.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let is_part = [CSV_EXT, JSON_EXT, TMP_EXT]
                .iter()
                .any(|ext| parse_seq(&name, ext).is_some());
            if !is_part && name != SLICES_DONE && name != READ_COMPLETE {
                continue;
            }
            if is_part && name.ends_with(CSV_EXT) {
                dropped += 1;
            }
            match fs::remove_file(entry.path()) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
        Ok(dropped)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn part_path(&self, seq: u64, ext: &str) -> PathBuf {
        self.root.join(format!("p{seq:012}{ext}"))
    }

    /// 下一个可用序号：现有最大 seq + 1；空目录返回 0。
    ///
    /// `.tmp` 也算进最大值：崩溃留下的半成品虽然不可上传，但它已经占用了这个 seq，
    /// 跳过它会让新分片复用一个正被（可能还活着的）writer 写着的临时文件。
    /// 只有启动时调用，所以目录里文件多点也就扫一次，不做缓存。
    pub fn next_seq(&self) -> u64 {
        let persisted = fs::read_to_string(self.root.join(SEQ_HIGH_WATER))
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let Ok(rd) = fs::read_dir(&self.root) else {
            return persisted;
        };
        let mut max_seq: Option<u64> = None;
        for entry in rd.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let seq = [CSV_EXT, JSON_EXT, TMP_EXT]
                .iter()
                .find_map(|ext| parse_seq(&name, ext));
            if let Some(seq) = seq {
                max_seq = Some(max_seq.map_or(seq, |m: u64| m.max(seq)));
            }
        }
        max_seq.map_or(persisted, |m| m.saturating_add(1).max(persisted))
    }

    /// Reserve a durable range before creating parts. ACK may delete every CSV,
    /// but the next run must never reuse a Doris label from this range.
    pub fn reserve_seq_block(&self, count: u64) -> std::io::Result<u64> {
        let start = self.next_seq();
        let end = start.saturating_add(count.max(1));
        write_sync(&self.root.join(SEQ_HIGH_WATER), end.to_string().as_bytes())?;
        Ok(start)
    }

    /// 落一个分片。
    ///
    /// 写入顺序是 `.tmp` → `.json` → `rename .csv`，顺序是有讲究的：
    /// 这样「能看见 csv」就一定「能读到正确的 rows/bytes」。反过来如果先 rename 再写 json，
    /// 中间崩掉会留下一个没有元数据的可见 csv，rows 只能当 0 猜，进度统计就错了。
    pub fn put(&self, seq: u64, body: &[u8], rows: u64) -> Result<Part> {
        let bytes = body.len() as u64;

        // 1. 正文先写临时文件并刷盘。sync_all 是必须的：write 成功只说明数据进了页缓存，
        //    进程崩掉没事，但掉电/宿主机被硬关时页缓存会丢，磁盘上可能出现「大小对、
        //    内容全 0/半截」的文件。rename 之前必须 sync_all，否则 pending 会把垃圾
        //    当成可上传数据，而且 ack 之后就没法重来。
        let tmp_path = self.part_path(seq, TMP_EXT);
        write_sync(&tmp_path, body)
            .with_context(|| format!("写临时分片 {} 失败", tmp_path.display()))?;

        // 2. 元数据同样刷盘，但允许它先于 csv 可见：只有 csv 存在时 pending 才会读它。
        let meta_path = self.part_path(seq, JSON_EXT);
        let meta = Meta { rows, bytes };
        let meta_bytes =
            serde_json::to_vec(&meta).context("序列化分片元数据失败（JSON 序列化）")?;
        write_sync(&meta_path, &meta_bytes)
            .with_context(|| format!("写分片元数据 {} 失败", meta_path.display()))?;

        // 3. 原子改名：在这一步之前，半成品对 pending 完全不可见；改名成功后才是正式分片。
        //    Windows 上 rename 会替换已存在的同名文件（MOVEFILE_REPLACE_EXISTING），
        //    所以崩溃后重试用同一个 seq 覆盖旧文件也是安全的。
        let csv_path = self.part_path(seq, CSV_EXT);
        fs::rename(&tmp_path, &csv_path).with_context(|| {
            format!(
                "重命名分片 {} -> {} 失败",
                tmp_path.display(),
                csv_path.display()
            )
        })?;

        // rename 改的是目录项，目录本身也要刷一下才算落盘（Unix 语义；Windows 见 sync_dir）。
        sync_dir(&self.root).context("刷盘 spool 目录失败")?;

        Ok(Part {
            seq,
            rows,
            bytes,
            path: csv_path,
            replayed: false,
        })
    }

    /// 列出所有还没 ack 的分片，按 seq 升序。
    ///
    /// 只认 `.csv`：`.tmp` 是崩溃时可能只写了一半的文件，绝不能当成可上传数据
    /// （否则会给 Doris 送去截断的 CSV）。目录里其他乱七八糟的文件一律忽略。
    pub fn pending(&self) -> Result<Vec<Part>> {
        let rd = fs::read_dir(&self.root)
            .with_context(|| format!("读 spool 目录 {} 失败", self.root.display()))?;
        let mut parts = Vec::new();
        for entry in rd {
            let entry =
                entry.with_context(|| format!("遍历 spool 目录 {} 失败", self.root.display()))?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let Some(seq) = parse_seq(&name, CSV_EXT) else {
                continue;
            };
            let path = entry.path();
            let (rows, bytes) = match self.read_meta(seq) {
                Some(meta) => (meta.rows, meta.bytes),
                None => {
                    // 元数据缺失或损坏（老版本目录、手工拷贝、磁盘半写……）：不能因此把正文
                    // 也丢了 —— 正文还在就按实际长度兜底，rows 未知记 0。此时扫描和 ack
                    // 可能撞车，文件已被删掉就直接跳过，别把一个不存在的分片报上去。
                    let Ok(md) = fs::metadata(&path) else {
                        continue;
                    };
                    tracing::warn!(
                        seq,
                        bytes = md.len(),
                        "spool 分片缺少可解析的元数据，rows 按 0 兜底、bytes 用文件长度"
                    );
                    (0, md.len())
                }
            };
            parts.push(Part {
                seq,
                rows,
                bytes,
                path,
                replayed: true,
            });
        }
        parts.sort_by_key(|p| p.seq);
        Ok(parts)
    }

    /// ack：删掉 csv + json（不存在也不算错）。
    ///
    /// 先删 csv 再删 json：万一只删了一个就崩了，剩下的 json 不会被 pending 当成新分片
    /// （pending 以 csv 是否存在为准），不会重复上传；反过来先删 json 崩掉，就会留下
    /// 一个没有元数据的 csv。
    pub fn ack(&self, seq: u64) -> Result<()> {
        for ext in [CSV_EXT, JSON_EXT] {
            let path = self.part_path(seq, ext);
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    return Err(e).with_context(|| format!("删除 {} 失败", path.display()));
                }
            }
        }
        Ok(())
    }

    /// 磁盘上未 ack 数据的总字节数（背压用）。
    ///
    /// 只统计 csv 正文，不算 json：几十字节的元数据对背压阈值没有意义，而且阈值本来就
    /// 是按「能塞进 Doris 多少数据」定的。`&self` 签名不给 Result，扫描失败就按 0 算 ——
    /// 背压算少了顶多晚一点刹车，下个采样周期会纠正；这里报错反而会把调用方的循环搞复杂。
    pub fn bytes_on_disk(&self) -> u64 {
        let Ok(rd) = fs::read_dir(&self.root) else {
            return 0;
        };
        let mut total = 0u64;
        for entry in rd.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if parse_seq(&name, CSV_EXT).is_none() {
                continue;
            }
            if let Ok(md) = entry.metadata() {
                total = total.saturating_add(md.len());
            }
        }
        total
    }

    /// 标记一个切片已全部落盘（断点续灌用）：往 `slices.done` 追加一行并 sync。
    ///
    /// 幂等：先查再写，重复调用不产生重复行。并发场景下两个线程同时标记同一切片仍可能
    /// 各写一行，但读侧用 HashSet 去重，语义上依然是「已标记」；为这个极端情况加锁不值。
    pub fn mark_slice_done(&self, slice: &str) -> Result<()> {
        // 文件是「一行一个切片名」的格式，名字里带换行会把后面的行整个解析错位。
        if slice.is_empty() || slice.contains('\n') || slice.contains('\r') {
            bail!("切片名非法（不能为空或含换行）: {slice:?}");
        }
        if self.is_slice_done(slice) {
            return Ok(());
        }
        let path = self.root.join(SLICES_DONE);
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .with_context(|| format!("打开 {} 失败", path.display()))?;
        // O_APPEND 保证并发追加的行不会互相覆盖（覆盖才叫丢数据，多一行只是冗余）。
        f.write_all(slice.as_bytes())?;
        f.write_all(b"\n")?;
        f.flush()?;
        // 和分片正文同理：这里丢了，重启后会重跑一遍已经完成的切片。
        f.sync_all()?;
        Ok(())
    }

    pub fn is_slice_done(&self, slice: &str) -> bool {
        self.slices_done().contains(slice)
    }

    /// 读取所有已完成切片。
    ///
    /// 切片数量就是「大表被切成了几块」，通常几百到几千，每次全量读一遍完全够快；
    /// 不单独维护索引文件，是因为索引需要原子更新，反而多一个会损坏的状态。
    /// 用 `str::lines()` 而不是手拆 `\n`：它会把 Windows 的 `\r\n` 也处理掉。
    pub fn slices_done(&self) -> HashSet<String> {
        let path = self.root.join(SLICES_DONE);
        let Ok(text) = fs::read_to_string(&path) else {
            return HashSet::new();
        };
        text.lines()
            .filter(|line| !line.is_empty())
            .map(|line| line.to_string())
            .collect()
    }

    /// 已完成切片的数量（只数，不克隆集合；判断「有没有断点状态」用）。
    pub fn slices_done_len(&self) -> usize {
        let path = self.root.join(SLICES_DONE);
        match fs::read_to_string(&path) {
            Ok(text) => text.lines().filter(|line| !line.is_empty()).count(),
            Err(_) => 0,
        }
    }

    /// 标记本轮已把所有切片/整表读完。必须在所有 reader 线程成功结束后、
    /// 上传线程收尾之前写入；之后即使上传未完成，下一轮也只需重放残留分片。
    pub fn mark_read_complete(&self) -> Result<()> {
        write_sync(&self.root.join(READ_COMPLETE), b"1")
            .with_context(|| format!("写 {} 失败", self.root.join(READ_COMPLETE).display()))
    }

    pub fn is_read_complete(&self) -> bool {
        self.root.join(READ_COMPLETE).is_file()
    }

    /// 丢弃不完整的断点进度（分片、切片标记、完成标记），保留目录和签名。
    /// 调用方已决定从空表重新加载时才可以调用；返回丢弃的 CSV 分片数。
    pub fn reset_progress(&self) -> std::io::Result<usize> {
        self.wipe_parts()
    }

    /// 整个目录删掉（一次运行完全成功后调用）。目录已经不存在也返回 Ok，方便重入。
    pub fn cleanup(&self) -> std::io::Result<()> {
        match fs::remove_dir_all(&self.root) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    }

    fn read_meta(&self, seq: u64) -> Option<Meta> {
        let path = self.part_path(seq, JSON_EXT);
        let bytes = fs::read(&path).ok()?;
        serde_json::from_slice(&bytes).ok()
    }
}

/// 把 `p{seq:012}.{ext}` 解析回 seq。不认识的扩展名/文件名返回 None。
fn parse_seq(file_name: &str, ext: &str) -> Option<u64> {
    let digits = file_name.strip_suffix(ext)?.strip_prefix('p')?;
    digits.parse::<u64>().ok()
}

/// 写文件并刷到磁盘。写临时文件和写元数据都要走它，保证「可见即完整」。
fn write_sync(path: &Path, body: &[u8]) -> std::io::Result<()> {
    let mut f = File::create(path)?;
    f.write_all(body)?;
    f.flush()?;
    // 关键的一步，不是形式主义：write 只把数据交给页缓存，进程崩了页缓存还在，
    // 但掉电/容器被硬杀后页缓存会丢。少了 sync_all，rename 之后可能得到一个空文件，
    // pending 把它当完整分片上传，ack 掉以后数据就永久没了。
    f.sync_all()?;
    Ok(())
}

/// rename 之后刷目录项。
///
/// Unix 上目录也是文件，要 fsync 才能保证 rename 这个改动本身落盘；Windows 上 std
/// 打不开目录句柄，做不了这一步，只能接受「掉电后分片可能回退到 rename 前的名字」这个
/// 小窗口（此时要么是 csv 要么是 tmp，内容不会半截，tmp 会被 pending 忽略并重试）。
#[cfg(unix)]
fn sync_dir(dir: &Path) -> std::io::Result<()> {
    File::open(dir)?.sync_all()
}

#[cfg(not(unix))]
fn sync_dir(_dir: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// 测试目录守卫：不管测试正常结束还是断言失败，离开作用域时都把目录删掉。
    struct TempRoot(PathBuf);

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// 进程 id + 纳秒做唯一后缀：测试是并行跑的，单靠固定名字会互相踩。
    fn temp_root(tag: &str) -> TempRoot {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("系统时间早于 UNIX 纪元")
            .as_nanos();
        TempRoot(std::env::temp_dir().join(format!(
            "d2x-spool-test-{}-{}-{}",
            std::process::id(),
            nanos,
            tag
        )))
    }

    #[test]
    fn put_pending_ack_roundtrip() -> Result<()> {
        let root = temp_root("roundtrip");
        let spool = Spool::open(&root.0)?;
        let body = b"a,b\n1,2\n";

        let part = spool.put(0, body, 2)?;
        assert_eq!(part.seq, 0);
        assert_eq!(part.rows, 2);
        assert_eq!(part.bytes, body.len() as u64);
        assert!(part.path.exists());
        assert!(part.path.to_string_lossy().ends_with("p000000000000.csv"));

        // 元数据必须是约定好的内容，别写出一堆多余字段。
        let meta = fs::read_to_string(root.0.join("p000000000000.json"))?;
        assert_eq!(meta, format!(r#"{{"rows":2,"bytes":{}}}"#, body.len()));

        let pending = spool.pending()?;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].seq, 0);
        assert_eq!(pending[0].rows, 2);
        assert_eq!(pending[0].bytes, body.len() as u64);
        assert_eq!(spool.bytes_on_disk(), body.len() as u64);

        spool.ack(0)?;
        assert!(spool.pending()?.is_empty());
        assert_eq!(spool.bytes_on_disk(), 0);
        // 幂等：ack 一个已经不存在（或从来没存在过）的 seq 不报错。
        spool.ack(0)?;
        spool.ack(999)?;
        Ok(())
    }

    #[test]
    fn pending_skips_tmp() -> Result<()> {
        let root = temp_root("tmp");
        let spool = Spool::open(&root.0)?;
        // 模拟崩溃瞬间：临时文件写了一半，还没 rename。
        fs::write(root.0.join("p000000000009.tmp"), b"half-written")?;

        assert!(spool.pending()?.is_empty());
        // 但 next_seq 不能忽略它：这个 seq 已经被占用了。
        assert_eq!(spool.next_seq(), 10);
        Ok(())
    }

    #[test]
    fn next_seq_is_monotonic() -> Result<()> {
        let root = temp_root("next-seq");
        let spool = Spool::open(&root.0)?;
        assert_eq!(spool.next_seq(), 0);

        spool.put(0, b"x", 1)?;
        assert_eq!(spool.next_seq(), 1);

        spool.put(1, b"y", 1)?;
        assert_eq!(spool.next_seq(), 2);
        Ok(())
    }

    #[test]
    fn reserved_sequence_survives_acknowledgement() -> Result<()> {
        let root = temp_root("reserved-seq");
        let spool = Spool::open(&root.0)?;
        let start = spool.reserve_seq_block(32)?;
        assert_eq!(start, 0);
        assert_eq!(spool.next_seq(), 32);
        drop(spool);
        let reopened = Spool::open(&root.0)?;
        assert_eq!(reopened.next_seq(), 32);
        Ok(())
    }

    #[test]
    fn mark_slice_done_is_idempotent() -> Result<()> {
        let root = temp_root("slices");
        let spool = Spool::open(&root.0)?;
        assert!(!spool.is_slice_done("0"));

        spool.mark_slice_done("0")?;
        spool.mark_slice_done("0")?;
        spool.mark_slice_done("1")?;

        assert!(spool.is_slice_done("0"));
        assert!(spool.is_slice_done("1"));
        assert!(!spool.is_slice_done("2"));
        let done = spool.slices_done();
        assert_eq!(done.len(), 2);
        assert!(done.contains("0") && done.contains("1"));

        // 幂等的要求是文件里也不出现重复行，不只是 HashSet 去重。
        let text = fs::read_to_string(root.0.join(SLICES_DONE))?;
        assert_eq!(text.lines().filter(|line| *line == "0").count(), 1);

        // 新开一个 Spool 也能读到（断点续灌靠的就是磁盘，不是内存状态）。
        let reopened = Spool::open(&root.0)?;
        assert!(reopened.is_slice_done("0"));
        Ok(())
    }

    #[test]
    fn cleanup_removes_directory() -> Result<()> {
        let root = temp_root("cleanup");
        let spool = Spool::open(&root.0)?;
        spool.put(0, b"x", 1)?;
        spool.mark_slice_done("0")?;
        assert!(root.0.exists());

        spool.cleanup()?;
        assert!(!root.0.exists());
        // 已经删掉了再调一次也不报错。
        spool.cleanup()?;
        Ok(())
    }

    #[test]
    fn read_complete_marker_survives_reopen_and_reset_clears_progress() -> Result<()> {
        let root = temp_root("read-complete");
        let spool = Spool::open(&root.0)?;
        spool.put(0, b"a\n", 1)?;
        spool.mark_slice_done("0")?;
        assert!(!spool.is_read_complete());
        spool.mark_read_complete()?;
        let reopened = Spool::open(&root.0)?;
        assert!(reopened.is_read_complete());

        assert_eq!(reopened.reset_progress()?, 1);
        assert!(!reopened.is_read_complete());
        assert!(reopened.pending()?.is_empty());
        assert!(!reopened.is_slice_done("0"));
        Ok(())
    }

    /// 当前格式的测试签名：`v2:sha256:` + 64 位 hex（`tag` 只允许 hex 字符）。
    fn sig(tag: &str) -> String {
        format!("v2:sha256:{tag:0>64}")
    }

    #[test]
    fn is_current_sig_requires_v2_sha256_and_64_hex() {
        assert!(is_current_sig(&sig("a")));
        assert!(is_current_sig(&sig("deadbeef")));
        // 旧 FNV-1a 64bit（16 位 hex）与旧 fmt=2 格式都不是当前格式。
        assert!(!is_current_sig("0123456789abcdef"));
        assert!(!is_current_sig("fmt=2|hana||S|T|t|A|SELECT A FROM S.T"));
        assert!(!is_current_sig(&format!("v2:sha256:{}", "a".repeat(63))));
        assert!(!is_current_sig(&format!("v2:sha256:{}", "a".repeat(65))));
        assert!(!is_current_sig(&format!("v2:sha256:{}", "z".repeat(64))));
        assert!(!is_current_sig(&format!("v1:sha256:{}", "a".repeat(64))));
        assert!(!is_current_sig(""));
    }

    #[test]
    fn open_for_keeps_parts_with_same_sig() -> Result<()> {
        let root = temp_root("sig-same");
        let (spool, opened) = Spool::open_for(&root.0, &sig("a"))?;
        assert_eq!(opened, SpoolOpen::default(), "空目录首次建立不告警");
        assert_eq!(
            fs::read_to_string(root.0.join(SIG_FILE))?,
            sig("a"),
            ".sig 只存签名摘要本身"
        );
        spool.put(0, b"a\n", 1)?;
        spool.mark_slice_done("0")?;

        let (reopened, opened) = Spool::open_for(&root.0, &sig("a"))?;
        assert_eq!(opened, SpoolOpen::default());
        assert_eq!(reopened.pending()?.len(), 1);
        assert!(reopened.is_slice_done("0"));
        // 重放出来的分片要打上 replayed 标记，报错文案靠它区分「旧数据」和「新数据」。
        assert!(reopened.pending()?[0].replayed);
        Ok(())
    }

    #[test]
    fn open_for_wipes_parts_when_sig_changes() -> Result<()> {
        let root = temp_root("sig-change");
        let (spool, _) = Spool::open_for(&root.0, &sig("a"))?;
        spool.put(0, b"a\n", 1)?;
        spool.put(1, b"b\n", 1)?;
        spool.mark_slice_done("0")?;
        assert_eq!(spool.bytes_on_disk(), 4);

        let (fresh, opened) = Spool::open_for(&root.0, &sig("b"))?;
        assert_eq!(opened.dropped, 2);
        assert_eq!(opened.reason, Some(SpoolResetReason::SignatureChanged));
        assert!(fresh.pending()?.is_empty());
        assert!(!fresh.is_slice_done("0"));
        assert_eq!(fresh.bytes_on_disk(), 0);
        Ok(())
    }

    #[test]
    fn open_for_treats_legacy_dir_without_sig_as_stale() -> Result<()> {
        let root = temp_root("sig-legacy");
        // 老版本目录：只有分片，没有 .sig。里面可能是别的编码写的，不能重放。
        let spool = Spool::open(&root.0)?;
        spool.put(0, b"a\n", 1)?;

        let (fresh, opened) = Spool::open_for(&root.0, &sig("c"))?;
        assert_eq!(opened.dropped, 1);
        assert_eq!(opened.reason, Some(SpoolResetReason::MissingSignature));
        assert!(fresh.pending()?.is_empty());
        // 已写当前格式签名后重开：不丢弃、不告警。
        let (again, opened) = Spool::open_for(&root.0, &sig("c"))?;
        assert_eq!(opened, SpoolOpen::default());
        assert!(again.pending()?.is_empty());
        Ok(())
    }

    #[test]
    fn open_for_rejects_legacy_fnv_and_unknown_sig_formats() -> Result<()> {
        // 旧版本写下的 FNV-1a 64bit 签名（16 位 hex）即使恰好非空也不可信：分片必须作废重读。
        for legacy in [
            "0123456789abcdef".to_string(),
            "fmt=2|hana||S|T|t|A|SELECT A FROM S.T".to_string(),
            format!("v2:sha256:{}", "a".repeat(63)),
            format!("v3:sha256:{}", "a".repeat(64)),
        ] {
            let root = temp_root("sig-legacy-fmt");
            let spool = Spool::open(&root.0)?;
            fs::write(root.0.join(SIG_FILE), &legacy)?;
            spool.put(0, b"old\n", 1)?;
            spool.mark_slice_done("0")?;

            let (fresh, opened) = Spool::open_for(&root.0, &sig("a"))?;
            assert_eq!(opened.dropped, 1, "旧格式 {legacy:?} 的分片必须被丢弃");
            assert_eq!(
                opened.reason,
                Some(SpoolResetReason::LegacySignature),
                "旧格式 {legacy:?} 必须报告 LegacySignature"
            );
            assert!(fresh.pending()?.is_empty());
            assert!(!fresh.is_slice_done("0"));
            assert_eq!(fs::read_to_string(root.0.join(SIG_FILE))?, sig("a"));
        }
        Ok(())
    }
}
