//! 列表 cursor 分页公共模块（PAGE-01/02/03）。
//!
//! 目标契约见 `docs/audit/DATA2X_API_PAGINATION_CONTRACT.md`；客户端指纹/游标
//! 兼容层见 `web/src/lib/listPagination.ts`。本模块只负责：
//! - 查询串解析与严格白名单校验（legacy 仍按旧行为忽略未知参数）；
//! - `pagination=cursor` 游标 v1 的 base64url(JSON) 编解码与结构校验；
//! - 与 TS 完全一致的规范指纹原文 + FNV-1a 64-bit 16 位小写 hex；
//! - 日期真实日历日校验与半开区间上界（`to + 1 day`）；
//! - `PageError`/`ListError`：在保留 `{"error": "..."}` 的同时加法输出
//!   `code`/`field`，让调用方/测试能区分错误类型。
//!
//! 注意：这里的 `code`/`field` 只用于新 cursor 模式的 4xx/503 错误；旧 handler
//! 继续返回原来的 `ApiError` JSON（只有 `error`）。`ApiError` 本身未改动，
//! 以免影响其他模块/并行写入范围。

use crate::error::ApiError;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub const DEFAULT_LIMIT: usize = 50;
pub const MAX_LIMIT: usize = 200;
pub const KEYWORD_MAX_CHARS: usize = 200;
pub const CURSOR_VERSION: u8 = 1;
pub const CURSOR_MAX_LEN: usize = 4096;

pub const RUNS_ALL_SORT: &str = "started_at";
pub const RUNS_ALL_ORDER: &str = "desc";

pub const CURSOR_ENDPOINTS: [&str; 4] = ["jobs", "jobs-groups", "runs-all", "runs"];

/* ------------------------------- 错误类型 ------------------------------- */

/// 新 cursor 模式的错误：保留 `ApiError` 的 `{"error": ...}`，并加法携带
/// 稳定的 `code`（日志/测试用）与可选的 `field`（定位 query 参数）。
#[derive(Debug)]
pub struct PageError {
    pub status: StatusCode,
    pub code: &'static str,
    pub field: Option<String>,
    pub message: String,
    pub retry_after_ms: Option<u64>,
}

impl PageError {
    pub fn new(
        status: StatusCode,
        code: &'static str,
        field: Option<&str>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            status,
            code,
            field: field.map(str::to_string),
            message: message.into(),
            retry_after_ms: None,
        }
    }

    pub fn bad_request(
        code: &'static str,
        field: Option<&str>,
        message: impl Into<String>,
    ) -> Self {
        Self::new(StatusCode::BAD_REQUEST, code, field, message)
    }

    pub fn service_unavailable(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            retry_after_ms: Some(5_000),
            ..Self::new(StatusCode::SERVICE_UNAVAILABLE, code, None, message)
        }
    }
}

/// 列表 handler 的返回错误：SQLite 等内部错误继续走现有 `ApiError`；
/// 参数/游标/来源错误走带 `code` 的 `PageError`。
#[derive(Debug)]
pub enum ListError {
    Api(ApiError),
    Page(PageError),
}

impl From<ApiError> for ListError {
    fn from(value: ApiError) -> Self {
        Self::Api(value)
    }
}

impl From<PageError> for ListError {
    fn from(value: PageError) -> Self {
        Self::Page(value)
    }
}

pub type ListResult<T> = Result<T, ListError>;

impl IntoResponse for ListError {
    fn into_response(self) -> Response {
        match self {
            ListError::Api(e) => e.into_response(),
            ListError::Page(e) => {
                let mut body = serde_json::Map::new();
                body.insert("error".into(), Value::String(e.message));
                body.insert("code".into(), Value::String(e.code.to_string()));
                if let Some(field) = e.field {
                    body.insert("field".into(), Value::String(field));
                }
                let mut resp = (e.status, Json(Value::Object(body))).into_response();
                if let Some(ms) = e.retry_after_ms {
                    let secs = ms.div_ceil(1000).max(1).to_string();
                    if let Ok(v) = axum::http::HeaderValue::from_str(&secs) {
                        resp.headers_mut().insert("retry-after", v);
                    }
                }
                resp
            }
        }
    }
}

/* ----------------------------- 查询串解析 ----------------------------- */

/// 解析后的 query 参数列表（保留重复键与顺序，供严格白名单校验）。
#[derive(Debug, Default, Clone)]
pub struct QueryPairs {
    items: Vec<(String, String)>,
}

impl QueryPairs {
    /// 与现有 `dataapi.rs` / `metrics.rs` 同口径的 query 解码：`+` 视为空格，
    /// 百分号解码失败时回退原串（不 panic）。空片段跳过。
    pub fn parse(raw: Option<&str>) -> Self {
        let mut items = Vec::new();
        let Some(raw) = raw else {
            return Self { items };
        };
        let dec = |s: &str| {
            urlencoding::decode(&s.replace('+', " "))
                .map(|c| c.into_owned())
                .unwrap_or_else(|_| s.to_string())
        };
        for pair in raw.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k, v) = match pair.split_once('=') {
                Some((k, v)) => (k, v),
                None => (pair, ""),
            };
            items.push((dec(k), dec(v)));
        }
        Self { items }
    }

    /// 第一次出现的值（重复键由 `validate_strict` 拒绝）。
    pub fn get(&self, key: &str) -> Option<&str> {
        self.items
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    pub fn has(&self, key: &str) -> bool {
        self.items.iter().any(|(k, _)| k == key)
    }

    /// 某个键出现的次数（legacy 用于保持「重复字段 → 400」的旧解析行为）。
    pub fn count(&self, key: &str) -> usize {
        self.items.iter().filter(|(k, _)| k == key).count()
    }

    /// 新 cursor 模式：未知参数 → `400 unknown_parameter`；重复参数 →
    /// `400 duplicate_parameter`。legacy 模式不调用本函数（保持忽略未知参数）。
    pub fn validate_strict(&self, allowed: &[&str]) -> ListResult<()> {
        for (k, _) in &self.items {
            if !allowed.contains(&k.as_str()) {
                return Err(PageError::bad_request(
                    "unknown_parameter",
                    Some(k),
                    format!("不支持的查询参数：{k}"),
                )
                .into());
            }
        }
        let mut seen: HashSet<&str> = HashSet::new();
        for (k, _) in &self.items {
            if !seen.insert(k.as_str()) {
                return Err(PageError::bad_request(
                    "duplicate_parameter",
                    Some(k),
                    format!("查询参数重复：{k}"),
                )
                .into());
            }
        }
        Ok(())
    }
}

/// 根据 `pagination` 判定模式：缺省 → legacy；`cursor` → 新路径；其他 → 400。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaginationMode {
    Legacy,
    Cursor,
}

pub fn pagination_mode(q: &QueryPairs) -> ListResult<PaginationMode> {
    match q.get("pagination") {
        None => Ok(PaginationMode::Legacy),
        Some("cursor") => Ok(PaginationMode::Cursor),
        Some(other) => Err(PageError::bad_request(
            "invalid_pagination_mode",
            Some("pagination"),
            format!("pagination 仅支持 cursor（收到 {other:?}）"),
        )
        .into()),
    }
}

/// 新路径 limit：缺省 50；必须是 1..=200 的整数，否则 `400 invalid_limit`。
pub fn parse_limit(q: &QueryPairs) -> ListResult<usize> {
    let Some(raw) = q.get("limit") else {
        return Ok(DEFAULT_LIMIT);
    };
    let trimmed = raw.trim();
    let n: i64 = trimmed.parse().map_err(|_| {
        PageError::bad_request(
            "invalid_limit",
            Some("limit"),
            format!("limit 必须是 1..{MAX_LIMIT} 的整数"),
        )
    })?;
    if !(1..=MAX_LIMIT as i64).contains(&n) {
        return Err(PageError::bad_request(
            "invalid_limit",
            Some("limit"),
            format!("limit 必须在 1..{MAX_LIMIT} 之间"),
        )
        .into());
    }
    Ok(n as usize)
}

/// 新路径 keyword：trim；空串等同未传；超过 200 个 Unicode 标量 →
/// `400 invalid_keyword`（服务端不截断，避免「搜到的不是用户输入的词」）。
pub fn parse_keyword(q: &QueryPairs) -> ListResult<String> {
    let Some(raw) = q.get("keyword") else {
        return Ok(String::new());
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.chars().count() > KEYWORD_MAX_CHARS {
        return Err(PageError::bad_request(
            "invalid_keyword",
            Some("keyword"),
            format!("keyword 最多 {KEYWORD_MAX_CHARS} 个 Unicode 字符"),
        )
        .into());
    }
    Ok(trimmed.to_string())
}

/* ------------------------ 运行状态/日期等公共白名单 ------------------------ */

/// `/api/runs` 与 `/api/runs/all` 共用的状态筛选（与 `web/src/lib/runs.ts`
/// 的 `HistStatusFilter` 一致）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunStatusFilter {
    All,
    Ok,
    Fail,
    Running,
    Stopped,
}

impl RunStatusFilter {
    pub fn parse(raw: Option<&str>) -> ListResult<Self> {
        match raw {
            None | Some("") | Some("all") => Ok(Self::All),
            Some("ok") => Ok(Self::Ok),
            Some("fail") => Ok(Self::Fail),
            Some("running") => Ok(Self::Running),
            Some("stopped") => Ok(Self::Stopped),
            Some(other) => Err(PageError::bad_request(
                "invalid_status",
                Some("status"),
                format!("status 必须是 all|ok|fail|running|stopped（收到 {other:?}）"),
            )
            .into()),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Ok => "ok",
            Self::Fail => "fail",
            Self::Running => "running",
            Self::Stopped => "stopped",
        }
    }

    /// 固定 SQL `IN (...)` 片段；`All` 不产生谓词。
    pub fn sql_in(self) -> Option<&'static str> {
        match self {
            Self::All => None,
            Self::Ok => Some("('SUCCESS','SUCCEEDED')"),
            Self::Fail => Some("('FAILED')"),
            Self::Running => Some("('RUNNING','PENDING')"),
            Self::Stopped => Some("('STOPPED')"),
        }
    }
}

/// 严格日历日校验：必须是 `YYYY-MM-DD` 且真实存在（`2026-02-30` / `2024-02-30`
/// 不通过；`2024-02-29` 通过）；年份 0000 不接受。
pub fn is_calendar_day(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    if b.iter()
        .enumerate()
        .any(|(i, c)| i != 4 && i != 7 && !c.is_ascii_digit())
    {
        return false;
    }
    if &s[0..4] == "0000" {
        return false;
    }
    NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
}

/// 返回 `date` 的下一天（真实日历运算）；`9999-12-31` 无下一天 → `None`。
pub fn next_day(date: &str) -> Option<String> {
    let d = NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?;
    let next = d.succ_opt()?;
    // v1 日期是 4 位年份 YYYY-MM-DD；9999-12-31 没有可表示的下一天。
    if next.year() > 9999 {
        return None;
    }
    Some(format!(
        "{:04}-{:02}-{:02}",
        next.year(),
        next.month(),
        next.day()
    ))
}

/* --------------------------- 游标 v1 与指纹 --------------------------- */

/// 游标 `key` 里的标量：只接受 JSON 字符串、整数、null（与 TS
/// `CursorKeyPart = string | number | null` 对齐；拒绝 bool/对象/数组/浮点）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Scalar {
    Null,
    Int(i64),
    Str(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CursorToken {
    pub v: u8,
    pub endpoint: String,
    pub sort: String,
    pub order: String,
    pub fp: String,
    pub key: Vec<Scalar>,
}

pub fn sort_allowed(endpoint: &str, sort: &str) -> bool {
    match endpoint {
        "jobs" => matches!(sort, "updated_at" | "created_at" | "name" | "tables" | "id"),
        "jobs-groups" => matches!(sort, "default" | "name" | "tables"),
        "runs-all" => sort == RUNS_ALL_SORT,
        "runs" => matches!(sort, "started_at" | "id"),
        _ => false,
    }
}

fn invalid_cursor(message: impl Into<String>) -> PageError {
    PageError::bad_request("invalid_cursor", Some("cursor"), message)
}

/// 结构校验（与 TS `validateCursorToken` 对齐）：仅接受 v1；endpoint/sort/order
/// 必须在该 endpoint 的白名单内；`runs-all` 只接受 desc；fp 必须 16 位小写
/// hex；key 为 1..=8 个标量。
pub fn validate_token(token: &CursorToken) -> Result<(), &'static str> {
    if token.v != CURSOR_VERSION {
        return Err("不支持的 cursor 版本");
    }
    if !CURSOR_ENDPOINTS.contains(&token.endpoint.as_str()) {
        return Err("cursor endpoint 非法");
    }
    if !sort_allowed(&token.endpoint, &token.sort) {
        return Err("cursor sort 非法");
    }
    if !matches!(token.order.as_str(), "asc" | "desc") {
        return Err("cursor order 非法");
    }
    if token.endpoint == "runs-all" && token.order != RUNS_ALL_ORDER {
        return Err("runs-all cursor 只支持 desc");
    }
    if token.endpoint == "jobs-groups" {
        let want = match token.sort.as_str() {
            "name" => "asc",
            "default" | "tables" => "desc",
            _ => return Err("jobs-groups cursor sort 非法"),
        };
        if token.order != want {
            return Err("jobs-groups cursor order 与 sort 不匹配");
        }
    }
    if token.fp.len() != 16
        || !token
            .fp
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("cursor 指纹格式非法");
    }
    if token.key.is_empty() || token.key.len() > 8 {
        return Err("cursor key 长度非法");
    }
    Ok(())
}

/// 编码 cursor：`base64url_nopadding(UTF-8(JSON({v,endpoint,sort,order,fp,key})))`。
/// 字段顺序与 TS `encodeCursor` 一致（serde 按结构体声明顺序输出）。
pub fn encode_cursor(token: &CursorToken) -> String {
    let json = serde_json::to_string(token).unwrap_or_else(|_| "{}".to_string());
    URL_SAFE_NO_PAD.encode(json.as_bytes())
}

/// 解码并校验 cursor 结构。任何非法 base64url / padding / 非规范编码 / 非法
/// UTF-8 / 非法 JSON / 缺字段 / 未知版本 / 非法 endpoint/sort/order/fp/key
/// 都返回 `400 invalid_cursor`（不是 500、不是忽略后回到第一页）。
pub fn decode_cursor(raw: &str) -> ListResult<CursorToken> {
    let value = raw.trim();
    if value.is_empty() || value.len() > CURSOR_MAX_LEN {
        return Err(invalid_cursor("cursor 为空或超过长度上限").into());
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(invalid_cursor("cursor 含非法 base64url 字符").into());
    }
    // TS 的 base64 解码器只接受无 padding 的 URL-safe 字母表；这里额外要求
    // 重新编码与原串完全相同，拒绝非规范的尾部比特。
    let bytes = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| invalid_cursor("cursor 不是合法的 base64url 编码"))?;
    if URL_SAFE_NO_PAD.encode(&bytes) != value {
        return Err(invalid_cursor("cursor 不是规范的 base64url 编码").into());
    }
    let text = String::from_utf8(bytes).map_err(|_| invalid_cursor("cursor 不是合法 UTF-8"))?;
    let token: CursorToken = serde_json::from_str(&text)
        .map_err(|_| invalid_cursor("cursor 不是合法的 v1 JSON 结构"))?;
    validate_token(&token).map_err(invalid_cursor)?;
    Ok(token)
}

/// 解码后核对 endpoint/sort/order/fp；不匹配 → `400 cursor_filter_mismatch`。
/// `key` 的业务形状由各 endpoint 进一步校验（不符仍是 `invalid_cursor`）。
pub fn check_cursor(
    raw: &str,
    endpoint: &str,
    sort: &str,
    order: &str,
    expected_fp: &str,
) -> ListResult<CursorToken> {
    let token = decode_cursor(raw)?;
    if token.endpoint != endpoint
        || token.sort != sort
        || token.order != order
        || token.fp != expected_fp
    {
        return Err(PageError::bad_request(
            "cursor_filter_mismatch",
            Some("cursor"),
            "cursor 与当前 endpoint/排序/筛选条件不一致，请从第一页重新查询",
        )
        .into());
    }
    Ok(token)
}

/// FNV-1a 64-bit（UTF-8 字节，u64 wrapping），固定 16 位小写 hex。
pub fn fnv1a64_hex(value: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in value.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// 规范化指纹原文：字段按固定顺序，每个值编码成 `UTF-8 字节长度:值` 后拼接。
pub fn canonical_filter_string(parts: &[&str]) -> String {
    let mut out = String::new();
    for part in parts {
        out.push_str(&part.len().to_string());
        out.push(':');
        out.push_str(part);
    }
    out
}

/// 指纹 = FNV-1a 64-bit(canonical_filter_string(parts))。`limit`/`cursor`/`pagination`
/// 不参与（由调用方决定传入哪些字段）。
pub fn filter_fingerprint(parts: &[&str]) -> String {
    fnv1a64_hex(&canonical_filter_string(parts))
}

/// jobs 指纹字段序列：`["jobs", keyword, status, source_id("all"或十进制), mode, sort, order]`。
pub fn jobs_fingerprint(
    keyword: &str,
    status: &str,
    source_id: Option<i64>,
    mode: &str,
    sort: &str,
    order: &str,
) -> String {
    let source = source_id.map_or_else(|| "all".to_string(), |v| v.to_string());
    let parts = ["jobs", keyword, status, source.as_str(), mode, sort, order];
    filter_fingerprint(&parts)
}

/// runs-all 指纹字段序列：`["runs-all", from, to, kind, status, keyword, sort, order]`。
#[allow(clippy::too_many_arguments)]
pub fn runs_all_fingerprint(
    from: &str,
    to: &str,
    kind: &str,
    status: &str,
    keyword: &str,
    sort: &str,
    order: &str,
) -> String {
    let parts = ["runs-all", from, to, kind, status, keyword, sort, order];
    filter_fingerprint(&parts)
}

/// runs 指纹字段序列：`["runs", keyword, status, sort, order]`。
pub fn runs_fingerprint(keyword: &str, status: &str, sort: &str, order: &str) -> String {
    let parts = ["runs", keyword, status, sort, order];
    filter_fingerprint(&parts)
}

/// jobs-groups 指纹字段序列（新端点，客户端把 cursor 当 opaque）：
/// `["jobs-groups", keyword, status, source_id("all"或十进制), mode, sort, order]`。
/// `order` 由 sort 派生（name=asc；default/tables=desc），与 token 中 order 一致。
pub fn jobs_groups_fingerprint(
    keyword: &str,
    status: &str,
    source_id: Option<i64>,
    mode: &str,
    sort: &str,
    order: &str,
) -> String {
    let source = source_id.map_or_else(|| "all".to_string(), |v| v.to_string());
    let parts = [
        "jobs-groups",
        keyword,
        status,
        source.as_str(),
        mode,
        sort,
        order,
    ];
    filter_fingerprint(&parts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn golden_fingerprints_match_ts_contract() {
        // 以下金向量与 web/src/lib/__tests__/listPagination.test.ts 逐字节一致。
        assert_eq!(
            canonical_filter_string(&["jobs", "", "all", "all", "all", "updated_at", "desc"]),
            "4:jobs0:3:all3:all3:all10:updated_at4:desc"
        );
        assert_eq!(
            jobs_fingerprint("", "all", None, "all", "updated_at", "desc"),
            "0785f5872718beda"
        );
        assert_eq!(
            jobs_fingerprint("订单", "failed", Some(7), "slice", "tables", "desc"),
            "36eec364d099dc66"
        );
        assert_eq!(
            canonical_filter_string(&[
                "runs-all",
                "2026-01-01",
                "2026-01-31",
                "all",
                "fail",
                "失败 订单",
                "started_at",
                "desc"
            ]),
            "8:runs-all10:2026-01-0110:2026-01-313:all4:fail13:失败 订单10:started_at4:desc"
        );
        assert_eq!(
            runs_all_fingerprint(
                "2026-01-01",
                "2026-01-31",
                "all",
                "fail",
                "失败 订单",
                "started_at",
                "desc"
            ),
            "43da23ca587ed42f"
        );
        assert_eq!(
            runs_fingerprint("x", "all", "started_at", "desc"),
            "00f6ce16c84b1a43"
        );
        assert_eq!(
            canonical_filter_string(&["jobs", "x", "all", "all", "all", "updated_at", "desc"]),
            "4:jobs1:x3:all3:all3:all10:updated_at4:desc"
        );
        assert_eq!(
            jobs_fingerprint("x", "all", None, "all", "updated_at", "desc"),
            "b05ec8b7ea4086db"
        );
        // limit / cursor 不参与指纹；排序或筛选变化会改变指纹。
        assert_ne!(
            jobs_fingerprint("x", "all", None, "all", "name", "desc"),
            "b05ec8b7ea4086db"
        );
        assert_ne!(
            jobs_fingerprint("x", "failed", None, "all", "updated_at", "desc"),
            "b05ec8b7ea4086db"
        );
        assert_ne!(
            runs_fingerprint("x", "all", "id", "asc"),
            runs_fingerprint("x", "all", "started_at", "desc")
        );
    }

    #[test]
    fn fnv1a64_known_vectors() {
        // FNV-1a 64 official vectors: "" -> offset basis, "a" -> af63dc4c8601ec8c,
        // "foobar" -> 85944171f73967e8.
        assert_eq!(fnv1a64_hex(""), "cbf29ce484222325");
        assert_eq!(fnv1a64_hex("a"), "af63dc4c8601ec8c");
        assert_eq!(fnv1a64_hex("foobar"), "85944171f73967e8");
    }

    #[test]
    fn cursor_roundtrip_is_base64url_nopad_and_keeps_unicode_key() {
        let token = CursorToken {
            v: 1,
            endpoint: "jobs".into(),
            sort: "tables".into(),
            order: "desc".into(),
            fp: "36eec364d099dc66".into(),
            key: vec![Scalar::Int(3), Scalar::Int(42)],
        };
        let encoded = encode_cursor(&token);
        assert!(encoded
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        assert!(!encoded.contains('='));
        assert_eq!(decode_cursor(&encoded).unwrap(), token);

        let unicode = CursorToken {
            v: 1,
            endpoint: "runs-all".into(),
            sort: "started_at".into(),
            order: "desc".into(),
            fp: "43da23ca587ed42f".into(),
            key: vec![
                Scalar::Str("2026-01-15 12:00:00".into()),
                Scalar::Int(1),
                Scalar::Int(0),
                Scalar::Str("任务A".into()),
                Scalar::Str("abc".into()),
            ],
        };
        let encoded = encode_cursor(&unicode);
        assert_eq!(decode_cursor(&format!("  {encoded}  ")).unwrap(), unicode);
    }

    #[test]
    fn cursor_rejects_bad_base64_json_version_and_shapes() {
        for bad in [
            "",
            "A",
            "abc=",
            "not base64!!",
            "a+b/c",
            "%%%%",
            "////",
            &URL_SAFE_NO_PAD.encode("{not json"),
        ] {
            let err = decode_cursor(bad).unwrap_err();
            match err {
                ListError::Page(p) => assert_eq!(
                    (p.status, p.code),
                    (StatusCode::BAD_REQUEST, "invalid_cursor")
                ),
                other => panic!("unexpected {other:?}"),
            }
        }
        let b64 = |v: &Value| URL_SAFE_NO_PAD.encode(serde_json::to_string(v).unwrap());
        let base = json!({
            "v":1,"endpoint":"jobs","sort":"updated_at","order":"desc",
            "fp":"0785f5872718beda","key":["2026-12-16T18:40:00+08:00",279]
        });
        let mut variants: Vec<Value> = Vec::new();
        for (field, bad) in [
            ("v", json!(2)),
            ("v", json!("1")),
            ("endpoint", json!("unknown")),
            ("endpoint", json!("runs")),
            ("sort", json!("id; DROP TABLE job")),
            ("order", json!("sideways")),
            ("fp", json!("XYZ")),
            ("fp", json!("ABCDEF0123456789")),
            ("key", json!([])),
            ("key", json!([{"nested": true}])),
            ("key", json!([true])),
            ("key", json!(["a", 1.5])),
            ("key", json!([Scalar::Null, "x", 1, 2, 3, 4, 5, 6, 7])),
        ] {
            let mut v = base.clone();
            v[field] = bad;
            variants.push(v);
        }
        let mut dropped = base.clone();
        dropped.as_object_mut().unwrap().remove("endpoint");
        variants.push(dropped);
        for v in variants {
            let err = decode_cursor(&b64(&v)).unwrap_err();
            match err {
                ListError::Page(p) => assert_eq!(p.code, "invalid_cursor", "variant {v}"),
                other => panic!("unexpected {other:?}"),
            }
        }
        // runs-all 只接受 desc
        let bad_order = json!({
            "v":1,"endpoint":"runs-all","sort":"started_at","order":"asc",
            "fp":"43da23ca587ed42f","key":["2026-01-15 12:00:00",0,1,"x"]
        });
        let err = decode_cursor(&b64(&bad_order)).unwrap_err();
        match err {
            ListError::Page(p) => assert_eq!(p.code, "invalid_cursor"),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn cursor_mismatch_and_key_validation_are_distinct() {
        let fp = jobs_fingerprint("", "all", None, "all", "updated_at", "desc");
        let token = CursorToken {
            v: 1,
            endpoint: "jobs".into(),
            sort: "updated_at".into(),
            order: "desc".into(),
            fp: fp.clone(),
            key: vec![
                Scalar::Str("2026-12-16T18:40:00+08:00".into()),
                Scalar::Int(279),
            ],
        };
        let encoded = encode_cursor(&token);
        assert!(check_cursor(&encoded, "jobs", "updated_at", "desc", &fp).is_ok());
        let err =
            check_cursor(&encoded, "jobs", "updated_at", "desc", "0000000000000000").unwrap_err();
        match err {
            ListError::Page(p) => assert_eq!(p.code, "cursor_filter_mismatch"),
            other => panic!("unexpected {other:?}"),
        }
        let err = check_cursor(&encoded, "jobs", "name", "desc", &fp).unwrap_err();
        match err {
            ListError::Page(p) => assert_eq!(p.code, "cursor_filter_mismatch"),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn query_pairs_parse_decode_and_strict_validate() {
        let q = QueryPairs::parse(Some(
            "pagination=cursor&keyword=%E8%AE%A2%E5%8D%95+abc&limit=10&limit=20&bogus=1",
        ));
        assert_eq!(q.get("pagination"), Some("cursor"));
        assert_eq!(q.get("keyword"), Some("订单 abc"));
        assert_eq!(q.get("limit"), Some("10"));
        let err = q
            .validate_strict(&["pagination", "limit", "keyword"])
            .unwrap_err();
        match err {
            ListError::Page(p) => assert_eq!(
                (p.code, p.field.as_deref()),
                ("unknown_parameter", Some("bogus"))
            ),
            other => panic!("unexpected {other:?}"),
        }
        let dup = QueryPairs::parse(Some("pagination=cursor&limit=10&limit=20"));
        let err = dup.validate_strict(&["pagination", "limit"]).unwrap_err();
        match err {
            ListError::Page(p) => assert_eq!(
                (p.code, p.field.as_deref()),
                ("duplicate_parameter", Some("limit"))
            ),
            other => panic!("unexpected {other:?}"),
        }
        assert!(QueryPairs::parse(None).validate_strict(&["x"]).is_ok());
    }

    #[test]
    fn pagination_mode_legacy_cursor_invalid() {
        assert_eq!(
            pagination_mode(&QueryPairs::parse(None)).unwrap(),
            PaginationMode::Legacy
        );
        assert_eq!(
            pagination_mode(&QueryPairs::parse(Some("pagination=cursor"))).unwrap(),
            PaginationMode::Cursor
        );
        for raw in ["pagination=foo", "pagination=", "pagination=CURSOR"] {
            let err = pagination_mode(&QueryPairs::parse(Some(raw))).unwrap_err();
            match err {
                ListError::Page(p) => assert_eq!(p.code, "invalid_pagination_mode"),
                other => panic!("unexpected {other:?}"),
            }
        }
    }

    #[test]
    fn strict_limit_and_keyword_boundaries() {
        for (raw, want) in [
            (None, 50usize),
            (Some("limit=1"), 1),
            (Some("limit=200"), 200),
            (Some("limit=+5"), 5),
        ] {
            assert_eq!(
                parse_limit(&QueryPairs::parse(raw)).unwrap(),
                want,
                "{raw:?}"
            );
        }
        for raw in [
            "limit=0",
            "limit=201",
            "limit=-1",
            "limit=abc",
            "limit=",
            "limit=1.5",
            "limit=99999999999999999999",
        ] {
            let err = parse_limit(&QueryPairs::parse(Some(raw))).unwrap_err();
            match err {
                ListError::Page(p) => assert_eq!(p.code, "invalid_limit", "{raw}"),
                other => panic!("unexpected {other:?}"),
            }
        }
        // trim + 200 个 Unicode 字符（中文占 3 字节，但按 Unicode 标量计数）
        let ok = "测".repeat(200);
        let q = QueryPairs::parse(Some(&format!("keyword=%20{ok}%20")));
        assert_eq!(parse_keyword(&q).unwrap().chars().count(), 200);
        let too_long = "测".repeat(201);
        let q = QueryPairs::parse(Some(&format!("keyword={too_long}")));
        let err = parse_keyword(&q).unwrap_err();
        match err {
            ListError::Page(p) => assert_eq!(p.code, "invalid_keyword"),
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(
            parse_keyword(&QueryPairs::parse(Some("keyword=%20%20"))).unwrap(),
            ""
        );
    }

    #[test]
    fn calendar_day_validation_and_next_day() {
        for good in ["2026-01-01", "2024-02-29", "2026-12-31", "0001-01-01"] {
            assert!(is_calendar_day(good), "{good}");
        }
        for bad in [
            "2026-02-29",
            "2024-02-30",
            "2026-13-01",
            "2026-00-10",
            "2026-1-01",
            "2026-01-1",
            "2026/01/01",
            "0000-01-01",
            "2026-99-99",
            "",
            "2026-01-01x",
        ] {
            assert!(!is_calendar_day(bad), "{bad}");
        }
        assert_eq!(next_day("2026-12-31").unwrap(), "2027-01-01");
        assert_eq!(next_day("2024-02-28").unwrap(), "2024-02-29");
        assert_eq!(next_day("2024-02-29").unwrap(), "2024-03-01");
        assert_eq!(next_day("9999-12-31"), None);
    }

    #[test]
    fn run_status_whitelist_and_sql_fragments() {
        assert_eq!(RunStatusFilter::parse(None).unwrap(), RunStatusFilter::All);
        assert_eq!(
            RunStatusFilter::parse(Some("")).unwrap(),
            RunStatusFilter::All
        );
        assert_eq!(
            RunStatusFilter::parse(Some("all")).unwrap(),
            RunStatusFilter::All
        );
        assert_eq!(
            RunStatusFilter::parse(Some("ok")).unwrap().sql_in(),
            Some("('SUCCESS','SUCCEEDED')")
        );
        assert_eq!(
            RunStatusFilter::parse(Some("fail")).unwrap().sql_in(),
            Some("('FAILED')")
        );
        assert_eq!(
            RunStatusFilter::parse(Some("running")).unwrap().sql_in(),
            Some("('RUNNING','PENDING')")
        );
        assert_eq!(
            RunStatusFilter::parse(Some("stopped")).unwrap().sql_in(),
            Some("('STOPPED')")
        );
        match RunStatusFilter::parse(Some("FAILED")).unwrap_err() {
            ListError::Page(p) => assert_eq!(p.status, StatusCode::BAD_REQUEST),
            other => panic!("unexpected {other:?}"),
        }
        let err = RunStatusFilter::parse(Some("bogus")).unwrap_err();
        match err {
            ListError::Page(p) => assert_eq!(
                (p.code, p.field.as_deref()),
                ("invalid_status", Some("status"))
            ),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn page_error_keeps_error_field_and_adds_code_field() {
        let resp = ListError::Page(PageError::bad_request(
            "invalid_limit",
            Some("limit"),
            "bad limit",
        ))
        .into_response();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let body = rt
            .block_on(axum::body::to_bytes(resp.into_body(), 1 << 20))
            .unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["error"], "bad limit");
        assert_eq!(v["code"], "invalid_limit");
        assert_eq!(v["field"], "limit");
    }
}
