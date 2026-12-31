//! WHERE 条件里的参数替换。
//!
//! 目标：让同一份任务定义可以按「这批单号」反复跑，而不是每批改一次 WHERE。
//!
//! ```text
//! MANDT = '800' AND "VBELN" IN (:docs)
//! ```
//!
//! 传 `{"docs": ["0170020723", "0160225984"]}` → 渲染成
//!
//! ```text
//! MANDT = '800' AND "VBELN" IN ('0170020723','0160225984')
//! ```
//!
//! 三条硬规则：
//!   1. 只替换**参数表里有的名字**。不认识的 `:xxx` 原样留着 —— 否则 HANA 的 `::` 转换、
//!      字符串里的 `12:30:00` 都会被误伤，那是最难查的一类「SQL 突然报错」。
//!   2. 单引号字符串内部一律不替换。
//!   3. 值统一走单引号字面量 + 单引号加倍转义，不做类型推断：HANA 的 NVARCHAR 列
//!      跟字符串比较没问题，Doris 的 WHERE 也能吃同一份文本（改写成反引号即可）。

use anyhow::{bail, Result};
use chrono::{Datelike, Local, NaiveDate};
use serde_json::Value;
use std::collections::HashMap;

/// 参数名 → 值列表。单值参数也当成一项的列表，渲染时 `('v')` 与 `'v'` 都能用。
pub type Params = HashMap<String, Vec<String>>;

/// 把请求体里的 `{"docs": "A"} | {"docs": ["A","B"]} | {"n": 3}` 统一成 Params
pub fn from_json(v: &Value) -> Params {
    let mut out: Params = HashMap::new();
    let Some(obj) = v.as_object() else {
        return out;
    };
    for (k, val) in obj {
        let vals: Vec<String> = match val {
            Value::String(s) => vec![s.clone()],
            Value::Number(n) => vec![n.to_string()],
            Value::Bool(b) => vec![b.to_string()],
            Value::Array(a) => a
                .iter()
                .map(|x| match x {
                    Value::String(s) => s.clone(),
                    other => other.to_string().trim_matches('"').to_string(),
                })
                .collect(),
            Value::Null => Vec::new(),
            other => vec![other.to_string()],
        };
        out.insert(k.clone(), vals);
    }
    out
}

pub fn from_json_str(s: &str) -> Params {
    match serde_json::from_str::<Value>(s) {
        Ok(v) => from_json(&v),
        Err(_) => Params::new(),
    }
}

pub fn to_json(p: &Params) -> String {
    let mut m = serde_json::Map::new();
    for (k, v) in p {
        m.insert(k.clone(), serde_json::json!(v));
    }
    serde_json::to_string(&Value::Object(m)).unwrap_or_else(|_| "{}".into())
}

fn quote(v: &str, mysql_like: bool) -> String {
    if mysql_like {
        crate::sql_literal::mysql_literal(v)
    } else {
        format!("'{}'", v.replace('\'', "''"))
    }
}

/// 渲染一条带 `:name` 占位符的 SQL。params 为空时原样返回（不扫描，零成本）。
pub fn render(sql: &str, params: &Params) -> Result<String> {
    render_mode(sql, params, false)
}

/// 按目标方言渲染。`mysql_like=true` 时按 MySQL/Doris 默认字符串规则同时转义
/// 反斜杠；HANA 不把反斜杠当转义符，必须走 `mysql_like=false` 保留原始值。
pub fn render_mode(sql: &str, params: &Params, mysql_like: bool) -> Result<String> {
    // 只有「没传参数」才走快路径。传了参数就必须扫完：
    // SQL 里一个 `:` 都没有，属于「传了参数一个都没用上」，要报错而不是静默跑全量。
    if params.is_empty() {
        return Ok(sql.to_string());
    }
    let bytes: Vec<char> = sql.chars().collect();
    let mut out = String::with_capacity(sql.len() + 64);
    let mut i = 0usize;
    let mut in_str = false;
    let mut used: Vec<String> = Vec::new();
    while i < bytes.len() {
        let c = bytes[i];
        if in_str {
            out.push(c);
            if c == '\'' {
                // '' 是转义的单引号，不结束字符串
                if i + 1 < bytes.len() && bytes[i + 1] == '\'' {
                    out.push('\'');
                    i += 2;
                    continue;
                }
                in_str = false;
            }
            i += 1;
            continue;
        }
        if c == '\'' {
            in_str = true;
            out.push(c);
            i += 1;
            continue;
        }
        if c == ':' {
            // :: 是类型转换，别碰
            if i + 1 < bytes.len() && bytes[i + 1] == ':' {
                out.push(':');
                out.push(':');
                i += 2;
                continue;
            }
            // 取标识符
            let mut j = i + 1;
            if j < bytes.len() && (bytes[j].is_alphabetic() || bytes[j] == '_') {
                j += 1;
                while j < bytes.len() && (bytes[j].is_alphanumeric() || bytes[j] == '_') {
                    j += 1;
                }
                let name: String = bytes[i + 1..j].iter().collect();
                if let Some(vals) = params.get(&name) {
                    if vals.is_empty() {
                        bail!("参数 :{name} 的值是空列表，无法拼进 WHERE");
                    }
                    let joined = vals
                        .iter()
                        .map(|v| quote(v, mysql_like))
                        .collect::<Vec<_>>()
                        .join(",");
                    out.push_str(&joined);
                    used.push(name);
                    i = j;
                    continue;
                }
                // 不认识的占位符：原样保留
                out.push(':');
                out.push_str(&name);
                i = j;
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    if used.is_empty() {
        // 传了参数但一个都没用上，多半是任务里写错了名字
        let names: Vec<&str> = params.keys().map(|s| s.as_str()).collect();
        bail!(
            "WHERE 里没有用到任何参数，但传了 {}。检查占位符名字是不是写成了 :xxx（例如 :docs）",
            names.join(", ")
        );
    }
    Ok(out)
}

/// 运行时时间占位符：不写死在任务里，每次开跑按「那一刻」算。
///
/// 有了它，一个 `*/15 * * * *` 的任务就可以写
/// `H_BUDAT >= ':prev_month_begin' AND H_BUDAT < ':next_month_begin'`，
/// 永远覆盖「本月 + 上月」，不用每月改一次 WHERE。
///
/// 支持的名字（都渲染成单引号字符串）：
///
/// | 占位符 | 例子（2026-11-14 跑） | 说明 |
/// |---|---|---|
/// | `:today` / `:yesterday` / `:tomorrow` | `20261114` | YYYYMMDD |
/// | `:ym` / `:ym_prev` | `202611` / `202610` | YYYYMM |
/// | `:month_begin` / `:prev_month_begin` / `:next_month_begin` | `20261101` | YYYYMMDD |
/// | `:gjahr` / `:gjahr_prev` | `2026` / `2026` | 四位年份 |
/// | `:poper` / `:poper_prev` | `011` / `010` | SAP 期间，三位 |
/// | `:periods` | `'2026011','2026010'` | `GJAHR\|\|POPER`，本月 + 上月 |
/// | `:pkey` | `'2026011'` | 只本月 |
/// | `:months` | `'202611','202610'` | YYYYMM，本月 + 上月 |
/// | `:months3_begin` | `'20260901'` | 往前第 3 个月的 1 号（「近 3 个月」窗口起点） |
///
/// 只给 SQL 里**真正出现过**的名字生成值：多塞参数会撞上 render() 的
/// 「传了参数一个都没用上」检查。
pub fn time_params(sql: &str, now: chrono::DateTime<Local>) -> Params {
    let d = now.date_naive();
    let mb = NaiveDate::from_ymd_opt(d.year(), d.month(), 1).unwrap_or(d);
    let pmb = shift_months(mb, -1);
    let nmb = shift_months(mb, 1);
    let day = |x: NaiveDate| x.format("%Y%m%d").to_string();
    let ym = |x: NaiveDate| x.format("%Y%m").to_string();
    let poper = |x: NaiveDate| format!("{:03}", x.month());
    let periods = vec![
        format!("{}{}", d.format("%Y"), poper(d)),
        format!("{}{}", pmb.format("%Y"), poper(pmb)),
    ];
    let pkey = format!("{}{}", d.format("%Y"), poper(d));
    let months = vec![ym(d), ym(pmb)];
    // 「近 3 个月」的窗口起点：往前数第 3 个月的 1 号。11 月跑 → 20260901，
    // 也就是覆盖 9、10、11 三个自然月。写死在任务里就会每月过期，所以做成占位符。
    let months3_begin = shift_months(mb, -2);
    let one = |s: String| vec![s];

    let mut kv: Vec<(&str, Vec<String>)> = vec![
        ("today", one(day(d))),
        ("yesterday", one(day(d.pred_opt().unwrap_or(d)))),
        ("tomorrow", one(day(d.succ_opt().unwrap_or(d)))),
        ("ym", one(ym(d))),
        ("ym_prev", one(ym(pmb))),
        ("month_begin", one(day(mb))),
        ("prev_month_begin", one(day(pmb))),
        ("next_month_begin", one(day(nmb))),
        ("gjahr", one(d.format("%Y").to_string())),
        ("gjahr_prev", one(pmb.format("%Y").to_string())),
        ("poper", one(poper(d))),
        ("poper_prev", one(poper(pmb))),
        ("periods", periods),
        ("pkey", one(pkey)),
        ("months", months),
        ("months3_begin", one(day(months3_begin))),
    ];
    kv.retain(|(k, _)| wants(sql, k));
    kv.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

/// `sql` 里是否出现了 `:name`（右边不是更多标识符字符，避免 `:ym` 命中 `:ym_prev`）。
fn wants(sql: &str, name: &str) -> bool {
    let needle = format!(":{name}");
    let mut from = 0usize;
    while let Some(p) = sql[from..].find(&needle) {
        let idx = from + p;
        let after = sql[idx + needle.len()..].chars().next();
        if !matches!(after, Some(c) if c.is_alphanumeric() || c == '_') {
            return true;
        }
        from = idx + needle.len();
    }
    false
}

fn shift_months(d: NaiveDate, delta: i32) -> NaiveDate {
    let m0 = d.year() * 12 + d.month0() as i32 + delta;
    let (y, m) = (m0.div_euclid(12), m0.rem_euclid(12) as u32 + 1);
    NaiveDate::from_ymd_opt(y, m, 1).unwrap_or(d)
}

/// 渲染 = 时间占位符 + 本次调用显式传的参数（显式优先，同名可覆盖）。
pub fn render_at(sql: &str, params: &Params, now: chrono::DateTime<Local>) -> Result<String> {
    render_at_mode(sql, params, now, false)
}

/// MySQL/Doris 目标（Data API、MySQL 源）用：反斜杠也按默认 MySQL 规则转义。
pub fn render_at_mysql(sql: &str, params: &Params, now: chrono::DateTime<Local>) -> Result<String> {
    render_at_mode(sql, params, now, true)
}

pub fn render_at_mode(
    sql: &str,
    params: &Params,
    now: chrono::DateTime<Local>,
    mysql_like: bool,
) -> Result<String> {
    let mut all = time_params(sql, now);
    for (k, v) in params {
        all.insert(k.clone(), v.clone());
    }
    render_mode(sql, &all, mysql_like)
}

/// 宽松版：允许「传了参数但这句 SQL 一个没用上」。
///
/// 关联同步里每个子表自己的 WHERE 只有 `"MANDT" = '800'`，真正用到 `:docs` 的
/// 是主表那半句（被拼成 `IN (SELECT … WHERE … IN (:docs))`）。子表这句单独渲染时
/// 用严格版会直接报「没有用到任何参数」，所以子表这一层必须走宽松版；
/// 主表那句仍然走 `render_at`，参数拼错照样能被抓住。
pub fn render_at_lenient(
    sql: &str,
    params: &Params,
    now: chrono::DateTime<Local>,
) -> Result<String> {
    render_at_lenient_mode(sql, params, now, false)
}

/// 宽松版 MySQL/Doris 方言。
pub fn render_at_lenient_mysql(
    sql: &str,
    params: &Params,
    now: chrono::DateTime<Local>,
) -> Result<String> {
    render_at_lenient_mode(sql, params, now, true)
}

pub fn render_at_lenient_mode(
    sql: &str,
    params: &Params,
    now: chrono::DateTime<Local>,
    mysql_like: bool,
) -> Result<String> {
    let mut all: Params = Params::new();
    for (k, v) in time_params(sql, now) {
        all.insert(k, v);
    }
    for (k, v) in params {
        // 只补真正出现的占位符，其余忽略
        if sql.contains(&format!(":{k}")) {
            all.insert(k.clone(), v.clone());
        }
    }
    if all.is_empty() {
        return Ok(sql.to_string());
    }
    render_mode(sql, &all, mysql_like)
}

// ---------------------------------------------------------------------------
// HANA WHERE -> Doris WHERE
//
// 与 tools-runtime/_d2x_params.py 的 to_doris 是同一套词法/语法规则，共用
// tools-runtime/test_doris_vectors.json 的测试向量，输出逐字节一致：
//   - 双引号标识符 `"X"` -> 反引号 `` `X` ``；去掉 `"SAPHANADB".` 源库前缀
//   - HANA 字符串拼接 `a || b || c` -> `CONCAT(a,b,c)`：Doris/MySQL 的 `||`
//     是逻辑 OR，原样下发到 `DELETE ... WHERE` 会把条件外的数据一起删掉；
//     只改写单引号字符串字面量之外的 `||`
//   - `TO_TIMESTAMP(expr, 'YYYYMMDDHH24MISS')` -> `STR_TO_DATE(expr, '%Y%m%d%H%i%s')`；
//     格式掩码不认识的保守保留原函数（Doris 执行时报错，而不是静默算错）
//   - 单引号字符串字面量内的一切原样保留
// 无法确定操作数边界的 `||` 输出 `__D2X_UNTRANSLATABLE_CONCAT__(...)` 标记，
// 让 Doris 在分析阶段直接拒绝整条 SQL（fail-closed），绝不留下裸 `||`。
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum TokKind {
    Ws,
    Str,
    QIdent,
    BIdent,
    Num,
    Ident,
    Op,
    Other,
}

#[derive(Clone)]
struct Tok {
    kind: TokKind,
    text: String,
}

fn is_ident_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_'
}

fn is_ident_cont(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '$' | '#')
}

fn doris_tokenize(sql: &str) -> Vec<Tok> {
    let chars: Vec<char> = sql.chars().collect();
    let n = chars.len();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < n {
        let c = chars[i];
        if c.is_whitespace() {
            let mut j = i + 1;
            while j < n && chars[j].is_whitespace() {
                j += 1;
            }
            out.push(Tok {
                kind: TokKind::Ws,
                text: chars[i..j].iter().collect(),
            });
            i = j;
            continue;
        }
        if c == '\'' {
            let mut j = i + 1;
            while j < n {
                if chars[j] == '\'' {
                    if j + 1 < n && chars[j + 1] == '\'' {
                        j += 2;
                        continue;
                    }
                    j += 1;
                    break;
                }
                j += 1;
            }
            out.push(Tok {
                kind: TokKind::Str,
                text: chars[i..j.min(n)].iter().collect(),
            });
            i = j;
            continue;
        }
        if c == '"' || c == '`' {
            let quote = c;
            let kind = if c == '"' {
                TokKind::QIdent
            } else {
                TokKind::BIdent
            };
            let mut j = i + 1;
            while j < n {
                if chars[j] == quote {
                    if j + 1 < n && chars[j + 1] == quote {
                        j += 2;
                        continue;
                    }
                    j += 1;
                    break;
                }
                j += 1;
            }
            out.push(Tok {
                kind,
                text: chars[i..j.min(n)].iter().collect(),
            });
            i = j;
            continue;
        }
        if c.is_ascii_digit() {
            let mut j = i + 1;
            while j < n && (chars[j].is_ascii_digit() || chars[j] == '.') {
                j += 1;
            }
            out.push(Tok {
                kind: TokKind::Num,
                text: chars[i..j].iter().collect(),
            });
            i = j;
            continue;
        }
        if is_ident_start(c) {
            let mut j = i + 1;
            while j < n && is_ident_cont(chars[j]) {
                j += 1;
            }
            out.push(Tok {
                kind: TokKind::Ident,
                text: chars[i..j].iter().collect(),
            });
            i = j;
            continue;
        }
        if i + 1 < n {
            let two: String = chars[i..i + 2].iter().collect();
            if matches!(two.as_str(), "||" | "<=" | ">=" | "<>" | "!=" | "::") {
                out.push(Tok {
                    kind: TokKind::Op,
                    text: two,
                });
                i += 2;
                continue;
            }
        }
        let kind = if "(),.+-*/%=<>;|:".contains(c) {
            TokKind::Op
        } else {
            TokKind::Other
        };
        out.push(Tok {
            kind,
            text: c.to_string(),
        });
        i += 1;
    }
    out
}

fn unquote_ident(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    if chars.len() >= 2
        && (chars[0] == '"' || chars[0] == '`')
        && chars[chars.len() - 1] == chars[0]
    {
        let q = chars[0];
        let inner: String = chars[1..chars.len() - 1].iter().collect();
        return inner.replace(&format!("{q}{q}"), &q.to_string());
    }
    raw.to_string()
}

fn quote_backtick(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

fn unquote_single(raw: &str) -> Option<String> {
    let chars: Vec<char> = raw.chars().collect();
    if chars.len() < 2 || chars[0] != '\'' || chars[chars.len() - 1] != '\'' {
        return None;
    }
    let mut out = String::new();
    let mut i = 1usize;
    let n = chars.len() - 1;
    while i < n {
        let c = chars[i];
        if c == '\'' {
            if i + 1 < n && chars[i + 1] == '\'' {
                out.push('\'');
                i += 2;
                continue;
            }
            return None;
        }
        out.push(c);
        i += 1;
    }
    Some(out)
}

fn split_top_level(s: &str) -> Vec<String> {
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    let mut parts = Vec::new();
    let mut buf = String::new();
    let mut depth: i32 = 0;
    let mut i = 0usize;
    while i < n {
        let c = chars[i];
        if c == '\'' {
            let mut j = i + 1;
            while j < n {
                if chars[j] == '\'' {
                    if j + 1 < n && chars[j + 1] == '\'' {
                        j += 2;
                        continue;
                    }
                    j += 1;
                    break;
                }
                j += 1;
            }
            buf.extend(&chars[i..j.min(n)]);
            i = j;
            continue;
        }
        if c == '"' || c == '`' {
            let q = c;
            let mut j = i + 1;
            while j < n {
                if chars[j] == q {
                    if j + 1 < n && chars[j + 1] == q {
                        j += 2;
                        continue;
                    }
                    j += 1;
                    break;
                }
                j += 1;
            }
            buf.extend(&chars[i..j.min(n)]);
            i = j;
            continue;
        }
        if c == '(' {
            depth += 1;
        } else if c == ')' {
            depth -= 1;
        } else if c == ',' && depth == 0 {
            parts.push(std::mem::take(&mut buf));
            i += 1;
            continue;
        }
        buf.push(c);
        i += 1;
    }
    parts.push(buf);
    parts
}

/// HANA 时间格式掩码 -> MySQL/Doris STR_TO_DATE 格式；有不认识的字母返回 None。
fn translate_mask(mask: &str) -> Option<String> {
    if !mask.is_ascii() {
        return None;
    }
    const TOKENS: &[(&str, &str)] = &[
        ("YYYY", "%Y"),
        ("HH24", "%H"),
        ("HH12", "%h"),
        ("YY", "%y"),
        ("MM", "%m"),
        ("DD", "%d"),
        ("HH", "%H"),
        ("MI", "%i"),
        ("SS", "%s"),
        ("FF", "%f"),
    ];
    let up = mask.to_ascii_uppercase();
    let bytes = up.as_bytes();
    let mut i = 0usize;
    let mut out = String::new();
    while i < bytes.len() {
        let c = bytes[i] as char;
        if c == '%' {
            out.push_str("%%");
            i += 1;
            continue;
        }
        if c.is_ascii_alphabetic() {
            let mut matched = false;
            for (k, v) in TOKENS {
                if up[i..].starts_with(k) {
                    out.push_str(v);
                    i += k.len();
                    matched = true;
                    break;
                }
            }
            if !matched {
                return None;
            }
            continue;
        }
        out.push(c);
        i += 1;
    }
    Some(out)
}

/// HANA 单参数 `TO_TIMESTAMP('...')` 的格式推断；不认识返回 None。
fn single_timestamp_mask(raw: &str) -> Option<&'static str> {
    let s = unquote_single(raw)?;
    let chars: Vec<char> = s.chars().collect();
    if chars.len() == 14 && chars.iter().all(|c| c.is_ascii_digit()) {
        return Some("%Y%m%d%H%i%s");
    }
    if chars.len() == 8 && chars.iter().all(|c| c.is_ascii_digit()) {
        return Some("%Y%m%d");
    }
    if chars.len() == 19
        && chars[4] == '-'
        && chars[7] == '-'
        && (chars[10] == ' ' || chars[10] == 'T')
        && chars[13] == ':'
        && chars[16] == ':'
    {
        let digit_positions = [0usize, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18];
        if digit_positions.iter().all(|&k| chars[k].is_ascii_digit()) {
            return Some(if chars[10] == 'T' {
                "%Y-%m-%dT%H:%i:%s"
            } else {
                "%Y-%m-%d %H:%i:%s"
            });
        }
    }
    None
}

fn translate_to_timestamp(name: &str, inner: &str) -> String {
    let args: Vec<String> = split_top_level(inner)
        .into_iter()
        .map(|s| s.trim().to_string())
        .collect();
    let unchanged = format!("{name}({inner})");
    if args.len() == 2 {
        let raw_mask = &args[1];
        if raw_mask.len() >= 2 && raw_mask.starts_with('\'') && raw_mask.ends_with('\'') {
            if let Some(mask) = unquote_single(raw_mask) {
                if let Some(fmt) = translate_mask(&mask) {
                    return format!("STR_TO_DATE({},'{}')", args[0], fmt);
                }
            }
        }
        return unchanged;
    }
    if args.len() == 1 {
        if let Some(fmt) = single_timestamp_mask(&args[0]) {
            return format!("STR_TO_DATE({},'{}')", args[0], fmt);
        }
    }
    unchanged
}

fn is_saphanadb(tok: &Tok) -> bool {
    match tok.kind {
        TokKind::Ident => tok.text.eq_ignore_ascii_case("SAPHANADB"),
        TokKind::QIdent | TokKind::BIdent => {
            unquote_ident(&tok.text).eq_ignore_ascii_case("SAPHANADB")
        }
        _ => false,
    }
}

fn skip_ws(toks: &[Tok], mut pos: usize) -> usize {
    while pos < toks.len() && toks[pos].kind == TokKind::Ws {
        pos += 1;
    }
    pos
}

fn tok_is_op(tok: &Tok, s: &str) -> bool {
    tok.kind == TokKind::Op && tok.text == s
}

fn is_ident_like(tok: &Tok) -> bool {
    matches!(tok.kind, TokKind::Ident | TokKind::QIdent | TokKind::BIdent)
}

/// `SAPHANADB.` 后紧跟标识符时返回该标识符的位置（用于去掉源库前缀）。
fn after_saphanadb(toks: &[Tok], pos: usize) -> Option<usize> {
    let q = skip_ws(toks, pos + 1);
    if q < toks.len() && tok_is_op(&toks[q], ".") {
        let r = skip_ws(toks, q + 1);
        if r < toks.len() && is_ident_like(&toks[r]) {
            return Some(r);
        }
    }
    None
}

/// 接上后续 `.ident` / `."ident"` / `` .`ident` `` 限定名。
fn qualify(toks: &[Tok], mut pos: usize, mut base: String) -> (usize, String) {
    let n = toks.len();
    while pos + 1 < n && tok_is_op(&toks[pos], ".") && is_ident_like(&toks[pos + 1]) {
        let t = &toks[pos + 1];
        if t.kind == TokKind::QIdent {
            base.push('.');
            base.push_str(&quote_backtick(&unquote_ident(&t.text)));
        } else {
            base.push('.');
            base.push_str(&t.text);
        }
        pos += 2;
    }
    (pos, base)
}

/// 尝试解析一个“原子”表达式；失败不消费（返回 None）。
fn try_atom(toks: &[Tok], pos: usize) -> Option<(usize, String)> {
    let n = toks.len();
    if pos >= n {
        return None;
    }
    let tok = &toks[pos];
    match tok.kind {
        TokKind::Str | TokKind::Num => Some((pos + 1, tok.text.clone())),
        TokKind::Other if tok.text == "?" => Some((pos + 1, tok.text.clone())),
        TokKind::Op if tok.text == ":" => {
            if pos + 1 < n && toks[pos + 1].kind == TokKind::Ident {
                return Some((pos + 2, format!(":{}", toks[pos + 1].text)));
            }
            None
        }
        TokKind::Op if tok.text == "(" => {
            let (p, inner) = parse_seq(toks, pos + 1, n, true);
            if p < n && tok_is_op(&toks[p], ")") {
                return Some((p + 1, format!("({inner})")));
            }
            None
        }
        TokKind::Ident | TokKind::QIdent | TokKind::BIdent => {
            // 去掉 HANA 源库前缀 "SAPHANADB". / SAPHANADB.
            if is_saphanadb(tok) {
                if let Some(r) = after_saphanadb(toks, pos) {
                    return try_atom(toks, r);
                }
            }
            let base = if tok.kind == TokKind::QIdent {
                quote_backtick(&unquote_ident(&tok.text))
            } else {
                tok.text.clone()
            };
            // CASE ... END 整体作为一个操作数（内部的 || 递归改写）
            if tok.kind == TokKind::Ident && tok.text.eq_ignore_ascii_case("CASE") {
                let mut depth = 0i32;
                let mut end = None;
                let mut j = pos;
                while j < n {
                    if toks[j].kind == TokKind::Ident {
                        if toks[j].text.eq_ignore_ascii_case("CASE") {
                            depth += 1;
                        } else if toks[j].text.eq_ignore_ascii_case("END") {
                            depth -= 1;
                            if depth == 0 {
                                end = Some(j);
                                break;
                            }
                        }
                    }
                    j += 1;
                }
                let end = end?;
                let (_, inner) = parse_seq(toks, pos + 1, end, false);
                return Some((end + 1, format!("{}{}{}", tok.text, inner, toks[end].text)));
            }
            // 函数调用：ident(...)；函数名与左括号之间不允许空白
            if tok.kind == TokKind::Ident && pos + 1 < n && tok_is_op(&toks[pos + 1], "(") {
                let (p, inner) = parse_seq(toks, pos + 2, n, true);
                if p < n && tok_is_op(&toks[p], ")") {
                    if tok.text.eq_ignore_ascii_case("TO_TIMESTAMP") {
                        return Some((p + 1, translate_to_timestamp(&tok.text, &inner)));
                    }
                    return Some((p + 1, format!("{}({})", tok.text, inner)));
                }
            }
            // 限定名 schema.table(.column)
            if pos + 1 < n
                && tok_is_op(&toks[pos + 1], ".")
                && pos + 2 < n
                && is_ident_like(&toks[pos + 2])
            {
                return Some(qualify(toks, pos + 1, base));
            }
            Some((pos + 1, base))
        }
        _ => None,
    }
}

/// 原子 + 可选算术项（+ - * / %）：HANA 中算术优先级高于 ||，所以
/// `A + B || C` 等价于 `(A + B) || C`。
fn try_operand(toks: &[Tok], pos: usize) -> Option<(usize, String)> {
    let (mut p, mut text) = try_atom(toks, pos)?;
    let n = toks.len();
    loop {
        let q = skip_ws(toks, p);
        if q >= n
            || toks[q].kind != TokKind::Op
            || !matches!(toks[q].text.as_str(), "+" | "-" | "*" | "/" | "%")
        {
            break;
        }
        let r = skip_ws(toks, q + 1);
        let Some((p2, rhs)) = try_atom(toks, r) else {
            break;
        };
        for t in &toks[p..q] {
            if t.kind == TokKind::Ws {
                text.push_str(&t.text);
            }
        }
        text.push_str(&toks[q].text);
        for t in &toks[q + 1..r] {
            if t.kind == TokKind::Ws {
                text.push_str(&t.text);
            }
        }
        text.push_str(&rhs);
        p = p2;
    }
    Some((p, text))
}

/// `CONCAT(a,b)` 作为操作数时拆成 `[a,b]`，避免 `CONCAT(CONCAT(a,b),c)` 套娃。
fn flatten_concat(text: &str) -> Option<Vec<String>> {
    if !(text.starts_with("CONCAT(") && text.ends_with(')')) {
        return None;
    }
    let inner = &text["CONCAT(".len()..text.len() - 1];
    let chars: Vec<char> = inner.chars().collect();
    let n = chars.len();
    let mut depth: i32 = 0;
    let mut i = 0usize;
    while i < n {
        let c = chars[i];
        if c == '\'' {
            let mut j = i + 1;
            while j < n {
                if chars[j] == '\'' {
                    if j + 1 < n && chars[j + 1] == '\'' {
                        j += 2;
                        continue;
                    }
                    j += 1;
                    break;
                }
                j += 1;
            }
            i = j;
            continue;
        }
        if c == '"' || c == '`' {
            let q = c;
            let mut j = i + 1;
            while j < n {
                if chars[j] == q {
                    if j + 1 < n && chars[j + 1] == q {
                        j += 2;
                        continue;
                    }
                    j += 1;
                    break;
                }
                j += 1;
            }
            i = j;
            continue;
        }
        if c == '(' {
            depth += 1;
        } else if c == ')' {
            depth -= 1;
            if depth < 0 {
                return None;
            }
        }
        i += 1;
    }
    if depth != 0 {
        return None;
    }
    Some(
        split_top_level(inner)
            .into_iter()
            .map(|s| s.trim().to_string())
            .collect(),
    )
}

fn concat_parts(parts: &[String]) -> String {
    let mut flat: Vec<String> = Vec::new();
    for part in parts {
        if let Some(inner) = flatten_concat(part) {
            flat.extend(inner);
        } else {
            flat.push(part.clone());
        }
    }
    format!("CONCAT({})", flat.join(","))
}

fn untranslatable_marker(toks: &[Tok], pos: usize, end: usize) -> String {
    let raw: String = toks[pos..end.min(toks.len())]
        .iter()
        .map(|t| t.text.as_str())
        .collect();
    format!("__D2X_UNTRANSLATABLE_CONCAT__({raw})")
}

/// 解析 `a || b || c` 链；右侧操作数无法识别时输出 fail-closed 标记。
fn try_chain(toks: &[Tok], pos: usize) -> Option<(usize, String)> {
    let (mut p, first) = try_operand(toks, pos)?;
    let mut parts = vec![first];
    let n = toks.len();
    loop {
        let q = skip_ws(toks, p);
        if q >= n || !tok_is_op(&toks[q], "||") {
            break;
        }
        let r = skip_ws(toks, q + 1);
        match try_operand(toks, r) {
            Some((p2, rhs)) => {
                parts.push(rhs);
                p = p2;
            }
            None => {
                let mut end = r;
                if end < n {
                    end += 1;
                }
                return Some((end, untranslatable_marker(toks, pos, end)));
            }
        }
    }
    if parts.len() == 1 {
        Some((p, parts.pop().unwrap_or_default()))
    } else {
        Some((p, concat_parts(&parts)))
    }
}

/// 顺序改写 `[pos, end)` 内的 token；返回 (新位置, 输出文本)。
fn parse_seq(toks: &[Tok], mut pos: usize, end: usize, stop_paren: bool) -> (usize, String) {
    let mut out = String::new();
    let n = end.min(toks.len());
    while pos < n {
        let tok = &toks[pos];
        if stop_paren && tok_is_op(tok, ")") {
            break;
        }
        if tok.kind == TokKind::Ws {
            out.push_str(&tok.text);
            pos += 1;
            continue;
        }
        match try_chain(toks, pos) {
            Some((p, text)) => {
                out.push_str(&text);
                pos = p;
            }
            None => {
                out.push_str(&tok.text);
                pos += 1;
            }
        }
    }
    (pos, out)
}

/// 把源端 HANA WHERE 翻成 Doris 能执行的形式（供 `delete_before` 的 DELETE 等使用）。
///
/// 双引号标识符 -> 反引号；去掉 `"SAPHANADB".` 前缀；`||` -> `CONCAT(...)`；
/// `TO_TIMESTAMP` -> `STR_TO_DATE`。与 Python `_d2x_params.to_doris` 共用
/// `tools-runtime/test_doris_vectors.json` 向量。无法安全翻译的 `||` 输出
/// `__D2X_UNTRANSLATABLE_CONCAT__(...)` 让 Doris 直接报错，绝不留下裸 `||`。
pub fn to_doris(sql: &str) -> String {
    if sql.is_empty() {
        return String::new();
    }
    let toks = doris_tokenize(sql);
    let (_, out) = parse_seq(&toks, 0, toks.len(), false);
    // 最后兜底：输出里若还残留单引号外的 ||，包进 fail-closed 标记
    if !out.starts_with("__D2X_UNTRANSLATABLE_CONCAT__(")
        && doris_tokenize(&out)
            .iter()
            .any(|t| t.kind == TokKind::Op && t.text == "||")
    {
        return format!("__D2X_UNTRANSLATABLE_CONCAT__({out})");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn p(v: Value) -> Params {
        from_json(&v)
    }

    #[test]
    fn single_and_multi() {
        let par = p(json!({"docs": ["A", "B"]}));
        assert_eq!(
            render("\"VBELN\" IN (:docs)", &par).unwrap(),
            "\"VBELN\" IN ('A','B')"
        );
        let one = p(json!({"docs": "A"}));
        assert_eq!(
            render("\"VBELN\" = :docs", &one).unwrap(),
            "\"VBELN\" = 'A'"
        );
    }

    #[test]
    fn keeps_strings_and_casts() {
        let par = p(json!({"docs": "A"}));
        let sql = "'12:30:00' AND CAST(X AS NVARCHAR(2)) || :docs";
        assert_eq!(
            render(sql, &par).unwrap(),
            "'12:30:00' AND CAST(X AS NVARCHAR(2)) || 'A'"
        );
    }

    #[test]
    fn unknown_placeholder_untouched() {
        let par = p(json!({"docs": "A"}));
        assert_eq!(
            render("X = :other AND Y = :docs", &par).unwrap(),
            "X = :other AND Y = 'A'"
        );
    }

    #[test]
    fn quotes_escaped() {
        let par = p(json!({"docs": "O'Brien"}));
        assert_eq!(render("N = :docs", &par).unwrap(), "N = 'O''Brien'");
    }

    #[test]
    fn mysql_dialect_escapes_backslash_without_changing_hana_values() {
        let par = p(json!({"docs": r"a\b'c"}));
        assert_eq!(
            render_mode("N = :docs", &par, true).unwrap(),
            r"N = 'a\\b''c'"
        );
        assert_eq!(
            render_mode("N = :docs", &par, false).unwrap(),
            r"N = 'a\b''c'"
        );
        assert_eq!(
            render_at_mysql("N = :docs", &par, Local::now()).unwrap(),
            r"N = 'a\\b''c'"
        );
    }

    #[test]
    fn time_tokens_cover_month_window() {
        let now = chrono::NaiveDate::from_ymd_opt(2026, 11, 14)
            .unwrap()
            .and_hms_opt(9, 0, 0)
            .unwrap();
        let now = chrono::TimeZone::from_local_datetime(&Local, &now).unwrap();
        // 注意：占位符要写在引号外面——写在 '...' 里 render() 按规矩不替换。
        let sql = "\"H_BUDAT\" >= :prev_month_begin AND \"H_BUDAT\" < :next_month_begin";
        assert_eq!(
            render_at(sql, &Params::new(), now).unwrap(),
            "\"H_BUDAT\" >= '20261001' AND \"H_BUDAT\" < '20261201'"
        );
        // :ym 不能把 :ym_prev 吃掉
        assert_eq!(
            render_at("A = :ym AND B = :ym_prev", &Params::new(), now).unwrap(),
            "A = '202611' AND B = '202610'"
        );
        // 期间列表 = 本月 + 上月，拼成 GJAHR||POPER
        assert_eq!(
            render_at("X IN (:periods)", &Params::new(), now).unwrap(),
            "X IN ('2026011','2026010')"
        );
        assert_eq!(
            render_at("Z IN (:months)", &Params::new(), now).unwrap(),
            "Z IN ('202611','202610')"
        );
        // 近 3 个月窗口起点：11 月跑 → 9 月 1 日
        assert_eq!(
            render_at("D >= :months3_begin", &Params::new(), now).unwrap(),
            "D >= '20260901'"
        );
    }

    #[test]
    fn months3_begin_crosses_year() {
        let now = chrono::NaiveDate::from_ymd_opt(2026, 2, 20)
            .unwrap()
            .and_hms_opt(8, 0, 0)
            .unwrap();
        let now = chrono::TimeZone::from_local_datetime(&Local, &now).unwrap();
        // 2 月跑 → 近 3 个月 = 2025-12、2026-01、2026-02
        assert_eq!(
            render_at("D >= :months3_begin", &Params::new(), now).unwrap(),
            "D >= '20251201'"
        );
    }

    #[test]
    fn time_tokens_cross_year() {
        let now = chrono::NaiveDate::from_ymd_opt(2026, 1, 5)
            .unwrap()
            .and_hms_opt(0, 5, 0)
            .unwrap();
        let now = chrono::TimeZone::from_local_datetime(&Local, &now).unwrap();
        assert_eq!(
            render_at("X IN (:periods)", &Params::new(), now).unwrap(),
            "X IN ('2026001','2025012')"
        );
        assert_eq!(
            render_at("Y >= :prev_month_begin", &Params::new(), now).unwrap(),
            "Y >= '20251201'"
        );
    }

    #[test]
    fn explicit_param_wins_over_time_token() {
        let now = chrono::NaiveDate::from_ymd_opt(2026, 11, 14)
            .unwrap()
            .and_hms_opt(0, 0, 0)
            .unwrap();
        let now = chrono::TimeZone::from_local_datetime(&Local, &now).unwrap();
        let par = p(json!({"today": "19990101"}));
        assert_eq!(
            render_at("D = :today", &par, now).unwrap(),
            "D = '19990101'"
        );
    }

    #[test]
    fn unused_param_is_an_error() {
        let par = p(json!({"doc": "A"}));
        assert!(render("N = 1", &par).is_err());
    }

    #[test]
    fn doris_identifiers() {
        assert_eq!(
            to_doris("MANDT='800' AND \"VBELN\" IN ('A')"),
            "MANDT='800' AND `VBELN` IN ('A')"
        );
        // 值里的双引号保持原样
        assert_eq!(to_doris("X = 'a\"b'"), "X = 'a\"b'");
    }

    /// 与 tools-runtime/_d2x_params.py 共用的 HANA -> Doris 测试向量：
    /// 同一输入必须逐字节输出同一 expected，且对 expected 再跑一次必须幂等。
    #[test]
    fn doris_vectors_shared_with_python() {
        let raw = include_str!("../../../../tools-runtime/test_doris_vectors.json");
        let v: Value = serde_json::from_str(raw).expect("解析 test_doris_vectors.json 失败");
        let vectors = v["vectors"].as_array().expect("vectors 必须是数组");
        assert!(vectors.len() >= 20, "共享向量数量异常");
        for case in vectors {
            let name = case["name"].as_str().unwrap_or("?");
            let input = case["input"].as_str().unwrap_or("");
            let expected = case["expected"].as_str().unwrap_or("");
            assert_eq!(to_doris(input), expected, "vector {name} 输入 {input:?}");
            assert_eq!(to_doris(expected), expected, "vector {name} 幂等性失败");
        }
        let empty = &v["empty_input"];
        assert_eq!(
            to_doris(empty["input"].as_str().unwrap_or("")),
            empty["expected"].as_str().unwrap_or("")
        );
        // 无法安全翻译的 || 必须留下 fail-closed 标记，绝不能原样保留裸 ||
        for case in v["reject_vectors"]
            .as_array()
            .expect("reject_vectors 必须是数组")
        {
            let name = case["name"].as_str().unwrap_or("?");
            let input = case["input"].as_str().unwrap_or("");
            let out = to_doris(input);
            assert!(
                out.starts_with("__D2X_UNTRANSLATABLE_CONCAT__("),
                "reject vector {name} 应 fail-closed，实际输出 {out:?}"
            );
        }
    }

    #[test]
    fn doris_concat_chain_and_timestamp_examples() {
        // 链式拼接：A||B||C -> CONCAT(A,B,C)（只改单引号外的 ||）
        assert_eq!(to_doris("A || B || C"), "CONCAT(A,B,C)");
        assert_eq!(to_doris("\"A\" || B"), "CONCAT(`A`,B)");
        assert_eq!(to_doris("'a||b'"), "'a||b'");
        assert_eq!(
            to_doris("TO_TIMESTAMP('20260101120000','YYYYMMDDHH24MISS')"),
            "STR_TO_DATE('20260101120000','%Y%m%d%H%i%s')"
        );
        // 已渲染的 :periods 口径：GJAHR||POPER 在 Doris 不再被当逻辑 OR
        assert_eq!(
            to_doris("\"GJAHR\"||\"POPER\" IN ('2026011','2026010')"),
            "CONCAT(`GJAHR`,`POPER`) IN ('2026011','2026010')"
        );
    }
}
