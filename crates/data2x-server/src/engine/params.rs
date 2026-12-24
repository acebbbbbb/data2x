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

/// 把 WHERE 里的双引号标识符改成反引号，供 Doris 侧执行 DELETE 用。
/// 值都在单引号里，不受影响。
pub fn to_doris(sql: &str) -> String {
    let mut out = String::with_capacity(sql.len());
    let mut in_str = false;
    let chars: Vec<char> = sql.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if in_str {
            out.push(c);
            if c == '\'' {
                if i + 1 < chars.len() && chars[i + 1] == '\'' {
                    out.push('\'');
                    i += 2;
                    continue;
                }
                in_str = false;
            }
            i += 1;
            continue;
        }
        match c {
            '\'' => {
                in_str = true;
                out.push(c);
            }
            '"' => out.push('`'),
            _ => out.push(c),
        }
        i += 1;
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
}
