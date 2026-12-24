//! 源表 / 目标表对账。
//!
//! 分三档，按可用信息自动升级：
//!   L1 行数   —— 两边 COUNT(*)，能回答「总数差了没有」，但不知道差哪几行；
//!   L2 主键集 —— 把两边的键拉回来做集合差，能列出「目标端少了这几行」；
//!   L3 分桶   —— 行数太多（超过 max_keys）时按主键区间切桶，先定位到桶，再回到 L2 钻进去。
//!
//! 关键约束：源端和目标端的列名可能不同（MANDT→mandt 之类），
//! 所以条件要按 `map` 翻译一遍再发到目标端，否则「比错了范围」比不比更糟。

use crate::meta::{self, ConnCfg};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

#[derive(Debug, Clone, Deserialize)]
pub struct KeyPair {
    pub src: String,
    pub dst: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TableSpec {
    pub source_schema: String,
    pub source_table: String,
    pub target_table: String,
    /// 源端过滤条件（带不带 WHERE 都行）。切片任务这里传运行当时解析好的条件。
    #[serde(default)]
    pub filter: Option<String>,
    /// 全量列名映射，用来把条件翻译到目标端
    #[serde(default)]
    pub map: Vec<KeyPair>,
    /// 作为身份用的键（主键）；空 = 只比行数
    #[serde(default)]
    pub keys: Vec<KeyPair>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Opts {
    #[serde(default = "d_max_keys")]
    pub max_keys: usize,
    #[serde(default = "d_sample")]
    pub sample: usize,
    #[serde(default = "d_buckets")]
    pub buckets: usize,
}
fn d_max_keys() -> usize {
    200_000
}
fn d_sample() -> usize {
    30
}
fn d_buckets() -> usize {
    16
}
impl Default for Opts {
    fn default() -> Self {
        Self {
            max_keys: d_max_keys(),
            sample: d_sample(),
            buckets: d_buckets(),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct BucketDiff {
    pub range: String,
    pub src: i64,
    pub dst: i64,
}

#[derive(Debug, Serialize)]
pub struct TableReport {
    pub target_table: String,
    /// count | keys | bucket | error
    pub mode: String,
    /// OK | MISSING | EXTRA | DIFF | COUNT_DIFF | TRUNCATED | ERROR
    pub verdict: String,
    pub src_rows: i64,
    pub dst_rows: i64,
    pub missing: i64,
    pub extra: i64,
    pub sample_missing: Vec<String>,
    pub sample_extra: Vec<String>,
    pub bucket_diffs: Vec<BucketDiff>,
    pub filter_src: Option<String>,
    pub filter_dst: Option<String>,
    pub note: String,
    pub elapsed_ms: u128,
}

impl TableReport {
    fn blank(t: &str) -> Self {
        Self {
            target_table: t.to_string(),
            mode: "count".into(),
            verdict: "OK".into(),
            src_rows: -1,
            dst_rows: -1,
            missing: 0,
            extra: 0,
            sample_missing: vec![],
            sample_extra: vec![],
            bucket_diffs: vec![],
            filter_src: None,
            filter_dst: None,
            note: String::new(),
            elapsed_ms: 0,
        }
    }
}

/// 值归一：两端 VARCHAR / CHAR 补空格、数字 100 vs 100.0、时间戳 T/Z 差异，
/// 不归一的话全是假差异。
pub fn norm(v: &str) -> String {
    let mut s = v.trim().to_string();
    if s.is_empty() {
        return s;
    }
    // 100.0 / 3.1400 → 100 / 3.14（纯数字才动，别把 1.2.3 这种标识符改了）
    if s.chars()
        .all(|c| c.is_ascii_digit() || c == '.' || c == '-' || c == '+')
        && s.contains('.')
    {
        let t = s.trim_end_matches('0').trim_end_matches('.');
        if !t.is_empty() && t != "-" && t != "+" {
            s = t.to_string();
        }
    }
    // 2026-11-02T08:00:00Z → 2026-11-02 08:00:00
    if let Some(pos) = s.find('T') {
        if s[..pos].len() == 10 && s[..pos].chars().all(|c| c.is_ascii_digit() || c == '-') {
            let rest = s[pos + 1..].trim_end_matches('Z').to_string();
            // 字符前缀：UTF-8 按字节切到字符中间会 panic（键值可能含中文）。
            let rest: String = rest.chars().take(8).collect();
            s = format!("{} {}", &s[..pos], rest);
        }
    }
    s
}

fn strip_where(f: Option<&str>) -> Option<String> {
    let t = f?.trim().trim_end_matches(';').trim();
    if t.is_empty() {
        return None;
    }
    let t = if t.to_ascii_uppercase().starts_with("WHERE ") {
        t[6..].trim()
    } else {
        t
    };
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

/// 把源端条件里的列名换成目标端列名（按整词、忽略大小写）。
/// 只做标识符替换，不解析 SQL —— 复杂表达式（函数、子查询）请两边列名保持一致。
pub fn translate(filter: &str, map: &[KeyPair]) -> String {
    let pairs: Vec<(String, String)> = map
        .iter()
        .filter(|p| !p.src.eq_ignore_ascii_case(&p.dst))
        .map(|p| (p.src.to_ascii_lowercase(), p.dst.clone()))
        .collect();
    if pairs.is_empty() {
        return filter.to_string();
    }
    let bytes: Vec<char> = filter.chars().collect();
    let mut out = String::with_capacity(filter.len());
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if c.is_alphanumeric() || c == '_' || c == '"' || c == '`' {
            let quote = if c == '"' || c == '`' { Some(c) } else { None };
            let start = if quote.is_some() { i + 1 } else { i };
            let mut j = start;
            while j < bytes.len() && (bytes[j].is_alphanumeric() || bytes[j] == '_') {
                j += 1;
            }
            let word: String = bytes[start..j].iter().collect();
            let close = quote.is_some() && j < bytes.len() && bytes[j] == c;
            let after = j + if close { 1 } else { 0 };
            let low = word.to_ascii_lowercase();
            let replaced = pairs
                .iter()
                .find(|(s, _)| *s == low)
                .map(|(_, d)| d.clone());
            match replaced.as_deref() {
                // 命中映射：只输出目标端列名，引号跟着丢掉（目标端建表时的大小写才是准的）
                Some(d) => out.push_str(d),
                None => {
                    if quote.is_some() {
                        out.push(c);
                    }
                    out.push_str(&word);
                    if close {
                        out.push(c);
                    }
                }
            }
            i = after;
        } else {
            out.push(c);
            i += 1;
        }
    }
    out
}

fn show(row: &[String]) -> String {
    row.iter()
        .map(|v| {
            let n = norm(v);
            if n.is_empty() {
                "<空>".to_string()
            } else {
                n
            }
        })
        .collect::<Vec<_>>()
        .join(" | ")
}

fn key_of(row: &[String]) -> String {
    row.iter()
        .map(|v| norm(v))
        .collect::<Vec<_>>()
        .join("\u{1f}")
}

pub async fn compare_table(
    src: &ConnCfg,
    dst: &ConnCfg,
    target_db: &str,
    spec: &TableSpec,
    o: &Opts,
) -> TableReport {
    let t0 = Instant::now();
    let mut rep = TableReport::blank(&spec.target_table);

    let sf = strip_where(spec.filter.as_deref());
    let df = sf
        .as_deref()
        .map(|f| translate(f, &spec.map))
        .filter(|f| !f.trim().is_empty());
    rep.filter_src = sf.clone();
    rep.filter_dst = df.clone();

    // ── L1 行数
    let s_cnt = meta::count_rows(src, &spec.source_schema, &spec.source_table, sf.as_deref()).await;
    let d_cnt = meta::count_rows(dst, target_db, &spec.target_table, df.as_deref()).await;
    match (s_cnt, d_cnt) {
        (Ok(s), Ok(d)) => {
            rep.src_rows = s;
            rep.dst_rows = d;
        }
        (a, b) => {
            rep.mode = "error".into();
            rep.verdict = "ERROR".into();
            rep.note = [
                a.err().map(|e| format!("源端 {e:#}")),
                b.err().map(|e| format!("目标端 {e:#}")),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join("；");
            rep.elapsed_ms = t0.elapsed().as_millis();
            return rep;
        }
    }

    if spec.keys.is_empty() {
        rep.mode = "count".into();
        rep.verdict = if rep.src_rows == rep.dst_rows {
            "OK".into()
        } else {
            "COUNT_DIFF".into()
        };
        if rep.src_rows != rep.dst_rows {
            rep.note =
                "没有主键信息，只能比行数；差值原因需人工确认（去重、切片窗口、同步期间变更）"
                    .into();
        }
        rep.elapsed_ms = t0.elapsed().as_millis();
        return rep;
    }

    // ── L2 主键集
    let src_cols: Vec<String> = spec.keys.iter().map(|k| k.src.clone()).collect();
    let dst_cols: Vec<String> = spec.keys.iter().map(|k| k.dst.clone()).collect();
    let lim = o.max_keys + 1;
    let s_rows = meta::fetch_rows(
        src,
        &spec.source_schema,
        &spec.source_table,
        &src_cols,
        sf.as_deref(),
        lim,
    )
    .await;
    let d_rows = meta::fetch_rows(
        dst,
        target_db,
        &spec.target_table,
        &dst_cols,
        df.as_deref(),
        lim,
    )
    .await;

    match (s_rows, d_rows) {
        (Ok(s_rows), Ok(d_rows)) => {
            if s_rows.len() > o.max_keys || d_rows.len() > o.max_keys {
                // 太大，先分桶定位
                let (bad, note, judged) =
                    bucket_diff(src, dst, target_db, spec, sf.as_deref(), df.as_deref(), o).await;
                rep.bucket_diffs = bad;
                // 分不了桶（主键不是数值）的话，只能算「内容上比过行数」，不能算 OK
                rep.mode = if judged {
                    "bucket".into()
                } else {
                    "count".into()
                };
                rep.verdict = if !rep.bucket_diffs.is_empty() {
                    "DIFF".into()
                } else if !judged {
                    if rep.src_rows == rep.dst_rows {
                        "COUNT_ONLY".into()
                    } else {
                        "COUNT_DIFF".into()
                    }
                } else if rep.src_rows == rep.dst_rows {
                    "OK".into()
                } else {
                    "COUNT_DIFF".into()
                };
                rep.note = format!(
                    "键超过 {} 行，已改为按主键区间分 {} 桶定位差异{}",
                    o.max_keys, o.buckets, note
                );
                rep.elapsed_ms = t0.elapsed().as_millis();
                return rep;
            }
            let s_set: BTreeSet<String> = s_rows.iter().map(|r| key_of(r)).collect();
            let d_set: BTreeSet<String> = d_rows.iter().map(|r| key_of(r)).collect();
            let missing: Vec<&String> = s_set.difference(&d_set).collect();
            let extra: Vec<&String> = d_set.difference(&s_set).collect();
            rep.mode = "keys".into();
            rep.missing = missing.len() as i64;
            rep.extra = extra.len() as i64;
            rep.sample_missing = missing
                .iter()
                .take(o.sample)
                .map(|k| k.replace('\u{1f}', " | "))
                .collect();
            rep.sample_extra = extra
                .iter()
                .take(o.sample)
                .map(|k| k.replace('\u{1f}', " | "))
                .collect();

            // 重复键：行数不同但键集相同
            let dup = s_rows.len() as i64 - s_set.len() as i64;
            rep.verdict = if rep.missing > 0 && rep.extra > 0 {
                "DIFF"
            } else if rep.missing > 0 {
                "MISSING"
            } else if rep.extra > 0 {
                "EXTRA"
            } else if rep.src_rows != rep.dst_rows {
                "COUNT_DIFF"
            } else {
                "OK"
            }
            .into();
            if dup > 0 && rep.verdict == "OK" {
                rep.note = format!("键集一致，但源端有 {dup} 个重复键（目标端 Unique Key 会合并）");
            }
            let _ = show(&[]);
        }
        (a, b) => {
            rep.mode = "error".into();
            rep.verdict = "ERROR".into();
            rep.note = [
                a.err().map(|e| format!("源端 {e:#}")),
                b.err().map(|e| format!("目标端 {e:#}")),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join("；");
        }
    }
    rep.elapsed_ms = t0.elapsed().as_millis();
    rep
}

/// 主键集合的完整差集：返回**整行键值**，而不只是 30 条样本。
///
/// 对账之后要拿这些键去删目标行、或按单补数，样本不够用。
/// 上限由调用方给：超过上限就把 truncated 置真，调用方必须**放弃**按差集动手——
/// 拿半份差集去删数据，比不删更危险。
#[derive(Debug, Default)]
pub struct KeyDiff {
    pub src_rows: i64,
    pub dst_rows: i64,
    pub missing: Vec<Vec<String>>,
    pub extra: Vec<Vec<String>>,
    pub truncated: bool,
    pub note: String,
}

pub async fn diff_keys(
    src: &ConnCfg,
    dst: &ConnCfg,
    target_db: &str,
    spec: &TableSpec,
    max_keys: usize,
) -> KeyDiff {
    let mut out = KeyDiff::default();
    if spec.keys.is_empty() {
        out.truncated = true;
        out.note = "没有主键，无法做键级对账（只能比行数）".into();
        return out;
    }
    let sf = strip_where(spec.filter.as_deref());
    let df = sf
        .as_deref()
        .map(|f| translate(f, &spec.map))
        .filter(|f| !f.trim().is_empty());
    let src_cols: Vec<String> = spec.keys.iter().map(|k| k.src.clone()).collect();
    let dst_cols: Vec<String> = spec.keys.iter().map(|k| k.dst.clone()).collect();
    let max_keys = max_keys.max(1);
    let lim = max_keys + 1;
    let (s, d) = tokio::join!(
        meta::fetch_rows(
            src,
            &spec.source_schema,
            &spec.source_table,
            &src_cols,
            sf.as_deref(),
            lim
        ),
        meta::fetch_rows(
            dst,
            target_db,
            &spec.target_table,
            &dst_cols,
            df.as_deref(),
            lim
        )
    );
    let (s, d) = match (s, d) {
        (Ok(s), Ok(d)) => (s, d),
        (a, b) => {
            out.truncated = true;
            out.note = [
                a.err().map(|e| format!("源端 {e:#}")),
                b.err().map(|e| format!("目标端 {e:#}")),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join("；");
            return out;
        }
    };
    out.src_rows = s.len() as i64;
    out.dst_rows = d.len() as i64;
    if s.len() > max_keys || d.len() > max_keys {
        out.truncated = true;
        out.note = format!(
            "键数超过 {max_keys}（源端 {} / 目标端 {}），不做键级差集：请缩小 filter 或调大 max_keys",
            s.len(),
            d.len()
        );
        return out;
    }
    // 用 BTreeMap 保序：两端的「缺」和「多」按主键顺序输出，人看着能对上号。
    let mut sm: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for r in s {
        sm.entry(key_of(&r)).or_insert(r);
    }
    let mut dm: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for r in d {
        dm.entry(key_of(&r)).or_insert(r);
    }
    out.missing = sm
        .iter()
        .filter(|(k, _)| !dm.contains_key(*k))
        .map(|(_, r)| r.clone())
        .collect();
    out.extra = dm
        .iter()
        .filter(|(k, _)| !sm.contains_key(*k))
        .map(|(_, r)| r.clone())
        .collect();
    out
}

/// 按主键数值区间切桶，只比每桶行数 —— 大表先用这个把范围缩到几行/几百行
async fn bucket_diff(
    src: &ConnCfg,
    dst: &ConnCfg,
    target_db: &str,
    spec: &TableSpec,
    sf: Option<&str>,
    df: Option<&str>,
    o: &Opts,
) -> (Vec<BucketDiff>, String, bool) {
    let mut out = Vec::new();
    let Some(k) = spec.keys.first() else {
        return (out, "，但没有可用主键，无法分桶".to_string(), false);
    };
    let expr = vec![
        format!("MIN({})", meta::quote_ident(&src.kind, &k.src)),
        format!("MAX({})", meta::quote_ident(&src.kind, &k.src)),
    ];
    let bounds = meta::fetch_expr(src, &spec.source_schema, &spec.source_table, &expr, sf, 1).await;
    let Ok(bounds) = bounds else {
        return (out, "，读取主键边界失败".to_string(), false);
    };
    let Some(row) = bounds.first() else {
        return (out, "，源端没有数据".to_string(), false);
    };
    let (Ok(lo), Ok(hi)) = (
        row.first()
            .map(|v| norm(v))
            .unwrap_or_default()
            .parse::<f64>(),
        row.get(1)
            .map(|v| norm(v))
            .unwrap_or_default()
            .parse::<f64>(),
    ) else {
        return (
            out,
            "，主键不是数值型，分桶需要按业务自己切（用时间列或业务编码）".to_string(),
            false,
        );
    };
    // 用 partial_cmp 而不是 !(hi > lo)：主键可能是 NaN，那时两者都不成立
    if !matches!(hi.partial_cmp(&lo), Some(std::cmp::Ordering::Greater)) {
        return (out, format!("，主键区间退化（{lo}..{hi}）"), false);
    }
    let n = o.buckets.max(1) as f64;
    let mut bucket_query_failed = false;
    for i in 0..o.buckets {
        let a = lo + (hi - lo) * i as f64 / n;
        let b = lo + (hi - lo) * (i + 1) as f64 / n;
        let last = i + 1 == o.buckets;
        let range = if last {
            format!("{} <= {} <= {}", fmt_num(a), k.src, fmt_num(b))
        } else {
            format!("{} <= {} < {}", fmt_num(a), k.src, fmt_num(b))
        };
        let pred = if last {
            format!(
                "{} >= {} AND {} <= {}",
                k.src,
                fmt_num(a),
                k.src,
                fmt_num(b)
            )
        } else {
            format!("{} >= {} AND {} < {}", k.src, fmt_num(a), k.src, fmt_num(b))
        };
        let s = meta::count_rows(
            src,
            &spec.source_schema,
            &spec.source_table,
            Some(&and(sf, &pred)),
        )
        .await;
        let dpred = if last {
            format!(
                "{} >= {} AND {} <= {}",
                k.dst,
                fmt_num(a),
                k.dst,
                fmt_num(b)
            )
        } else {
            format!("{} >= {} AND {} < {}", k.dst, fmt_num(a), k.dst, fmt_num(b))
        };
        let d = meta::count_rows(dst, target_db, &spec.target_table, Some(&and(df, &dpred))).await;
        if let (Ok(s), Ok(d)) = (s, d) {
            if s != d {
                out.push(BucketDiff {
                    range,
                    src: s,
                    dst: d,
                });
            }
        } else {
            // A skipped bucket cannot be counted as equal. Without this flag
            // the totals can match while an unqueried bucket hides a real diff.
            bucket_query_failed = true;
        }
    }
    if bucket_query_failed {
        return (out, "，部分桶查询失败，无法判定一致".to_string(), false);
    }
    let note = if out.is_empty() {
        "，每桶行数一致".to_string()
    } else {
        String::new()
    };
    (out, note, true)
}

fn fmt_num(v: f64) -> String {
    if (v - v.trunc()).abs() < f64::EPSILON {
        format!("{}", v.trunc() as i64)
    } else {
        format!("{v}")
    }
}

fn and(outer: Option<&str>, inner: &str) -> String {
    match outer.map(str::trim).filter(|s| !s.is_empty()) {
        Some(f) => format!("({f}) AND ({inner})"),
        None => inner.to_string(),
    }
}
