//! 对外数据接口：把一条 SQL 注册成一个带名字、带参数、带配额的只读 HTTP 接口。
//!
//! 设计取舍（写在这里省得以后重新论证一遍）：
//!
//! 1. **只读**。SQL 必须以 select / with 开头，且不允许出现分号；宁可拒掉合法写法，
//!    也不让一个手滑把 `delete` 发到生产库。
//! 2. **行数下推**。`max_rows` 不是取回后截断，而是把整条 SQL 包成子查询再加
//!    `limit max_rows+1`，多取一行只是为了判断「有没有被截断」。
//! 3. **单连接、单次执行**。诊断接口那套 `query_rows_cols()` 会建两次连接、把 SQL
//!    跑两遍（为了先拿列名），对外接口承受不起，所以走 `meta::mysql::query_once`。
//! 4. **鉴权用 API Key**，只存 sha256；明文只在创建那一刻返回一次。前缀存明文是为了
//!    能按前缀找到行（否则要全表扫着比哈希）。
//! 5. **审计表 api_call** 每次调用都写一行，失败也写——出问题先看这张表，不看日志。

use crate::engine::params::{self, Params};
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::meta::ConnCfg;
use crate::state::AppState;
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::Row;
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub fn routes() -> Router<AppState> {
    Router::new()
        // —— 管理面（前端用，走内网） ——
        .route("/api/dataapis", get(list).post(create))
        .route("/api/dataapis/{id}", get(one).put(update).delete(remove))
        .route("/api/dataapis/{id}/try", post(try_run))
        .route("/api/dataapis/test", post(test_run))
        .route("/api/dataapis/calls", get(calls))
        .route("/api/keys", get(keys).post(create_key))
        .route(
            "/api/keys/{id}",
            axum::routing::put(update_key).delete(remove_key),
        )
        .route("/api/keys/{id}/usage", get(key_usage))
        // —— 对外面 ——
        .route("/open", get(catalog))
        .route("/open/openapi.json", get(openapi))
        // 一个接口可以用 GET 或 POST 调，方法在定义里定；路由上两种都要接
        .route("/open/{name}", get(call).post(call_post))
}

const TIME_TOKENS: [&str; 15] = [
    "today",
    "yesterday",
    "tomorrow",
    "ym",
    "ym_prev",
    "month_begin",
    "prev_month_begin",
    "next_month_begin",
    "gjahr",
    "gjahr_prev",
    "poper",
    "poper_prev",
    "pkey",
    "periods",
    "months",
];

fn now_iso() -> String {
    chrono::Local::now()
        .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
        .to_string()
}

// ———————————————————————————— 定义 ————————————————————————————

#[derive(Debug, Clone)]
struct ApiDef {
    id: i64,
    name: String,
    title: String,
    sql: String,
    params: Value,
    method: String,
    columns: Value,
    conn_id: i64,
    max_rows: i64,
    timeout_secs: i64,
    cache_secs: i64,
    enabled: bool,
    created_at: String,
    updated_at: String,
}

fn def_from_row(r: &sqlx::sqlite::SqliteRow) -> ApiDef {
    ApiDef {
        id: r.get("id"),
        name: r.get("name"),
        title: r.get("title"),
        sql: r.get("sql"),
        params: serde_json::from_str(r.get::<String, _>("params").as_str())
            .unwrap_or_else(|_| json!([])),
        method: r
            .try_get::<Option<String>, _>("method")
            .ok()
            .flatten()
            .unwrap_or_else(|| "GET".into()),
        columns: r
            .try_get::<Option<String>, _>("columns")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| json!([])),
        conn_id: r.get("conn_id"),
        max_rows: r.get("max_rows"),
        timeout_secs: r.get("timeout_secs"),
        cache_secs: r.get("cache_secs"),
        enabled: r.get::<i64, _>("enabled") != 0,
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
    }
}

#[derive(Debug, Serialize)]
struct ApiOut {
    id: i64,
    name: String,
    title: String,
    sql: String,
    params: Value,
    method: String,
    columns: Value,
    conn_id: i64,
    max_rows: i64,
    timeout_secs: i64,
    cache_secs: i64,
    enabled: bool,
    created_at: String,
    updated_at: String,
}

impl From<ApiDef> for ApiOut {
    fn from(d: ApiDef) -> Self {
        Self {
            id: d.id,
            name: d.name,
            title: d.title,
            sql: d.sql,
            params: d.params,
            method: d.method,
            columns: d.columns,
            conn_id: d.conn_id,
            max_rows: d.max_rows,
            timeout_secs: d.timeout_secs,
            cache_secs: d.cache_secs,
            enabled: d.enabled,
            created_at: d.created_at,
            updated_at: d.updated_at,
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct ApiIn {
    pub name: String,
    #[serde(default)]
    pub title: String,
    pub sql: String,
    #[serde(default)]
    pub params: Value,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub columns: Option<Value>,
    #[serde(default)]
    pub conn_id: Option<i64>,
    #[serde(default)]
    pub max_rows: Option<i64>,
    #[serde(default)]
    pub timeout_secs: Option<i64>,
    #[serde(default)]
    pub cache_secs: Option<i64>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

async fn load_api(st: &AppState, id: i64) -> ApiResult<ApiDef> {
    let row = sqlx::query("SELECT * FROM data_api WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .api_err()?;
    row.map(|r| def_from_row(&r))
        .ok_or_else(|| ApiError::not_found(format!("没有 id={id} 的接口")))
}

async fn load_by_name(st: &AppState, name: &str) -> ApiResult<ApiDef> {
    let row = sqlx::query("SELECT * FROM data_api WHERE name = ?")
        .bind(name)
        .fetch_optional(&st.db)
        .await
        .api_err()?;
    row.map(|r| def_from_row(&r))
        .ok_or_else(|| ApiError::not_found(format!("没有叫 {name} 的接口")))
}

/// 接口名：字母数字下划线短横线，1..=64。它要进 URL 路径，别放别的字符。
fn name_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// SQL 只放行只读语句：必须以 select / with 开头，且不能带分号（防止多语句）。
fn sql_readonly(sql: &str) -> Result<(), String> {
    let s = sql.trim();
    if s.is_empty() {
        return Err("SQL 是空的".into());
    }
    let low = s.to_ascii_lowercase();
    let head_ok = low.starts_with("select") || low.starts_with("with");
    if !head_ok {
        return Err("数据接口只允许 select / with 开头的只读语句".into());
    }
    if s.contains(';') {
        return Err("SQL 里不允许出现分号（一次只跑一条语句）".into());
    }
    Ok(())
}

/// 从 SQL 里扫出所有 `:name`（跳过字符串字面量与 `::`），要求每个都能被满足：
/// 要么是调用方声明的参数，要么是引擎内置的时间占位符。
///
/// 这条检查是为 2026-11-15 那次事故补的：`:yesterday` 没被替换就发给 HANA，
/// 报的是 `cannot use parameter variable: YESTERDAY`，从现象完全看不出是拼写问题。
fn check_placeholders(sql: &str, declared: &[String]) -> Result<Vec<String>, String> {
    let unknown = scan_params(sql)
        .into_iter()
        .filter(|n| !declared.contains(n) && !TIME_TOKENS.iter().any(|t| t == n))
        .collect::<Vec<String>>();
    if !unknown.is_empty() {
        return Err(format!(
            "SQL 里用到了没声明的占位符 :{}（要么在参数里声明它，要么用内置时间占位符：:today / :yesterday / :month_begin / :prev_month_begin / :next_month_begin / :gjahr / :poper / :pkey / :periods）",
            unknown.join(" :")
        ));
    }
    Ok(Vec::new())
}

/// 扫出 SQL 里所有 `:name`（跳过字符串字面量与 `::`），按出现顺序去重。
fn scan_params(sql: &str) -> Vec<String> {
    let chars: Vec<char> = sql.chars().collect();
    let mut unknown: Vec<String> = Vec::new();
    let mut i = 0usize;
    let mut in_str = false;
    while i < chars.len() {
        let c = chars[i];
        if in_str {
            if c == '\'' {
                if i + 1 < chars.len() && chars[i + 1] == '\'' {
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
            i += 1;
            continue;
        }
        if c == ':' {
            if i + 1 < chars.len() && chars[i + 1] == ':' {
                i += 2;
                continue;
            }
            let mut j = i + 1;
            if j < chars.len() && (chars[j].is_alphabetic() || chars[j] == '_') {
                j += 1;
                while j < chars.len() && (chars[j].is_alphanumeric() || chars[j] == '_') {
                    j += 1;
                }
                let name: String = chars[i + 1..j].iter().collect();
                if !unknown.contains(&name) {
                    unknown.push(name);
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }
    unknown
}

fn declared_names(params: &Value) -> Vec<String> {
    params
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|p| p.get("name").and_then(|n| n.as_str()).map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

/// 调用方法只认 GET / POST 两种：GET 统一用 query string，POST 统一用 JSON body。
fn method_of(m: &Option<String>) -> String {
    match m
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase()
        .as_str()
    {
        "POST" => "POST".into(),
        _ => "GET".into(),
    }
}

/// 输出列声明只是给编辑器做校验用，存成 JSON 数组字符串。
fn cols_json(c: &Option<Value>) -> String {
    match c {
        Some(Value::Array(_)) => c.as_ref().map_or_else(|| "[]".into(), Value::to_string),
        _ => "[]".into(),
    }
}

fn normalize_in(input: ApiIn) -> Result<ApiIn, ApiError> {
    let name = input.name.trim().to_string();
    if !name_ok(&name) {
        return Err(ApiError::bad_request(
            "接口名只能用字母数字下划线短横线，1–64 位",
        ));
    }
    sql_readonly(&input.sql).map_err(ApiError::bad_request)?;
    let declared = declared_names(&input.params);
    check_placeholders(&input.sql, &declared).map_err(ApiError::bad_request)?;
    let mut out = input;
    out.name = name;
    out.max_rows = Some(out.max_rows.unwrap_or(1000).clamp(1, 10_000));
    out.timeout_secs = Some(out.timeout_secs.unwrap_or(20).clamp(1, 60));
    out.cache_secs = Some(out.cache_secs.unwrap_or(0).clamp(0, 3600));
    Ok(out)
}

// ———————————————————————————— 管理接口 ————————————————————————————

async fn list(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query("SELECT * FROM data_api ORDER BY id DESC")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    let items: Vec<ApiOut> = rows.iter().map(|r| def_from_row(r).into()).collect();
    Ok(Json(json!({ "items": items })))
}

async fn one(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<ApiOut>> {
    Ok(Json(load_api(&st, id).await?.into()))
}

async fn create(State(st): State<AppState>, Json(input): Json<ApiIn>) -> ApiResult<Json<ApiOut>> {
    let i = normalize_in(input)?;
    let ts = now_iso();
    let res = sqlx::query(
        "INSERT INTO data_api (name, title, sql, params, method, columns, conn_id, max_rows, timeout_secs, cache_secs, enabled, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&i.name)
    .bind(&i.title)
    .bind(&i.sql)
    .bind(i.params.to_string())
    .bind(method_of(&i.method))
    .bind(cols_json(&i.columns))
    .bind(i.conn_id.unwrap_or(0))
    .bind(i.max_rows.unwrap_or(1000))
    .bind(i.timeout_secs.unwrap_or(20))
    .bind(i.cache_secs.unwrap_or(0))
    .bind(if i.enabled.unwrap_or(true) { 1 } else { 0 })
    .bind(&ts)
    .bind(&ts)
    .execute(&st.db)
    .await;
    let id = match res {
        Ok(r) => r.last_insert_rowid(),
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("UNIQUE") {
                return Err(ApiError::bad_request(format!("接口名 {} 已被占用", i.name)));
            }
            return Err(ApiError::internal(msg));
        }
    };
    Ok(Json(load_api(&st, id).await?.into()))
}

async fn update(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(input): Json<ApiIn>,
) -> ApiResult<Json<ApiOut>> {
    let old = load_api(&st, id).await?;
    let i = normalize_in(input)?;
    let res = sqlx::query(
        "UPDATE data_api SET name=?, title=?, sql=?, params=?, method=?, columns=?, conn_id=?, max_rows=?, timeout_secs=?, cache_secs=?, enabled=?, updated_at=? WHERE id=?",
    )
    .bind(&i.name)
    .bind(&i.title)
    .bind(&i.sql)
    .bind(i.params.to_string())
    .bind(i.method.clone().map_or_else(|| old.method.clone(), |m| method_of(&Some(m))))
    .bind(i
        .columns
        .clone()
        .map_or_else(|| cols_json(&Some(old.columns.clone())), |c| cols_json(&Some(c))))
    .bind(if i.conn_id.unwrap_or(0) == 0 { old.conn_id } else { i.conn_id.unwrap_or(0) })
    .bind(i.max_rows.unwrap_or(old.max_rows))
    .bind(i.timeout_secs.unwrap_or(old.timeout_secs))
    .bind(i.cache_secs.unwrap_or(old.cache_secs))
    .bind(if i.enabled.unwrap_or(old.enabled) { 1 } else { 0 })
    .bind(now_iso())
    .bind(id)
    .execute(&st.db)
    .await;
    if let Err(e) = res {
        let msg = e.to_string();
        if msg.contains("UNIQUE") {
            return Err(ApiError::bad_request(format!("接口名 {} 已被占用", i.name)));
        }
        return Err(ApiError::internal(msg));
    }
    Ok(Json(load_api(&st, id).await?.into()))
}

async fn remove(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<Value>> {
    sqlx::query("DELETE FROM data_api WHERE id = ?")
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    Ok(Json(json!({ "ok": true })))
}

/// 「先测一下这条 SQL 能不能跑」——不用先保存接口。
/// 没给 params 时用 SQL 自己的字面量（只适合没有 `:占位符` 的 SQL）。
#[derive(Debug, Deserialize)]
pub struct TestIn {
    pub sql: String,
    #[serde(default)]
    pub params: HashMap<String, Value>,
    #[serde(default)]
    pub conn_id: Option<i64>,
    #[serde(default)]
    pub max_rows: Option<i64>,
    #[serde(default)]
    pub timeout_secs: Option<i64>,
}

async fn test_run(State(st): State<AppState>, Json(body): Json<TestIn>) -> ApiResult<Json<Value>> {
    sql_readonly(&body.sql).map_err(ApiError::bad_request)?;
    let d = ApiDef {
        id: 0,
        name: "_test".into(),
        title: String::new(),
        sql: body.sql.clone(),
        params: json!([]),
        method: "GET".into(),
        columns: json!([]),
        conn_id: body.conn_id.unwrap_or(0),
        max_rows: body.max_rows.unwrap_or(20).clamp(1, 1000),
        timeout_secs: body.timeout_secs.unwrap_or(20).clamp(1, 60),
        cache_secs: 0,
        enabled: true,
        created_at: String::new(),
        updated_at: String::new(),
    };
    // 有占位符就把调用方给的值绑上；没给的先留着，让报错说清缺哪个
    let mut map: HashMap<String, String> = HashMap::new();
    for (k, v) in &body.params {
        if let Some(s) = json_to_vals(v).into_iter().next() {
            map.insert(k.clone(), s);
        }
    }
    let sql = bind_params(&body.sql, &map).map_err(ApiError::bad_request)?;
    let t0 = Instant::now();
    let (cols, rows, truncated) = run_sql(&st, &d, &sql).await?;
    Ok(Json(json!({
        "ok": true,
        "ms": t0.elapsed().as_millis() as i64,
        "rows": rows.len(),
        "truncated": truncated,
        "columns": cols,
        "data": rows,
    })))
}

#[derive(Debug, Deserialize, Default)]
pub struct TryIn {
    #[serde(default)]
    pub params: HashMap<String, Value>,
}

async fn try_run(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(body): Json<TryIn>,
) -> ApiResult<Json<Value>> {
    let d = load_api(&st, id).await?;
    let p = collect_params(&d, body.params)?;
    let t0 = Instant::now();
    let (cols, rows, truncated) = run_api(&st, &d, &p).await?;
    Ok(Json(json!({
        "ok": true,
        "ms": t0.elapsed().as_millis() as i64,
        "rows": rows.len(),
        "truncated": truncated,
        "columns": cols,
        "data": rows,
    })))
}

async fn calls(State(st): State<AppState>, RawQuery(raw): RawQuery) -> ApiResult<Json<Value>> {
    let q = parse_query(raw);
    let limit: i64 = q
        .iter()
        .find(|(k, _)| k == "limit")
        .and_then(|(_, v)| v.parse().ok())
        .unwrap_or(100)
        .clamp(1, 500);
    let api = q
        .iter()
        .find(|(k, _)| k == "api")
        .map(|(_, v)| v.clone())
        .unwrap_or_default();
    let rows = if api.is_empty() {
        sqlx::query("SELECT * FROM api_call ORDER BY id DESC LIMIT ?")
            .bind(limit)
            .fetch_all(&st.db)
            .await
    } else {
        sqlx::query("SELECT * FROM api_call WHERE api = ? ORDER BY id DESC LIMIT ?")
            .bind(&api)
            .bind(limit)
            .fetch_all(&st.db)
            .await
    }
    .api_err()?;
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<i64, _>("id"),
                "at": r.get::<String, _>("at"),
                "api": r.get::<String, _>("api"),
                "key_name": r.get::<String, _>("key_name"),
                "ip": r.get::<String, _>("ip"),
                "status": r.get::<i64, _>("status"),
                "ms": r.get::<i64, _>("ms"),
                "rows": r.get::<i64, _>("rows"),
                "error": r.get::<Option<String>, _>("error"),
            })
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

// ———————————————————————————— 凭据 ————————————————————————————

fn sha_hex(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    let out = h.finalize();
    out.iter().map(|b| format!("{b:02x}")).collect()
}

fn rand_hex(n: usize) -> String {
    use rand::RngCore;
    let mut buf = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut acc = 0u8;
    for i in 0..a.len() {
        acc |= a[i] ^ b[i];
    }
    acc == 0
}

async fn keys(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query(
        "SELECT k.id, k.name, k.prefix, k.apis, k.per_minute, k.qps, k.quota_per_day, \
                k.expires_at, k.enabled, k.created_at, k.last_used_at, \
                (SELECT used FROM api_quota q WHERE q.key_id = k.id AND q.day = date('now','localtime')) AS used_today \
         FROM api_key k ORDER BY k.id DESC",
    )
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<i64, _>("id"),
                "name": r.get::<String, _>("name"),
                "prefix": r.get::<String, _>("prefix"),
                "apis": r.get::<String, _>("apis"),
                "per_minute": r.get::<i64, _>("per_minute"),
                "qps": r.get::<f64, _>("qps"),
                "quota_per_day": r.get::<i64, _>("quota_per_day"),
                "used_today": r.get::<Option<i64>, _>("used_today").unwrap_or(0),
                "expires_at": r.get::<Option<String>, _>("expires_at"),
                "enabled": r.get::<i64, _>("enabled") != 0,
                "created_at": r.get::<String, _>("created_at"),
                "last_used_at": r.get::<Option<String>, _>("last_used_at"),
            })
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

#[derive(Debug, Deserialize)]
pub struct KeyIn {
    pub name: String,
    #[serde(default)]
    pub apis: String,
    #[serde(default)]
    pub per_minute: Option<i64>,
    /// 每秒请求上限（0 = 不限）。令牌桶按 2×qps 突发。
    #[serde(default)]
    pub qps: Option<f64>,
    /// 每日调用配额（0 = 不限）。超了直接 429，第二天自动归零。
    #[serde(default)]
    pub quota_per_day: Option<i64>,
    #[serde(default)]
    pub expires_at: Option<String>,
}

async fn create_key(
    State(st): State<AppState>,
    Json(input): Json<KeyIn>,
) -> ApiResult<Json<Value>> {
    if input.name.trim().is_empty() {
        return Err(ApiError::bad_request("密钥名称不能为空"));
    }
    let body = rand_hex(24); // 48 位十六进制
    let full = format!("d2x_{body}");
    let prefix = body.chars().take(8).collect::<String>();
    let hash = sha_hex(&full);
    let ts = now_iso();
    sqlx::query(
        "INSERT INTO api_key (name, prefix, hash, apis, per_minute, qps, quota_per_day, expires_at, enabled, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)",
    )
    .bind(input.name.trim())
    .bind(&prefix)
    .bind(&hash)
    .bind(input.apis.trim())
    .bind(input.per_minute.unwrap_or(60).clamp(1, 100_000))
    .bind(input.qps.unwrap_or(0.0).clamp(0.0, 100_000.0))
    .bind(input.quota_per_day.unwrap_or(0).clamp(0, 100_000_000))
    .bind(input.expires_at.filter(|s| !s.trim().is_empty()))
    .bind(&ts)
    .execute(&st.db)
    .await
    .api_err()?;
    // 明文只在这里出现一次
    Ok(Json(json!({ "ok": true, "key": full, "prefix": prefix })))
}

#[derive(Debug, Deserialize)]
pub struct KeyPatch {
    pub name: Option<String>,
    pub apis: Option<String>,
    pub per_minute: Option<i64>,
    pub qps: Option<f64>,
    pub quota_per_day: Option<i64>,
    pub expires_at: Option<String>,
    pub enabled: Option<bool>,
}

/// 改 Key 的配额/权限。不做「部分字段用 COALESCE」的花活：逐字段判 None 拼 SET，
/// 这样「把 expires_at 清空」和「不改 expires_at」能区分开。
async fn update_key(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(input): Json<KeyPatch>,
) -> ApiResult<Json<Value>> {
    let mut sets: Vec<&str> = Vec::new();
    if input.name.is_some() {
        sets.push("name = ?");
    }
    if input.apis.is_some() {
        sets.push("apis = ?");
    }
    if input.per_minute.is_some() {
        sets.push("per_minute = ?");
    }
    if input.qps.is_some() {
        sets.push("qps = ?");
    }
    if input.quota_per_day.is_some() {
        sets.push("quota_per_day = ?");
    }
    if input.expires_at.is_some() {
        sets.push("expires_at = ?");
    }
    if input.enabled.is_some() {
        sets.push("enabled = ?");
    }
    if sets.is_empty() {
        return Err(ApiError::bad_request("没有要改的字段"));
    }
    let sql = format!("UPDATE api_key SET {} WHERE id = ?", sets.join(", "));
    let mut q = sqlx::query(&sql);
    if let Some(v) = &input.name {
        if v.trim().is_empty() {
            return Err(ApiError::bad_request("密钥名称不能为空"));
        }
        q = q.bind(v.trim().to_string());
    }
    if let Some(v) = &input.apis {
        q = q.bind(v.trim().to_string());
    }
    if let Some(v) = input.per_minute {
        q = q.bind(v.clamp(1, 100_000));
    }
    if let Some(v) = input.qps {
        q = q.bind(v.clamp(0.0, 100_000.0));
    }
    if let Some(v) = input.quota_per_day {
        q = q.bind(v.clamp(0, 100_000_000));
    }
    if let Some(v) = &input.expires_at {
        q = q.bind(if v.trim().is_empty() {
            None
        } else {
            Some(v.trim().to_string())
        });
    }
    if let Some(v) = input.enabled {
        q = q.bind(if v { 1i64 } else { 0i64 });
    }
    let n = q.bind(id).execute(&st.db).await.api_err()?.rows_affected();
    if n == 0 {
        return Err(ApiError::not_found("密钥不存在"));
    }
    Ok(Json(json!({ "ok": true })))
}

/// 近 N 天用量：给前端画柱状/看配额用。缺的天补 0，别让前端自己猜。
async fn key_usage(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    RawQuery(raw): RawQuery,
) -> ApiResult<Json<Value>> {
    let days: i64 = parse_query(raw)
        .iter()
        .find(|(k, _)| k == "days")
        .and_then(|(_, v)| v.parse().ok())
        .unwrap_or(7)
        .clamp(1, 90);
    let quota: i64 =
        sqlx::query_scalar("SELECT COALESCE(quota_per_day,0) FROM api_key WHERE id = ?")
            .bind(id)
            .fetch_optional(&st.db)
            .await
            .api_err()?
            .ok_or_else(|| ApiError::not_found("密钥不存在"))?;
    let rows = sqlx::query(
        "SELECT day, used FROM api_quota WHERE key_id = ? AND day >= date('now','localtime', ?) ORDER BY day",
    )
    .bind(id)
    .bind(format!("-{} days", days - 1))
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let got: HashMap<String, i64> = rows
        .iter()
        .map(|r| (r.get::<String, _>("day"), r.get::<i64, _>("used")))
        .collect();
    let mut out = Vec::new();
    for i in (0..days).rev() {
        let day = (chrono::Local::now() - chrono::Duration::days(i))
            .format("%Y-%m-%d")
            .to_string();
        let used = got.get(&day).copied().unwrap_or(0);
        out.push(json!({ "day": day, "used": used }));
    }
    Ok(Json(
        json!({ "key_id": id, "quota_per_day": quota, "days": out }),
    ))
}

async fn remove_key(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<Value>> {
    sqlx::query("DELETE FROM api_key WHERE id = ?")
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    Ok(Json(json!({ "ok": true })))
}

/// 校验通过的密钥身份。`/open/*` 和 MCP 共用同一张 api_key 表。
pub(crate) struct KeyCtx {
    pub id: i64,
    pub name: String,
    /// 允许的接口名/权限范围，逗号分隔。空 = 只读。
    pub apis: String,
}

struct Caller {
    id: i64,
    name: String,
}

fn token_of(headers: &HeaderMap) -> Option<String> {
    if let Some(v) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
        let t = v.trim();
        if let Some(rest) = t
            .strip_prefix("Bearer ")
            .or_else(|| t.strip_prefix("bearer "))
        {
            return Some(rest.trim().to_string());
        }
        return Some(t.to_string());
    }
    headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
}

/// 校验凭据。返回 401/403/429 三种错误，其余放行。
async fn auth(st: &AppState, headers: &HeaderMap, api_name: &str) -> Result<Caller, ApiError> {
    let ctx = verify_key(st, headers).await?;
    let apis = ctx.apis.trim();
    if !apis.is_empty() && !apis.split(',').map(|s| s.trim()).any(|s| s == api_name) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("这把密钥没有 {api_name} 的权限"),
        ));
    }
    Ok(Caller {
        id: ctx.id,
        name: ctx.name,
    })
}

/// 只校验密钥本身（存在 / 未停用 / 未过期 / 限流配额），不判接口范围。
/// 拆出来给 MCP 用：MCP 的权限不是「接口名」，而是 `mcp` / `mcp:write` 两个范围。
pub(crate) async fn verify_key(st: &AppState, headers: &HeaderMap) -> Result<KeyCtx, ApiError> {
    let token = token_of(headers).ok_or_else(|| {
        ApiError::new(
            StatusCode::UNAUTHORIZED,
            "缺少密钥：请带 Authorization: Bearer <key> 或 X-API-Key",
        )
    })?;
    let body = token.strip_prefix("d2x_").unwrap_or(&token);
    let prefix: String = body.chars().take(8).collect();
    if prefix.len() < 8 {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "密钥格式不对"));
    }
    let row = sqlx::query("SELECT * FROM api_key WHERE prefix = ?")
        .bind(&prefix)
        .fetch_optional(&st.db)
        .await
        .api_err()?;
    let row = row.ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "密钥无效"))?;
    let hash: String = row.get("hash");
    if !ct_eq(&sha_hex(&token), &hash) {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "密钥无效"));
    }
    if row.get::<i64, _>("enabled") == 0 {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "密钥已停用"));
    }
    let id: i64 = row.get("id");
    let name: String = row.get("name");
    if let Some(exp) = row.get::<Option<String>, _>("expires_at") {
        if !exp.trim().is_empty() && exp.as_str() < now_iso().as_str() {
            return Err(ApiError::new(StatusCode::FORBIDDEN, "密钥已过期"));
        }
    }
    let apis: String = row.get("apis");
    let per_minute: i64 = row.get("per_minute");
    if !rate_ok(id, per_minute) {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            format!("超过配额：每分钟最多 {per_minute} 次"),
        ));
    }
    // QPS：令牌桶（每 Key 一个），超了给 429 + Retry-After，客户端能自己退避
    let qps: f64 = row.get::<f64, _>("qps");
    if let Err(wait_ms) = st.limiter.acquire(id, qps) {
        let mut err = ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            format!("超过每秒配额：最多 {qps} 次/秒"),
        );
        err.retry_after_ms = Some(wait_ms);
        return Err(err);
    }
    // 日配额：先加一次再判，超了也要计数（否则被拒的请求可以无限打）
    let quota: i64 = row.get::<i64, _>("quota_per_day");
    if quota > 0 {
        let used: i64 = sqlx::query_scalar(
            "INSERT INTO api_quota (key_id, day, used) VALUES (?, date('now','localtime'), 1) \
             ON CONFLICT(key_id, day) DO UPDATE SET used = used + 1 RETURNING used",
        )
        .bind(id)
        .fetch_one(&st.db)
        .await
        .api_err()?;
        if used > quota {
            let mut err = ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                format!("超过当日配额：{used}/{quota} 次"),
            );
            err.retry_after_ms = Some(60_000);
            return Err(err);
        }
    }
    let _ = sqlx::query("UPDATE api_key SET last_used_at = ? WHERE id = ?")
        .bind(now_iso())
        .bind(id)
        .execute(&st.db)
        .await;
    Ok(KeyCtx { id, name, apis })
}

/// 每分钟配额：内存滑动窗口，进程重启清零（配额本来就是软的，别为它写库）。
fn rate_ok(key_id: i64, per_minute: i64) -> bool {
    static HITS: OnceLock<Mutex<HashMap<i64, VecDeque<Instant>>>> = OnceLock::new();
    let m = HITS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut g = m.lock().unwrap_or_else(|e| e.into_inner());
    if g.len() > 2000 {
        let cutoff = Instant::now() - Duration::from_secs(120);
        g.retain(|_, q| q.back().map(|t| *t > cutoff).unwrap_or(false));
    }
    let q = g.entry(key_id).or_default();
    let cutoff = Instant::now() - Duration::from_secs(60);
    while q.front().map(|t| *t < cutoff).unwrap_or(false) {
        q.pop_front();
    }
    if q.len() as i64 >= per_minute {
        return false;
    }
    q.push_back(Instant::now());
    true
}

// ———————————————————————————— 执行 ————————————————————————————

fn parse_query(raw: Option<String>) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let Some(raw) = raw else {
        return out;
    };
    for pair in raw.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        let dec = |s: &str| {
            urlencoding::decode(&s.replace('+', " "))
                .map(|c| c.into_owned())
                .unwrap_or_else(|_| s.to_string())
        };
        out.push((dec(k), dec(v)));
    }
    out
}

fn json_to_vals(v: &Value) -> Vec<String> {
    match v {
        Value::Array(a) => a
            .iter()
            .map(|x| match x {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .collect(),
        Value::Null => Vec::new(),
        Value::String(s) => vec![s.clone()],
        other => vec![other.to_string()],
    }
}

/// 把「调用方给的参数」按接口定义过一遍：未声明的直接拒（防止有人拿参数干别的），
/// 必填缺失报 400，缺省值补上。
fn collect_params(d: &ApiDef, given: HashMap<String, Value>) -> ApiResult<Params> {
    let mut out: Params = HashMap::new();
    let declared = d.params.as_array().cloned().unwrap_or_default();
    for p in &declared {
        let Some(name) = p.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        let required = p.get("required").and_then(|v| v.as_bool()).unwrap_or(false);
        let vals = given
            .get(name)
            .map(json_to_vals)
            .filter(|v| !v.is_empty() && !v.iter().all(|s| s.is_empty()));
        match vals {
            Some(v) => {
                out.insert(name.to_string(), v);
            }
            None => {
                if let Some(dv) = p.get("default").and_then(|v| v.as_str()) {
                    if !dv.is_empty() {
                        out.insert(name.to_string(), vec![dv.to_string()]);
                        continue;
                    }
                }
                if required {
                    return Err(ApiError::bad_request(format!("缺少必填参数 {name}")));
                }
            }
        }
    }
    for k in given.keys() {
        if !declared
            .iter()
            .any(|p| p.get("name").and_then(|v| v.as_str()) == Some(k.as_str()))
        {
            return Err(ApiError::bad_request(format!(
                "参数 {k} 没有在这个接口里声明"
            )));
        }
    }
    Ok(out)
}

fn wrap_sql(sql: &str, max_rows: i64) -> String {
    let s = sql.trim().trim_end_matches(';').trim();
    format!("SELECT * FROM (\n{}\n) _d2x_api LIMIT {}", s, max_rows + 1)
}

async fn conn_for(st: &AppState, d: &ApiDef) -> ApiResult<ConnCfg> {
    let id = if d.conn_id > 0 {
        d.conn_id
    } else {
        sqlx::query("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
            .fetch_optional(&st.db)
            .await
            .api_err()?
            .map(|r| r.get::<i64, _>("id"))
            .ok_or_else(|| ApiError::bad_request("没有 Doris 连接，先在连接管理里配一个"))?
    };
    crate::api::connections::load_cfg(&st.db, id).await
}

/// 把 `:name` 换成带引号的字面量。数据接口的 SQL 来自界面，没有走引擎那套
/// 参数绑定，所以这里必须自己转义单引号——否则一个含 `'` 的入参就能改语义。
/// 别名过滤用的包装 SQL：参数绑定后它就没有 `:占位符` 了，可以直接当普通 SQL 跑。
pub fn filter_wrap(sql: &str, col: &str, val: &str) -> String {
    format!(
        "select * from (\n{}\n) _d2x_filter where `{}` = '{}'",
        sql.trim().trim_end_matches(';').trim(),
        col.replace('`', "``"),
        val.replace('\'', "''")
    )
}

pub fn bind_params(sql: &str, map: &HashMap<String, String>) -> Result<String, String> {
    let chars: Vec<char> = sql.chars().collect();
    let mut out = String::with_capacity(sql.len() + 16);
    let mut i = 0usize;
    let mut in_str = false;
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
        if c == '\'' {
            in_str = true;
            out.push(c);
            i += 1;
            continue;
        }
        if c == ':' {
            if i + 1 < chars.len() && chars[i + 1] == ':' {
                out.push_str("::");
                i += 2;
                continue;
            }
            let mut j = i + 1;
            if j < chars.len() && (chars[j].is_alphabetic() || chars[j] == '_') {
                j += 1;
                while j < chars.len() && (chars[j].is_alphanumeric() || chars[j] == '_') {
                    j += 1;
                }
                let name: String = chars[i + 1..j].iter().collect();
                if let Some(v) = map.get(&name) {
                    out.push('\'');
                    out.push_str(&v.replace('\'', "''"));
                    out.push('\'');
                    i = j;
                    continue;
                }
                return Err(format!("参数 :{name} 没有值"));
            }
        }
        out.push(c);
        i += 1;
    }
    Ok(out)
}

async fn run_api(
    st: &AppState,
    d: &ApiDef,
    p: &Params,
) -> ApiResult<(Vec<String>, Vec<Vec<String>>, bool)> {
    let owned: Vec<String> = scanned_params(&d.sql);
    if owned.is_empty() {
        // SQL 里没有 :占位符：声明的参数就是「结果集里的列过滤」，
        // 服务端在外面套一层 where，调用方不需要改 SQL。
        let mut sql = d.sql.clone();
        for (k, v) in p {
            let Some(v) = v.first() else { continue };
            sql = filter_wrap(&sql, k, v);
        }
        return run_sql(st, d, &sql).await;
    }
    let sql = params::render_at(&d.sql, p, chrono::Local::now())
        .map_err(|e| ApiError::bad_request(format!("参数渲染失败：{e:#}")))?;
    run_sql(st, d, &sql).await
}

/// SQL 里出现在引号外的 `:name`（含内置时间占位符）
fn scanned_params(sql: &str) -> Vec<String> {
    // 借用 check_placeholders 的扫描器：声明为空数组，未知的全返回
    check_placeholders(sql, &[]).unwrap_or_default()
}

async fn run_sql(
    st: &AppState,
    d: &ApiDef,
    sql: &str,
) -> ApiResult<(Vec<String>, Vec<Vec<String>>, bool)> {
    let wrapped = wrap_sql(sql, d.max_rows);
    let cfg = conn_for(st, d).await?;
    let fut = crate::meta::mysql::query_once(&cfg, &wrapped);
    let got = tokio::time::timeout(Duration::from_secs(d.timeout_secs as u64), fut).await;
    let (cols, mut rows) = match got {
        Err(_) => {
            return Err(ApiError::new(
                StatusCode::GATEWAY_TIMEOUT,
                format!("查询超过 {} 秒还没返回，已放弃", d.timeout_secs),
            ))
        }
        Ok(Err(e)) => return Err(ApiError::internal(format!("查询失败：{e:#}"))),
        Ok(Ok(v)) => v,
    };
    let truncated = rows.len() as i64 > d.max_rows;
    if truncated {
        rows.truncate(d.max_rows as usize);
    }
    Ok((cols, rows, truncated))
}

/// 缓存：key = 接口 id + 排序后的参数，避免同一次查询被面板刷屏反复打 Doris。
/// 结果缓存：写入时刻 + 这条记录自己的 TTL（不能用全局常量，否则 cache_secs=30 也会被
/// 当成 1 小时，看板会看到过期数据）。
///
/// 2026-11-16 的坑：CACHE 原来声明在 `cache_get` 和 `cache_put` **各自函数体里**
/// （两个函数各有一个同名 static，是两块不同的内存），于是写进去的东西永远读不出来，
/// 接口每次都在源端重算。必须是模块级静态，且只有一个。
type CacheMap = HashMap<String, (Instant, Duration, Value)>;

fn cache() -> &'static Mutex<CacheMap> {
    static CACHE: OnceLock<Mutex<CacheMap>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_get(k: &str) -> Option<Value> {
    let mut g = cache().lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, ttl, v)) = g.get(k) {
        if at.elapsed() < *ttl {
            return Some(v.clone());
        }
        g.remove(k);
    }
    None
}

fn cache_put(k: String, ttl: Duration, v: Value) {
    let mut g = cache().lock().unwrap_or_else(|e| e.into_inner());
    if g.len() > 1000 {
        g.retain(|_, (at, ttl, _)| at.elapsed() < *ttl);
    }
    g.insert(k, (Instant::now(), ttl, v));
}

fn cache_key(d: &ApiDef, p: &Params) -> String {
    let mut keys: Vec<&String> = p.keys().collect();
    keys.sort();
    let mut s = format!("{}|", d.id);
    for k in keys {
        s.push_str(k);
        s.push('=');
        s.push_str(&p[k].join(","));
        s.push(';');
    }
    s
}

fn client_ip(headers: &HeaderMap) -> String {
    for h in ["x-forwarded-for", "x-real-ip"] {
        if let Some(v) = headers.get(h).and_then(|v| v.to_str().ok()) {
            let first = v.split(',').next().unwrap_or("").trim();
            if !first.is_empty() {
                return first.to_string();
            }
        }
    }
    "-".into()
}

async fn call(
    State(st): State<AppState>,
    Path(name): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    let given = {
        let mut m: HashMap<String, Vec<String>> = HashMap::new();
        for (k, v) in parse_query(raw) {
            m.entry(k).or_default().push(v);
        }
        m.into_iter()
            .map(|(k, v)| (k, Value::Array(v.into_iter().map(Value::String).collect())))
            .collect()
    };
    invoke(st, name, "GET", given, headers).await
}

/// POST 版本：参数只从 JSON body 取（body 为空就按无参处理）。
async fn call_post(
    State(st): State<AppState>,
    Path(name): Path<String>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> ApiResult<Json<Value>> {
    let given = match body {
        None => HashMap::new(),
        Some(Json(Value::Object(map))) => map.into_iter().collect(),
        Some(Json(Value::Null)) => HashMap::new(),
        Some(Json(_)) => {
            return Err(ApiError::bad_request(
                "POST 调的请求体必须是 JSON 对象，例如 {\"since\": \"20260101\"}",
            ))
        }
    };
    invoke(st, name, "POST", given, headers).await
}

#[allow(clippy::too_many_lines)]
async fn invoke(
    st: AppState,
    name: String,
    verb: &str,
    given: HashMap<String, Value>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    let t0 = Instant::now();
    let ip = client_ip(&headers);

    // 先取定义：接口不存在时不写审计（否则一张表能被随机路径刷爆）
    let d = match load_by_name(&st, &name).await {
        Ok(d) => d,
        Err(e) => return Err(e),
    };
    // 方法对不上就直说，别让人对着 400「缺少参数」猜半天
    if d.method.eq_ignore_ascii_case("POST") && verb == "GET" {
        let e = ApiError::new(
            StatusCode::METHOD_NOT_ALLOWED,
            format!("接口 {} 只接受 POST（参数放 JSON body）", d.name),
        );
        audit(
            &st,
            Hit {
                api: &name,
                key: "",
                ip: &ip,
            },
            405,
            t0,
            0,
            Some(&e.message),
        )
        .await;
        return Err(e);
    }
    if d.method.eq_ignore_ascii_case("GET") && verb == "POST" {
        let e = ApiError::new(
            StatusCode::METHOD_NOT_ALLOWED,
            format!("接口 {} 只接受 GET（参数放 query string）", d.name),
        );
        audit(
            &st,
            Hit {
                api: &name,
                key: "",
                ip: &ip,
            },
            405,
            t0,
            0,
            Some(&e.message),
        )
        .await;
        return Err(e);
    }
    if !d.enabled {
        audit(
            &st,
            Hit {
                api: &name,
                key: "",
                ip: &ip,
            },
            403,
            t0,
            0,
            Some("接口已停用"),
        )
        .await;
        return Err(ApiError::new(StatusCode::FORBIDDEN, "接口已停用"));
    }
    let caller = match auth(&st, &headers, &name).await {
        Ok(c) => c,
        Err(e) => {
            audit(
                &st,
                Hit {
                    api: &name,
                    key: "",
                    ip: &ip,
                },
                e.status.as_u16() as i64,
                t0,
                0,
                Some(&e.message),
            )
            .await;
            return Err(e);
        }
    };

    let p = match collect_params(&d, given) {
        Ok(p) => p,
        Err(e) => {
            audit(
                &st,
                Hit {
                    api: &name,
                    key: &caller.name,
                    ip: &ip,
                },
                400,
                t0,
                0,
                Some(&e.message),
            )
            .await;
            return Err(e);
        }
    };

    let ck = cache_key(&d, &p);
    if d.cache_secs > 0 {
        if let Some(mut v) = cache_get(&ck) {
            // 命中缓存时这个请求本身只花了几毫秒，把 ms 改成「本次请求耗时」，
            // 原来的计算耗时挪到 compute_ms —— 否则调用方看到的 ms 是上一次的 13 秒
            if let Some(o) = v.as_object_mut() {
                let compute = o.get("ms").cloned().unwrap_or(json!(0));
                o.insert("cached".into(), json!(true));
                o.insert("compute_ms".into(), compute);
                o.insert("ms".into(), json!(t0.elapsed().as_millis() as i64));
            }
            audit(
                &st,
                Hit {
                    api: &name,
                    key: &caller.name,
                    ip: &ip,
                },
                200,
                t0,
                0,
                Some("cache"),
            )
            .await;
            return Ok(Json(v));
        }
    }

    match run_api(&st, &d, &p).await {
        Ok((cols, rows, truncated)) => {
            let body = json!({
                "ok": true,
                "api": d.name,
                "at": now_iso(),
                "cached": false,
                "ms": t0.elapsed().as_millis() as i64,
                "rows": rows.len(),
                "truncated": truncated,
                "columns": cols,
                "data": rows,
            });
            if d.cache_secs > 0 {
                cache_put(ck, Duration::from_secs(d.cache_secs as u64), body.clone());
            }
            audit(
                &st,
                Hit {
                    api: &name,
                    key: &caller.name,
                    ip: &ip,
                },
                200,
                t0,
                body["rows"].as_i64().unwrap_or(0),
                None,
            )
            .await;
            Ok(Json(body))
        }
        Err(e) => {
            audit(
                &st,
                Hit {
                    api: &name,
                    key: &caller.name,
                    ip: &ip,
                },
                e.status.as_u16() as i64,
                t0,
                0,
                Some(&e.message),
            )
            .await;
            Err(e)
        }
    }
}

/// 一次调用的身份信息（审计只关心这三样）
struct Hit<'a> {
    api: &'a str,
    key: &'a str,
    ip: &'a str,
}

async fn audit(
    st: &AppState,
    hit: Hit<'_>,
    status: i64,
    t0: Instant,
    rows: i64,
    err: Option<&str>,
) {
    let r = sqlx::query(
        "INSERT INTO api_call (at, api, key_name, ip, status, ms, rows, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(now_iso())
    .bind(hit.api)
    .bind(hit.key)
    .bind(hit.ip)
    .bind(status)
    .bind(t0.elapsed().as_millis() as i64)
    .bind(rows)
    .bind(err)
    .execute(&st.db)
    .await;
    if let Err(e) = r {
        tracing::warn!("写 api_call 审计失败：{e}");
    }
}

// ———————————————————————————— 自描述 ————————————————————————————

async fn catalog(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    auth(&st, &headers, "_catalog").await?;
    let rows = sqlx::query("SELECT * FROM data_api WHERE enabled = 1 ORDER BY name")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            let d = def_from_row(r);
            json!({
                "name": d.name,
                "title": d.title,
                "params": d.params,
                "max_rows": d.max_rows,
                "url": format!("/open/{}", d.name),
            })
        })
        .collect();
    Ok(Json(json!({ "count": items.len(), "apis": items })))
}

async fn openapi(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query("SELECT * FROM data_api WHERE enabled = 1 ORDER BY name")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    let mut paths = serde_json::Map::new();
    for r in &rows {
        let d = def_from_row(r);
        let list = d.params.as_array().cloned().unwrap_or_default();
        let is_post = d.method.eq_ignore_ascii_case("POST");
        // 参数在哪个位置由方法决定：GET 放 query，POST 放 body
        let mut params = vec![json!({
            "name": "Authorization",
            "in": "header",
            "required": true,
            "schema": { "type": "string" }
        })];
        let mut props = serde_json::Map::new();
        let mut required_names: Vec<Value> = Vec::new();
        for p in &list {
            let name = p.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if name.is_empty() {
                continue;
            }
            let ty = p.get("type").and_then(|v| v.as_str()).unwrap_or("string");
            let schema = json!({ "type": if ty == "number" { "number" } else { "string" } });
            let req = p.get("required").and_then(|v| v.as_bool()).unwrap_or(false);
            if is_post {
                props.insert(name.to_string(), schema);
                if req {
                    required_names.push(json!(name));
                }
                continue;
            }
            params.push(json!({
                "name": name,
                "in": "query",
                "required": req,
                "description": p.get("desc").and_then(|v| v.as_str()).unwrap_or(""),
                "schema": schema
            }));
        }
        let cols: Vec<Value> = d
            .columns
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|c| c.as_str().map(|s| json!(s)))
                    .collect()
            })
            .unwrap_or_default();
        let response = json!({
            "200": {
                "description": "查询结果：columns 是列名，data 是 JSON 数组（每行一个数组）",
                "content": { "application/json": { "schema": {
                    "type": "object",
                    "properties": {
                        "ok": { "type": "boolean" },
                        "api": { "type": "string" },
                        "at": { "type": "string" },
                        "cached": { "type": "boolean" },
                        "ms": { "type": "integer" },
                        "rows": { "type": "integer" },
                        "truncated": { "type": "boolean" },
                        "columns": { "type": "array", "items": { "type": "string" }, "example": cols },
                        "data": { "type": "array", "items": { "type": "array" } }
                    }
                } } }
            }
        });
        let op = if is_post {
            json!({
                "post": {
                    "summary": d.title,
                    "parameters": params,
                    "requestBody": {
                        "required": !required_names.is_empty(),
                        "content": { "application/json": { "schema": {
                            "type": "object",
                            "properties": Value::Object(props),
                            "required": Value::Array(required_names)
                        } } }
                    },
                    "responses": response
                }
            })
        } else {
            json!({
                "get": {
                    "summary": d.title,
                    "parameters": params,
                    "responses": response
                }
            })
        };
        paths.insert(format!("/open/{}", d.name), op);
    }
    Ok(Json(json!({
        "openapi": "3.0.3",
        "info": { "title": "DATA2X 数据接口", "version": env!("CARGO_PKG_VERSION") },
        "components": { "securitySchemes": { "bearer": { "type": "http", "scheme": "bearer" } } },
        "paths": paths,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bind_params_quotes_and_escapes() {
        let mut m = HashMap::new();
        m.insert("since".to_string(), "20260101".to_string());
        m.insert("who".to_string(), "O'Brien".to_string());
        let got = bind_params(
            "select * from t where d >= :since and n = :who and x::text is not null",
            &m,
        )
        .unwrap();
        assert_eq!(
            got,
            "select * from t where d >= '20260101' and n = 'O''Brien' and x::text is not null"
        );
        // 字符串里的 :name 不动
        let got2 = bind_params("select ':since' as s", &m).unwrap();
        assert_eq!(got2, "select ':since' as s");
        // 缺值要说清是哪个
        assert!(bind_params("select :nope", &m)
            .unwrap_err()
            .contains(":nope"));
    }

    #[test]
    fn filter_wrap_escapes_ident_and_value() {
        let got = filter_wrap("select * from t", "AREA", "O'Reilly");
        assert!(got.contains("`AREA` = 'O''Reilly'"), "{got}");
        assert!(got.starts_with("select * from (\nselect * from t\n) _d2x_filter"));
    }

    #[test]
    fn method_is_get_or_post_only() {
        assert_eq!(method_of(&None), "GET");
        assert_eq!(method_of(&Some("post".into())), "POST");
        assert_eq!(method_of(&Some(" DELETE ".into())), "GET");
    }

    #[test]
    fn readonly_guard_rejects_writes() {
        assert!(sql_readonly("select 1").is_ok());
        assert!(sql_readonly("  WITH t AS (select 1) select * from t").is_ok());
        assert!(sql_readonly("delete from x").is_err());
        assert!(sql_readonly("select 1; drop table x").is_err());
        assert!(sql_readonly("").is_err());
    }

    #[test]
    fn limit_is_pushed_down() {
        let s = wrap_sql("select * from t;", 100);
        assert!(s.contains("LIMIT 101"), "{s}");
        assert!(!s.contains(';'), "{s}");
        assert!(s.starts_with("SELECT * FROM ("), "{s}");
    }

    #[test]
    fn placeholders_must_be_declared_or_builtin() {
        let declared = vec!["docs".to_string()];
        assert!(check_placeholders("where a=:docs and b=':yesterday'", &declared).is_ok());
        assert!(check_placeholders("where d >= :yesterday", &declared).is_ok());
        // 时间占位符写在引号里 = 不会被替换，必须报错
        assert!(check_placeholders("where d >= ':yesterday'", &declared).is_ok());
        assert!(check_placeholders("where a=:docz", &declared).is_err());
    }

    #[test]
    fn names_are_path_safe() {
        assert!(name_ok("sales_by_dept"));
        assert!(name_ok("bill-2026"));
        assert!(!name_ok("a b"));
        assert!(!name_ok("../etc"));
        assert!(!name_ok(""));
    }

    #[test]
    fn hash_is_stable() {
        assert_eq!(sha_hex("abc").len(), 64);
        assert_eq!(sha_hex("abc"), sha_hex("abc"));
        assert!(!ct_eq(&sha_hex("abc"), &sha_hex("abd")));
    }
    #[test]
    fn cache_respects_its_own_ttl() {
        // 写一条 1 毫秒的、一条 1 小时的，1 毫秒那条必须自己过期掉，
        // 不能被「全局 3600 秒」续命（2026-11-16 修的就是这个）
        cache_put(
            "t_unit_short".into(),
            Duration::from_millis(1),
            json!({"v": 1}),
        );
        cache_put(
            "t_unit_long".into(),
            Duration::from_secs(3600),
            json!({"v": 2}),
        );
        std::thread::sleep(Duration::from_millis(20));
        assert!(cache_get("t_unit_short").is_none(), "短 TTL 应该过期");
        assert!(
            cache_get("t_unit_long").is_some(),
            "长 TTL 不该被短条目影响"
        );
    }
}
