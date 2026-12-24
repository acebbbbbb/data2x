//! 对外数据接口：把一条 SQL 注册成一个带名字、带参数、带配额的只读 HTTP 接口。
//!
//! 设计取舍（写在这里省得以后重新论证一遍）：
//!
//! 1. **只读（基础防护，不是完整保证）**。SQL 必须以 select / with 开头，且不允许出现分号；
//!    宁可拒掉合法写法，也不让一个手滑把 `delete` 发到生产库。它只是前缀 + 分号检查，
//!    不是 SQL 解析器：`SELECT ... INTO`、`WITH ... DELETE`、注释/方言副作用函数等都不在
//!    拦截范围内。要真只读，必须给 Data API 单独配只读数据库账号（仅授 SELECT）；
//!    试跑与定义管理只对 admin 开放，`require_admin` 在任何源库连接/SQL 执行之前。
//! 2. **行数下推**。`max_rows` 不是取回后截断，而是把整条 SQL 包成子查询再加
//!    `limit max_rows+1`，多取一行只是为了判断「有没有被截断」。
//! 3. **单连接、单次执行**。诊断接口那套 `query_rows_cols()` 会建两次连接、把 SQL
//!    跑两遍（为了先拿列名），对外接口承受不起，所以走 `meta::mysql::query_once`。
//! 4. **鉴权用 API Key**，只存 sha256；明文只在创建那一刻返回一次。前缀存明文是为了
//!    能按前缀找到行（否则要全表扫着比哈希）。
//! 5. **审计表 api_call** 每次调用都写一行，失败也写——出问题先看这张表，不看日志。
//! 6. **管理面仅管理员**：`/api/dataapis*`（定义、试跑、调用记录）与 `/api/keys*`
//!    的每个 handler 第一行都是 `auth::require_admin`（auth off 时按全局语义放行）。
//!    高权限 scope（`*`、`mcp:write`、空串=对 `/open` 全部允许）只有 admin 能签发/修改。
//!    `/open/openapi.json` 与 `/open` 一样，需要带 `_catalog` scope 的 API Key。

use crate::engine::params::{self, Params};
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::meta::ConnCfg;
use crate::state::AppState;
use axum::extract::{ConnectInfo, Extension, Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::Row;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::net::SocketAddr;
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
        .route("/api/keys/audit", get(key_audit))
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

/// SQL 只放行只读语句（基础防护，不是完整只读保证）：必须以 select / with 开头，
/// 且不能带分号（防止多语句）。
///
/// 边界（SEC-03）：这只是前缀 + 分号检查，不是 SQL 解析器，挡不住
/// `SELECT ... INTO`、`WITH ... DELETE/UPDATE`、注释/方言副作用函数等写法。它只用于
/// 挡住手滑写错语句，**不能替代数据库只读账号**。因此两个试跑入口只对 admin 开放
/// （`require_admin` 在 SQL 校验、`load_api`、`conn_for` 之前）；将来若要向非 admin
/// 开放预览/试跑，必须补 AST 级只读校验 + 表级授权并 fail-closed。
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

// ———————————————————————————— 管理接口（仅管理员） ————————————————————————————

/// 把 `apis` 按逗号切成非空 scope（与 `/open`、MCP 的匹配规则一致：逗号分隔、trim、忽略空项）。
fn scope_tokens(apis: &str) -> Vec<&str> {
    apis.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect()
}

/// 高权限/敏感 scope 判定（只用于「谁能签发/修改 Key」的闸门，不改变鉴权语义）：
/// - `*`：MCP 全权；
/// - `mcp:write`：MCP 写权限，大小写不敏感（宁可保守）；
/// - 空串（或只有逗号/空白）：`/open` 全部允许 + MCP 只读，是历史敏感语义，同样按高权限处理。
///
/// 注意：`*` 在 `/open` 里**不是**通配符，MCP 的 `scope_ok` 也区分大小写；这里只决定
/// 「非 admin 不能签发」，不改变实际匹配规则。
fn scope_is_elevated(apis: &str) -> bool {
    let tokens = scope_tokens(apis);
    tokens.is_empty()
        || tokens
            .iter()
            .any(|s| *s == "*" || s.eq_ignore_ascii_case("mcp:write"))
}

/// 签发/修改 Key 的 scope 闸门（纯函数，便于单测）：非管理员不得签发高权限 scope。
fn ensure_scope_issuable(apis: &str, caller_is_admin: bool) -> ApiResult<()> {
    if scope_is_elevated(apis) && !caller_is_admin {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "只有管理员能签发或修改 mcp:write / * / 空串（全部允许）等高权限 scope",
        ));
    }
    Ok(())
}

/// 带请求上下文的 scope 闸门：只有高权限 scope 才重新向 `require_admin` 求证；
/// 求证失败（未登录 / 非 admin / DB 异常）一律按非管理员处理，fail-closed。
async fn ensure_scope_grant(st: &AppState, headers: &HeaderMap, apis: &str) -> ApiResult<()> {
    if !scope_is_elevated(apis) {
        return Ok(());
    }
    let admin = crate::api::auth::require_admin(st, headers).await.is_ok();
    ensure_scope_issuable(apis, admin)
}

async fn list(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    crate::api::auth::require_admin(&st, &headers).await?;
    let rows = sqlx::query("SELECT * FROM data_api ORDER BY id DESC")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    let items: Vec<ApiOut> = rows.iter().map(|r| def_from_row(r).into()).collect();
    Ok(Json(json!({ "items": items })))
}

async fn one(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    headers: HeaderMap,
) -> ApiResult<Json<ApiOut>> {
    crate::api::auth::require_admin(&st, &headers).await?;
    Ok(Json(load_api(&st, id).await?.into()))
}

async fn create(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<ApiIn>,
) -> ApiResult<Json<ApiOut>> {
    crate::api::auth::require_admin(&st, &headers).await?;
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
    headers: HeaderMap,
    Json(input): Json<ApiIn>,
) -> ApiResult<Json<ApiOut>> {
    crate::api::auth::require_admin(&st, &headers).await?;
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

async fn remove(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    crate::api::auth::require_admin(&st, &headers).await?;
    sqlx::query("DELETE FROM data_api WHERE id = ?")
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    Ok(Json(json!({ "ok": true })))
}

/// 「先测一下这条 SQL 能不能跑」——不用先保存接口。
/// 没给 params 时用 SQL 自己的字面量（只适合没有 `:占位符` 的 SQL）。
///
/// 只有管理员能试跑：`require_admin` 必须在第一行，先于 SQL 校验与 `run_sql`/`conn_for`，
/// 这样拒绝时不会建立源库连接、不会发送任何 SQL。`sql_readonly` 只是基础前缀检查，
/// 不是完整只读保证；真实隔离依赖给 Data API 配只读 DB 账号（见 `sql_readonly` 注释）。
/// 行数/超时边界：`max_rows` 默认 20、clamp 到 1..=1000；`timeout_secs` 默认 20、
/// clamp 到 1..=60，超时由 `run_sql` 映射为 504。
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

async fn test_run(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<TestIn>,
) -> ApiResult<Json<Value>> {
    crate::api::auth::require_admin(&st, &headers).await?;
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

/// 只有管理员能试跑已保存的接口（含已停用定义）：`require_admin` 先于 `load_api`/`run_api`，
/// 拒绝时既不读定义也不连源库。行数与超时取定义里的 `max_rows`（1..=10000）与
/// `timeout_secs`（1..=60），由 `run_sql` 下推/截断并做超时映射。
async fn try_run(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    headers: HeaderMap,
    Json(body): Json<TryIn>,
) -> ApiResult<Json<Value>> {
    crate::api::auth::require_admin(&st, &headers).await?;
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

async fn calls(
    State(st): State<AppState>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    crate::api::auth::require_admin(&st, &headers).await?;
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
    // P1-06：缓存观测与调用记录同一管理面返回（admin only，不新增路由）。
    Ok(Json(json!({ "items": items, "cache": cache_stats() })))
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

/// DATA-02：Key 生命周期审计用的快照。只含元数据，绝不含完整 Key / prefix / hash。
#[derive(Debug, Clone)]
struct KeySnapshot {
    id: i64,
    name: String,
    apis: String,
    enabled: bool,
    per_minute: i64,
    qps: f64,
    quota_per_day: i64,
    expires_at: Option<String>,
}

impl KeySnapshot {
    /// 审计载荷：所有可改元数据（不含 id 之外的任何密钥材料）。
    fn meta(&self) -> Value {
        json!({
            "name": self.name,
            "apis": self.apis,
            "enabled": self.enabled,
            "per_minute": self.per_minute,
            "qps": self.qps,
            "quota_per_day": self.quota_per_day,
            "expires_at": self.expires_at,
        })
    }
}

async fn key_snapshot(
    conn: &mut sqlx::SqliteConnection,
    id: i64,
) -> ApiResult<Option<KeySnapshot>> {
    let row = sqlx::query(
        "SELECT id, name, apis, enabled, per_minute, qps, quota_per_day, expires_at \
         FROM api_key WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(conn)
    .await
    .api_err()?;
    Ok(row.map(|r| KeySnapshot {
        id: r.get("id"),
        name: r.get("name"),
        apis: r.get("apis"),
        enabled: r.get::<i64, _>("enabled") != 0,
        per_minute: r.get("per_minute"),
        qps: r.get("qps"),
        quota_per_day: r.get("quota_per_day"),
        expires_at: r.get("expires_at"),
    }))
}

/// 写一条管理操作审计。必须在调用方的同一个事务里执行：审计写失败则操作回滚。
async fn key_audit_write(
    conn: &mut sqlx::SqliteConnection,
    actor: Option<&crate::auth::User>,
    operation: &str,
    old: Option<&KeySnapshot>,
    new: Option<&KeySnapshot>,
) -> ApiResult<()> {
    let target = new
        .or(old)
        .ok_or_else(|| ApiError::internal("审计缺少 Key 快照"))?;
    let (actor_id, actor_name): (Option<i64>, &str) = match actor {
        Some(u) => (Some(u.id), u.username.as_str()),
        None => (None, "local"),
    };
    let old_enabled = old.map(|k| if k.enabled { 1i64 } else { 0i64 });
    let new_enabled = new.map(|k| if k.enabled { 1i64 } else { 0i64 });
    let old_meta = old.map(|k| k.meta().to_string());
    let new_meta = new.map(|k| k.meta().to_string());
    sqlx::query(
        "INSERT INTO api_key_audit \
         (at, actor_id, actor, operation, key_id, key_name, old_scope, new_scope, old_enabled, new_enabled, old_meta, new_meta) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(now_iso())
    .bind(actor_id)
    .bind(actor_name)
    .bind(operation)
    .bind(target.id)
    .bind(&target.name)
    .bind(old.map(|k| k.apis.as_str()))
    .bind(new.map(|k| k.apis.as_str()))
    .bind(old_enabled)
    .bind(new_enabled)
    .bind(&old_meta)
    .bind(&new_meta)
    .execute(conn)
    .await
    .api_err()?;
    Ok(())
}

async fn keys(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    crate::api::auth::require_admin(&st, &headers).await?;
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
    headers: HeaderMap,
    Json(input): Json<KeyIn>,
) -> ApiResult<Json<Value>> {
    let actor = crate::api::auth::require_admin_actor(&st, &headers).await?;
    // 纵深第二道闸：即使入口检查以后被误删或放宽，非 admin 也不能签发高权限 scope。
    ensure_scope_grant(&st, &headers, input.apis.trim()).await?;
    if input.name.trim().is_empty() {
        return Err(ApiError::bad_request("密钥名称不能为空"));
    }
    let body = rand_hex(24); // 48 位十六进制
    let full = format!("d2x_{body}");
    let prefix = body.chars().take(8).collect::<String>();
    let hash = sha_hex(&full);
    let ts = now_iso();
    let mut tx = st.db.begin().await.api_err()?;
    let res = sqlx::query(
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
    .execute(&mut *tx)
    .await
    ;
    let res = match res {
        Ok(r) => r,
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("UNIQUE") {
                return Err(ApiError::bad_request(format!(
                    "密钥名称 {} 已被占用",
                    input.name.trim()
                )));
            }
            return Err(ApiError::internal(msg));
        }
    };
    let new = key_snapshot(&mut tx, res.last_insert_rowid())
        .await?
        .ok_or_else(|| ApiError::internal("新建 Key 后读不到快照"))?;
    key_audit_write(&mut tx, actor.as_ref(), "create", None, Some(&new)).await?;
    tx.commit().await.api_err()?;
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
    headers: HeaderMap,
    Json(input): Json<KeyPatch>,
) -> ApiResult<Json<Value>> {
    let actor = crate::api::auth::require_admin_actor(&st, &headers).await?;
    // 改 scope（含扩成 * / mcp:write、改成空串=全部允许）也要过签发闸门；
    // enabled / expires_at / 配额等其它字段的修改已由上面的 require_admin 统一挡住。
    if let Some(apis) = &input.apis {
        ensure_scope_grant(&st, &headers, apis.trim()).await?;
    }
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
    let mut tx = st.db.begin().await.api_err()?;
    let old = key_snapshot(&mut tx, id)
        .await?
        .ok_or_else(|| ApiError::not_found("密钥不存在"))?;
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
    let n = q
        .bind(id)
        .execute(&mut *tx)
        .await
        .api_err()?
        .rows_affected();
    if n == 0 {
        return Err(ApiError::not_found("密钥不存在"));
    }
    let new = key_snapshot(&mut tx, id)
        .await?
        .ok_or_else(|| ApiError::internal("更新 Key 后读不到快照"))?;
    // 只有启停状态变化（其余元数据不变）时记为 enable/disable，其余记为 update。
    let operation = if old.enabled != new.enabled && old.name == new.name && old.apis == new.apis {
        if new.enabled {
            "enable"
        } else {
            "disable"
        }
    } else {
        "update"
    };
    key_audit_write(&mut tx, actor.as_ref(), operation, Some(&old), Some(&new)).await?;
    tx.commit().await.api_err()?;
    Ok(Json(json!({ "ok": true })))
}

/// 近 N 天用量：给前端画柱状/看配额用。缺的天补 0，别让前端自己猜。
async fn key_usage(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    crate::api::auth::require_admin(&st, &headers).await?;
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

async fn remove_key(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    let actor = crate::api::auth::require_admin_actor(&st, &headers).await?;
    let mut tx = st.db.begin().await.api_err()?;
    let Some(old) = key_snapshot(&mut tx, id).await? else {
        // 与历史行为保持一致：删除不存在的 Key 仍是幂等成功，但没有发生删除就不写审计。
        return Ok(Json(json!({ "ok": true })));
    };
    sqlx::query("DELETE FROM api_key WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await
        .api_err()?;
    key_audit_write(&mut tx, actor.as_ref(), "delete", Some(&old), None).await?;
    tx.commit().await.api_err()?;
    Ok(Json(json!({ "ok": true })))
}

/// DATA-02：管理员查看 API Key 生命周期审计。默认最近 100 条，可用 `key_id` / `limit` 过滤。
async fn key_audit(
    State(st): State<AppState>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    crate::api::auth::require_admin(&st, &headers).await?;
    let q = parse_query(raw);
    let find = |key: &str| q.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str());
    let limit: i64 = find("limit")
        .and_then(|v| v.parse().ok())
        .unwrap_or(100)
        .clamp(1, 500);
    let key_id: Option<i64> = match find("key_id") {
        Some(v) => Some(
            v.parse()
                .map_err(|_| ApiError::bad_request("key_id 必须是整数"))?,
        ),
        None => None,
    };
    let rows = if let Some(kid) = key_id {
        sqlx::query(
            "SELECT id, at, actor_id, actor, operation, key_id, key_name, old_scope, new_scope, old_enabled, new_enabled, old_meta, new_meta \
             FROM api_key_audit WHERE key_id = ? ORDER BY id DESC LIMIT ?",
        )
        .bind(kid)
        .bind(limit)
        .fetch_all(&st.db)
        .await
        .api_err()?
    } else {
        sqlx::query(
            "SELECT id, at, actor_id, actor, operation, key_id, key_name, old_scope, new_scope, old_enabled, new_enabled, old_meta, new_meta \
             FROM api_key_audit ORDER BY id DESC LIMIT ?",
        )
        .bind(limit)
        .fetch_all(&st.db)
        .await
        .api_err()?
    };
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<i64, _>("id"),
                "at": r.get::<String, _>("at"),
                "actor_id": r.get::<Option<i64>, _>("actor_id"),
                "actor": r.get::<String, _>("actor"),
                "operation": r.get::<String, _>("operation"),
                "key_id": r.get::<i64, _>("key_id"),
                "key_name": r.get::<Option<String>, _>("key_name"),
                "old_scope": r.get::<Option<String>, _>("old_scope"),
                "new_scope": r.get::<Option<String>, _>("new_scope"),
                "old_enabled": r.get::<Option<i64>, _>("old_enabled").map(|v| v != 0),
                "new_enabled": r.get::<Option<i64>, _>("new_enabled").map(|v| v != 0),
                "old_meta": r.get::<Option<String>, _>("old_meta").and_then(|s| serde_json::from_str::<Value>(&s).ok()),
                "new_meta": r.get::<Option<String>, _>("new_meta").and_then(|s| serde_json::from_str::<Value>(&s).ok()),
            })
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

/// 校验通过的密钥身份。`/open/*` 和 MCP 共用同一张 api_key 表。
pub(crate) struct KeyCtx {
    pub id: i64,
    pub name: String,
    /// 允许的接口名/权限范围，逗号分隔。空 = 不限制接口名（`/open` 全部允许、MCP 只读）；
    /// 这是敏感 scope，仅 admin 能签发/修改。`*` 只在 MCP 表示全权，在 `/open` 里不视作通配符。
    pub apis: String,
}

struct Caller {
    /// 审计表 `api_call` 目前只记 key_name；保留 id 供后续按 key_id 关联。
    #[allow(dead_code)]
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

/// 校验 API Key 并检查是否允许访问某个接口名/保留范围（`_catalog`）。
///
/// `apis` 空 = 不限制接口名（历史语义，敏感 scope，仅 admin 可签发）；非空时按逗号切分、
/// 逐项精确匹配（区分大小写）。`*` 只在 MCP 里表示全权，在 `/open` 里不视作通配符。
/// 返回 401/403/429 三种错误，其余放行。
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

/// 解析后的只读连接：`cfg` 用于真正连源库，`fingerprint` 是整行 conn 配置的摘要，
/// 参与 Data API 缓存身份（连接改 host/只读账号/只读开关/证书等都会换 key）。
#[derive(Debug, Clone)]
struct ResolvedConn {
    id: i64,
    cfg: ConnCfg,
    fingerprint: String,
}

/// 对 `conn` 整行做规范化 JSON 摘要。只用于缓存身份，不参与鉴权决策；
/// 密码字段只参与摘要（密文），不会出现在缓存 key 或响应里。
fn conn_identity_digest(row: &sqlx::sqlite::SqliteRow) -> String {
    let identity = json!({
        "id": row.try_get::<i64, _>("id").ok(),
        "name": row.try_get::<String, _>("name").ok(),
        "kind": row.try_get::<String, _>("kind").ok(),
        "host": row.try_get::<String, _>("host").ok(),
        "port": row.try_get::<Option<i64>, _>("port").ok(),
        "database": row.try_get::<Option<String>, _>("database").ok(),
        "username": row.try_get::<String, _>("username").ok(),
        "password": row.try_get::<String, _>("password").ok(),
        "options": row.try_get::<Option<String>, _>("options").ok(),
        "remark": row.try_get::<Option<String>, _>("remark").ok(),
        "doris_scheme": row.try_get::<Option<String>, _>("doris_scheme").ok(),
        "doris_tls_verify": row.try_get::<Option<i64>, _>("doris_tls_verify").ok(),
        "doris_be_hosts": row.try_get::<Option<String>, _>("doris_be_hosts").ok(),
        "doris_ca_pem": row.try_get::<Option<String>, _>("doris_ca_pem").ok(),
        "data_readonly": row.try_get::<Option<i64>, _>("data_readonly").ok(),
        "data_ro_username": row.try_get::<Option<String>, _>("data_ro_username").ok(),
        "data_ro_password": row.try_get::<Option<String>, _>("data_ro_password").ok(),
        "created_at": row.try_get::<Option<String>, _>("created_at").ok(),
        "updated_at": row.try_get::<Option<String>, _>("updated_at").ok(),
    });
    sha_hex(&serde_json::to_string(&identity).unwrap_or_default())
}

/// P2-01：一次 Data API 请求的统一 deadline。
///
/// 连接解析（含默认连接选择）、`SHOW GRANTS` 只读校验、用户 SQL 执行共用同一个截止时刻；
/// 每一阶段只能用「剩余时间」，任一段超时都映射为 504，不能用新的计时重新开始。
/// 超时即放弃，不允许回退到旧缓存或旧连接配置（fail-closed）。
#[derive(Debug, Clone, Copy)]
struct Deadline(Instant);

impl Deadline {
    fn after_secs(secs: i64) -> Self {
        // 与旧实现一致：超时预算至少按 1 秒计（timeout_secs 由定义校验保证 >=1）。
        Self(Instant::now() + Duration::from_secs(secs.max(1) as u64))
    }

    #[cfg(test)]
    fn in_duration(d: Duration) -> Self {
        Self(Instant::now() + d)
    }

    fn remaining(&self) -> Duration {
        self.0.saturating_duration_since(Instant::now())
    }

    fn is_expired(&self) -> bool {
        Instant::now() >= self.0
    }

    /// 在截止时刻前等待 `fut`；已过期或到点未完成都返回 `on_timeout()`。
    async fn wait<F: std::future::Future>(
        &self,
        fut: F,
        on_timeout: impl FnOnce() -> ApiError,
    ) -> ApiResult<F::Output> {
        if self.is_expired() {
            return Err(on_timeout());
        }
        match tokio::time::timeout(self.remaining(), fut).await {
            Ok(v) => Ok(v),
            Err(_) => Err(on_timeout()),
        }
    }
}

fn resolve_timeout_error(d: &ApiDef) -> ApiError {
    ApiError::new(
        StatusCode::GATEWAY_TIMEOUT,
        format!("连接解析超过 {} 秒超时上限，已放弃", d.timeout_secs.max(1)),
    )
}

fn grants_timeout_error(timeout_secs: i64) -> ApiError {
    ApiError::new(
        StatusCode::GATEWAY_TIMEOUT,
        format!(
            "只读权限校验（SHOW GRANTS）超过 {} 秒超时上限，已放弃",
            timeout_secs.max(1)
        ),
    )
}

/// P1-05：**一次 SQL 读完整连接快照**，并只用这一行完成全部校验与 `ConnCfg` 构造。
///
/// 旧实现分 3~4 次查 `conn`（先查 data_readonly，再 `SELECT *`，最后 `load_cfg` 又查一遍），
/// 期间管理员修改连接会出现「用 A 行的只读标记放行、却拿 B 行的 host/密码去连接」的撕裂。
/// 现在：显式连接 `SELECT * FROM conn WHERE id = ?`；默认连接用一条带优先级的
/// `SELECT * ... LIMIT 1`（优先已标记只读且只读凭据齐全的 Doris 连接，否则回落到 id 最小的
/// Doris 连接，以便给出具体的拒绝原因）。校验 kind / data_readonly / 只读凭据、计算整行
/// fingerprint、解出只读账号密码并构造 `ConnCfg` 全部基于同一个 `SqliteRow`，不再 `load_cfg`。
///
/// 请求快照语义：一次请求只在开头解析一次连接；之后的 `SHOW GRANTS` 与用户 SQL 都使用这份
/// 已验证的快照。即使执行期间管理员改了连接，本次请求仍用已验证快照、不会中途换连接或凭据；
/// 下一次请求会重新读取并采用新配置。只读开关关闭后，已缓存结果也不会被返回（invoke 先校验）。
///
/// `deadline`：解析阶段也受请求统一 deadline 约束（超时 504）；`None` 供测试/兼容调用不设超时。
async fn resolve_conn_for_until(
    st: &AppState,
    d: &ApiDef,
    deadline: Option<Deadline>,
) -> ApiResult<ResolvedConn> {
    // DATA-02：Data API 的只读边界必须是「独立凭据 + 数据库权限」，不能靠同一连接行
    // 的自证布尔值或 SQL 语法黑名单。管理员为连接填写专属只读账号
    // （data_ro_username / data_ro_password，后者加密存储）并勾选 data_readonly；
    // 这里只使用专属只读凭据构造源库连接配置，绝不复用同步任务的主账号。
    // 真正执行前 `run_sql` 还会用 `SHOW GRANTS` 校验该账号没有任何写/管理权限。
    // `data_readonly=0` 或缺少只读凭据一律 fail-closed 拒绝。
    let fut = async {
        if d.conn_id > 0 {
            let row = sqlx::query("SELECT * FROM conn WHERE id = ?")
                .bind(d.conn_id)
                .fetch_optional(&st.db)
                .await
                .api_err()?;
            row.ok_or_else(|| ApiError::not_found(format!("连接 {} 不存在", d.conn_id)))
        } else {
            // 一条 SQL 同时完成「选择 + 取整行」：优先只读凭据齐全的 Doris 连接；
            // 没有时回落到 id 最小的 Doris 连接，后面会按同一行给出具体拒绝原因。
            let row = sqlx::query(
                "SELECT * FROM conn WHERE kind = 'doris' \
                 ORDER BY CASE WHEN COALESCE(data_readonly, 0) <> 0 \
                                    AND TRIM(COALESCE(data_ro_username, '')) <> '' \
                                    AND COALESCE(data_ro_password, '') <> '' \
                               THEN 0 ELSE 1 END, id \
                 LIMIT 1",
            )
            .fetch_optional(&st.db)
            .await
            .api_err()?;
            row.ok_or_else(|| ApiError::bad_request("没有 Doris 连接，先在连接管理里配一个"))
        }
    };
    let row = match deadline {
        Some(dl) => dl.wait(fut, || resolve_timeout_error(d)).await??,
        None => fut.await?,
    };

    let id: i64 = row.get("id");
    let kind: String = row.try_get("kind").unwrap_or_default();
    let kind_norm = kind.trim().to_ascii_lowercase();
    // 显式连接拒绝 HANA 等 Data API 不支持的类型；默认查询已限定 kind='doris'，
    // 这里再按同一行兜底校验，避免将来放宽默认查询时漏掉。
    if kind_norm != "doris" && kind_norm != "mysql" {
        return Err(ApiError::bad_request(format!(
            "连接 #{id} 的类型 `{}` 不支持 Data API（仅支持 Doris / MySQL 只读连接）",
            kind.trim()
        )));
    }
    let readonly = row
        .get::<Option<i64>, _>("data_readonly")
        .map(|v| v != 0)
        .unwrap_or(false);
    if !readonly {
        return Err(ApiError::bad_request(format!(
            "连接 #{id} 未标记为「Data API 只读连接」，已拒绝。请为 Data API 配置使用只读数据库账号的连接，并在连接管理里勾选「Data API 只读连接」并填写专属只读账号；写库请走同步任务。"
        )));
    }
    let ro_username: String = row
        .get::<Option<String>, _>("data_ro_username")
        .unwrap_or_default();
    let ro_password: String = row
        .get::<Option<String>, _>("data_ro_password")
        .unwrap_or_default();
    if ro_username.trim().is_empty() || ro_password.is_empty() {
        return Err(ApiError::bad_request(format!(
            "连接 #{id} 已标记为「Data API 只读连接」，但没有配置专属只读账号（只读用户名/只读密码）。请在连接管理里填写只读数据库账号；Data API 不会复用同步任务的主账号。"
        )));
    }
    // 指纹覆盖整行（含主账号与只读凭据密文、只读开关、TLS/证书等）；同一行既用于校验也用于连接。
    let fingerprint = conn_identity_digest(&row);
    // 与 connections::load_cfg 相同的字段映射，但只基于这一行，不再二次查库。
    let cfg = ConnCfg {
        kind,
        host: row.try_get("host").unwrap_or_default(),
        port: row
            .try_get::<Option<i64>, _>("port")
            .unwrap_or(None)
            .unwrap_or(0) as u16,
        database: row.try_get("database").unwrap_or(None),
        username: ro_username.trim().to_string(),
        password: crate::crypto::decrypt(&ro_password),
        options: row.try_get("options").unwrap_or(None),
        doris_scheme: row.try_get("doris_scheme").unwrap_or(None),
        doris_tls_verify: row
            .try_get::<Option<i64>, _>("doris_tls_verify")
            .unwrap_or(None)
            .map(|v| v != 0),
        doris_be_hosts: row.try_get("doris_be_hosts").unwrap_or(None),
        doris_ca_pem: row.try_get("doris_ca_pem").unwrap_or(None),
    };
    Ok(ResolvedConn {
        id,
        cfg,
        fingerprint,
    })
}

/// 兼容既有调用/测试：不带 deadline 的解析（内部仅转调 `_until`）。
#[allow(dead_code)] // 无 deadline 的便捷入口，保留给调用方/测试；invoke 走 verified_conn_for_until。
async fn resolve_conn_for(st: &AppState, d: &ApiDef) -> ApiResult<ResolvedConn> {
    resolve_conn_for_until(st, d, None).await
}

/// 兼容既有调用/测试：只要解析后的连接配置。
#[cfg(test)]
async fn conn_for(st: &AppState, d: &ApiDef) -> ApiResult<ConnCfg> {
    Ok(resolve_conn_for(st, d).await?.cfg)
}

/// 允许出现在只读账号 `SHOW GRANTS` 里的权限（其余一律拒绝，fail-closed）。
/// 注意不要把 `GRANT` 本身当禁词：每一条授权都以 `GRANT` 开头。
fn readonly_grant_privilege_allowed(raw: &str) -> bool {
    let p = raw.trim();
    if p.is_empty() {
        return true;
    }
    // 列级授权如 `SELECT (col1, col2)`：只看括号前的权限名。
    let head = p.split('(').next().unwrap_or(p).trim().to_ascii_uppercase();
    // MySQL：SELECT / USAGE / SHOW VIEW / SHOW DATABASES；
    // Apache Doris：SELECT_PRIV / USAGE_PRIV（`SHOW GRANTS` 用 *_PRIV 后缀）。两组都是只读权限名。
    matches!(
        head.as_str(),
        "USAGE" | "USAGE_PRIV" | "SELECT" | "SELECT_PRIV" | "SHOW VIEW" | "SHOW DATABASES"
    )
}

/// 按**括号深度 0** 的逗号切分权限列表：列级授权 `SELECT (a, b)` 里的逗号不能当权限分隔符。
fn split_grant_privileges(privs: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut start = 0usize;
    for (i, ch) in privs.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth -= 1,
            ',' if depth == 0 => {
                out.push(&privs[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    out.push(&privs[start..]);
    out
}

/// 解析 `SHOW GRANTS` 返回行：只接受只读权限（SELECT / SHOW VIEW 等）。
/// 每条授权行的格式为 `GRANT <priv>[, <priv>...] ON ... TO ... [WITH GRANT OPTION]`；
/// 任何无法识别的权限（ALL、INSERT、CREATE、角色授权等）都视为不可验证并拒绝。
fn parse_readonly_grants(rows: &[Vec<String>]) -> Result<(), String> {
    let mut checked = 0usize;
    for row in rows {
        let line = row
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        if line.is_empty() {
            continue;
        }
        let upper = line.to_ascii_uppercase();
        if upper.contains("WITH GRANT OPTION") {
            return Err(format!("只读账号拥有 GRANT OPTION（{}）", line));
        }
        let first = upper.split_whitespace().next().unwrap_or("");
        if first != "GRANT" {
            return Err(format!("无法识别的授权行（{}）", line));
        }
        let after_grant = upper.trim_start_matches("GRANT").trim();
        let privs = after_grant.split(" ON ").next().unwrap_or("");
        if privs.is_empty() {
            return Err(format!("无法解析的授权行（{}）", line));
        }
        let parts = split_grant_privileges(privs);
        // 括号不配平（如 `SELECT (a, b`）说明授权文本异常，不能按只读放行。
        if privs.chars().filter(|c| *c == '(').count()
            != privs.chars().filter(|c| *c == ')').count()
        {
            return Err(format!("无法解析的授权行（{}）", line));
        }
        for p in parts {
            if !readonly_grant_privilege_allowed(p) {
                return Err(format!("只读账号拥有非只读权限 `{}`（{}）", p.trim(), line));
            }
        }
        checked += 1;
    }
    if checked == 0 {
        return Err("SHOW GRANTS 没有返回任何授权信息，无法确认只读权限".into());
    }
    Ok(())
}

/// DATA-02：执行 Data API 查询前（包括缓存命中前），用只读账号自身执行 `SHOW GRANTS`
/// 并核对权限。MySQL / Doris 都支持当前用户执行 `SHOW GRANTS`；失败或出现任何写/管理权限即拒绝。
/// 成功时返回规范化授权结果的摘要，供缓存身份使用：外部 GRANT/REVOKE 会改变该摘要。
///
/// P2-01：区分「无法确认权限」（数据库连不上 / 认证失败 / 超时 → 5xx，fail-closed）
/// 与「确认权限不足」（SHOW GRANTS 成功但含写/管理权限 → 403）。旧实现两者都 400。
fn grants_outcome(username: &str, got: Result<Vec<Vec<String>>, String>) -> ApiResult<String> {
    let rows = match got {
        Ok(rows) => rows,
        Err(e) => {
            return Err(ApiError::new(
                StatusCode::BAD_GATEWAY,
                format!(
                    "无法确认 Data API 只读账号 {username} 的数据库权限（SHOW GRANTS 失败）：{e}"
                ),
            ))
        }
    };
    parse_readonly_grants(&rows).map_err(|e| {
        ApiError::new(
            StatusCode::FORBIDDEN,
            format!("Data API 只读账号 {username} 权限校验失败：{e}"),
        )
    })?;
    Ok(sha_hex(&serde_json::to_string(&rows).unwrap_or_default()))
}

async fn verify_readonly_account(
    cfg: &ConnCfg,
    deadline: Option<Deadline>,
    timeout_secs: i64,
) -> ApiResult<String> {
    // 仅测试：按端口注入 SHOW GRANTS 的模拟结果 / 失败 / 慢查询（生产构建不编译这段）。
    #[cfg(test)]
    if let Some(mock) = test_hooks::grants_for(cfg.port) {
        let got: Result<Vec<Vec<String>>, String> = match mock {
            test_hooks::MockGrants::Rows(rows) => Ok(rows),
            test_hooks::MockGrants::Fail(e) => Err(e),
            test_hooks::MockGrants::Sleep(d) => {
                let sleep = tokio::time::sleep(d);
                match deadline {
                    Some(dl) => {
                        dl.wait(sleep, || grants_timeout_error(timeout_secs))
                            .await?;
                        Ok(vec![vec!["GRANT SELECT ON `db`.* TO 'ro'@'%'".to_string()]])
                    }
                    None => {
                        sleep.await;
                        Ok(vec![vec!["GRANT SELECT ON `db`.* TO 'ro'@'%'".to_string()]])
                    }
                }
            }
        };
        return grants_outcome(&cfg.username, got);
    }
    let fut = crate::meta::mysql::query_once(cfg, "SHOW GRANTS");
    let got = match deadline {
        Some(dl) => dl
            .wait(fut, || grants_timeout_error(timeout_secs))
            .await?
            .map(|(_cols, rows)| rows)
            .map_err(|e| format!("{e:#}")),
        None => fut
            .await
            .map(|(_cols, rows)| rows)
            .map_err(|e| format!("{e:#}")),
    };
    grants_outcome(&cfg.username, got)
}

/// 解析只读连接 + 实际执行 `SHOW GRANTS` 并核对权限，返回带摘要的连接上下文。
/// 第三轮复审 P1：Data API 的每次请求（包括缓存命中的请求）都必须先经过这里：
/// - 关闭 `data_readonly` / 清空只读凭据 → `resolve_conn_for` 直接 400，旧缓存不会被使用；
/// - 外部 GRANT/REVOKE 改变权限行 → `grants_fingerprint` 变化，旧缓存 key 失配；
/// - 数据库不可达 / SHOW GRANTS 失败 → fail-closed，不返回旧缓存。
#[derive(Debug, Clone)]
struct VerifiedConn {
    conn: ResolvedConn,
    grants_fingerprint: String,
}

/// P1-05 + P2-01：连接解析与 `SHOW GRANTS` 校验都使用同一份连接快照、同一个 deadline。
async fn verified_conn_for_until(
    st: &AppState,
    d: &ApiDef,
    deadline: Option<Deadline>,
) -> ApiResult<VerifiedConn> {
    let conn = resolve_conn_for_until(st, d, deadline).await?;
    let grants_fingerprint = verify_readonly_account(&conn.cfg, deadline, d.timeout_secs).await?;
    Ok(VerifiedConn {
        conn,
        grants_fingerprint,
    })
}

/// 把 `:name` 换成带引号的字面量。数据接口的 SQL 来自界面，没有走引擎那套
/// 参数绑定，所以这里必须自己转义单引号——否则一个含 `'` 的入参就能改语义。
/// 别名过滤用的包装 SQL：参数绑定后它就没有 `:占位符` 了，可以直接当普通 SQL 跑。
pub fn filter_wrap(sql: &str, col: &str, val: &str) -> String {
    format!(
        "select * from (\n{}\n) _d2x_filter where `{}` = {}",
        sql.trim().trim_end_matches(';').trim(),
        col.replace('`', "``"),
        crate::sql_literal::mysql_literal(val)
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
                    out.push_str(&crate::sql_literal::mysql_literal(&v));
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

fn query_timeout_error(d: &ApiDef) -> ApiError {
    ApiError::new(
        StatusCode::GATEWAY_TIMEOUT,
        format!("查询超过 {} 秒还没返回，已放弃", d.timeout_secs),
    )
}

async fn run_api(
    st: &AppState,
    d: &ApiDef,
    p: &Params,
) -> ApiResult<(Vec<String>, Vec<Vec<String>>, bool)> {
    let deadline = Deadline::after_secs(d.timeout_secs);
    let vc = verified_conn_for_until(st, d, Some(deadline)).await?;
    run_api_with_conn_until(d, p, &vc.conn.cfg, deadline).await
}

async fn run_api_with_conn_until(
    d: &ApiDef,
    p: &Params,
    cfg: &ConnCfg,
    deadline: Deadline,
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
        return run_sql_with_conn_until(d, &sql, cfg, deadline).await;
    }
    let sql = params::render_at_mysql(&d.sql, p, chrono::Local::now())
        .map_err(|e| ApiError::bad_request(format!("参数渲染失败：{e:#}")))?;
    run_sql_with_conn_until(d, &sql, cfg, deadline).await
}

/// SQL 里出现在引号外的 `:name`（含内置时间占位符）
fn scanned_params(sql: &str) -> Vec<String> {
    scan_params(sql)
}

async fn run_sql(
    st: &AppState,
    d: &ApiDef,
    sql: &str,
) -> ApiResult<(Vec<String>, Vec<Vec<String>>, bool)> {
    // admin 试跑 / `try_run` / `test_run` 与 `/open` 的缓存未命中路径：先解析只读连接并做
    // SHOW GRANTS 校验，再执行。`/open` 已通过 API Key 鉴权；只读保障仍是独立只读账号
    // + SHOW GRANTS（SEC-03 / DATA-02 边界）。解析、校验、执行共用同一个 deadline（P2-01）。
    let deadline = Deadline::after_secs(d.timeout_secs);
    let vc = verified_conn_for_until(st, d, Some(deadline)).await?;
    run_sql_with_conn_until(d, sql, &vc.conn.cfg, deadline).await
}

async fn run_sql_with_conn_until(
    d: &ApiDef,
    sql: &str,
    cfg: &ConnCfg,
    deadline: Deadline,
) -> ApiResult<(Vec<String>, Vec<Vec<String>>, bool)> {
    // `wrap_sql` 把 `LIMIT max_rows+1` 下推；连接 + 查询都受请求统一 deadline 约束，
    // 到点映射为 504、连接/查询错误映射为 500（P2-01）。超时后源端可能仍在执行。
    // P1-06：改为流式读取并在预算内转换，不再先 `query_once` 全量拉回内存再截断。
    let wrapped = wrap_sql(sql, d.max_rows);
    let fut = stream_query_bounded(cfg, &wrapped, d.max_rows as usize, result_limits());
    deadline.wait(fut, || query_timeout_error(d)).await?
}

// ============================ P1-06：结果集 / 响应 / 缓存硬上限 ============================

/// 响应信封（ok/api/at/cached/ms/rows/truncated/columns/cache 等字段）的预留字节。
const RESPONSE_ENVELOPE_BYTES: usize = 1024;

/// 单次查询结果的预算：列数、单字段字节数（按文本转换前的原始字节与转换后字节双重检查）、
/// 整个响应体的序列化字节数（含列名与 JSON 转义/行间逗号）。
#[derive(Debug, Clone, Copy)]
struct ResultLimits {
    max_columns: usize,
    max_field_bytes: usize,
    max_response_bytes: usize,
}

fn env_usize(name: &str, default: usize, min: usize, max: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .map(|v| v.clamp(min, max))
        .unwrap_or(default)
}

/// P1-06：先有硬预算，再谈缓存。默认：最多 256 列、单字段 1 MiB、单次响应 8 MiB。
/// 首次使用时读取环境变量并固定（可调小/调大，但始终有界）。
fn result_limits() -> ResultLimits {
    static LIMITS: OnceLock<ResultLimits> = OnceLock::new();
    *LIMITS.get_or_init(|| ResultLimits {
        max_columns: env_usize("DATA2X_DATAAPI_MAX_COLUMNS", 256, 1, 4096),
        max_field_bytes: env_usize(
            "DATA2X_DATAAPI_MAX_FIELD_BYTES",
            1024 * 1024,
            64,
            16 * 1024 * 1024,
        ),
        max_response_bytes: env_usize(
            "DATA2X_DATAAPI_MAX_RESPONSE_BYTES",
            8 * 1024 * 1024,
            1024,
            64 * 1024 * 1024,
        ),
    })
}

/// 字符串按 `serde_json` 输出后的字节数（含引号、转义、非 ASCII 的原始 UTF-8 字节）。
/// 用于**序列化前**精确累计响应预算，避免先构造出超大 JSON 才检查。
fn json_escaped_len(s: &str) -> usize {
    s.chars()
        .map(|c| match c {
            '"' | '\\' => 2,
            '\u{8}' | '\u{c}' | '\n' | '\r' | '\t' => 2,
            c if (c as u32) < 0x20 => 6,
            c => c.len_utf8(),
        })
        .sum()
}

fn columns_too_many(n: usize, max: usize) -> ApiError {
    ApiError::new(
        StatusCode::PAYLOAD_TOO_LARGE,
        format!("查询结果有 {n} 列，超过 Data API 列数上限 {max} 列，已拒绝"),
    )
}

fn field_too_large(row: usize, col: &str, len: usize, max: usize) -> ApiError {
    ApiError::new(
        StatusCode::PAYLOAD_TOO_LARGE,
        format!(
            "查询结果第 {row} 行第 `{col}` 列字段长度 {len} 字节，超过 Data API 单字段上限 {max} 字节，已拒绝"
        ),
    )
}

fn response_too_large(max: usize, at_least: usize) -> ApiError {
    ApiError::new(
        StatusCode::PAYLOAD_TOO_LARGE,
        format!(
            "查询结果超过 Data API 单次响应上限 {max} 字节（已累计至少 {at_least} 字节），已拒绝"
        ),
    )
}

/// 流式结果的累计预算。`accept_row` 只做「检查 + 转文本」，任何一条超限立即返回 413；
/// 调用方不会把超限的结果/大 LOB 留在内存里继续涨。
#[derive(Debug)]
struct ResultBudget {
    limits: ResultLimits,
    max_rows: usize,
    used: usize,
    rows: usize,
}

impl ResultBudget {
    fn new(limits: ResultLimits, max_rows: usize, columns: &[String]) -> ApiResult<Self> {
        if columns.len() > limits.max_columns {
            return Err(columns_too_many(columns.len(), limits.max_columns));
        }
        let cols_len = serde_json::to_string(columns)
            .map(|s| s.len())
            .unwrap_or(usize::MAX);
        let used = RESPONSE_ENVELOPE_BYTES
            .saturating_add(cols_len)
            .saturating_add(2); // 空 data 数组 "[]"
        if used > limits.max_response_bytes {
            return Err(response_too_large(limits.max_response_bytes, used));
        }
        Ok(Self {
            limits,
            max_rows,
            used,
            rows: 0,
        })
    }

    /// 接受一行。返回 `Ok(None)` 表示已到 `max_rows`（调用方据此置 truncated 并停止读取）；
    /// 返回 `Err(413)` 表示列数 / 单字段 / 总响应超预算。
    ///
    /// `n` 是这一行实际字段数；`get` 返回原始 `mysql_async::Value`。
    /// 注意：对 `max_rows + 1` 那行只判断「存在」不转换，避免用一行大 LOB 撑爆内存。
    fn accept_row<'a>(
        &mut self,
        cols: &[String],
        n: usize,
        get: impl Fn(usize) -> Option<&'a mysql_async::Value>,
    ) -> ApiResult<Option<Vec<String>>> {
        if self.rows >= self.max_rows {
            return Ok(None);
        }
        if n > self.limits.max_columns {
            return Err(columns_too_many(n, self.limits.max_columns));
        }
        let mut fields: Vec<String> = Vec::with_capacity(n);
        let mut row_used: usize = if self.rows == 0 { 2 } else { 3 }; // "[]" 或 ",[]"
        for i in 0..n {
            let raw = get(i);
            let col_name: &str = cols.get(i).map(String::as_str).unwrap_or("?");
            // 先看原始字节：BLOB 解码前就拦截，绝不把超大 LOB 先拷成 String 再判断。
            if let Some(mysql_async::Value::Bytes(b)) = raw {
                if b.len() > self.limits.max_field_bytes {
                    return Err(field_too_large(
                        self.rows + 1,
                        col_name,
                        b.len(),
                        self.limits.max_field_bytes,
                    ));
                }
            }
            let s = raw
                .map(crate::meta::mysql::value_to_string)
                .unwrap_or_default();
            // 再按转换后的文本检查一次（十六进制编码可能让字节数翻倍）。
            if s.len() > self.limits.max_field_bytes {
                return Err(field_too_large(
                    self.rows + 1,
                    col_name,
                    s.len(),
                    self.limits.max_field_bytes,
                ));
            }
            // 字段 JSON：引号 2 + 转义后内容；非首字段再加 1 个逗号。
            let add = json_escaped_len(&s)
                .saturating_add(2)
                .saturating_add(usize::from(i > 0));
            row_used = row_used.saturating_add(add);
            if self.used.saturating_add(row_used) > self.limits.max_response_bytes {
                return Err(response_too_large(
                    self.limits.max_response_bytes,
                    self.used.saturating_add(row_used),
                ));
            }
            fields.push(s);
        }
        self.used = self.used.saturating_add(row_used);
        self.rows += 1;
        Ok(Some(fields))
    }
}

/// P1-06 / P2-01：流式执行查询并在预算内读取。
///
/// - 不再 `query_once` 全量收集后再 `truncate`：逐行 `next()`，到 `max_rows` 即停；
/// - `max_rows+1` 行只用于判断 `truncated`，不转换字段（大 LOB 不会进内存）；
/// - 超列数 / 单字段 / 响应预算立即 413 并停止读取；
/// - deadline 由调用方包住整个 future（含建连、查询、读取、断开），到点 504 并 drop 连接。
async fn stream_query_bounded(
    cfg: &ConnCfg,
    sql: &str,
    max_rows: usize,
    limits: ResultLimits,
) -> ApiResult<(Vec<String>, Vec<Vec<String>>, bool)> {
    // 仅测试：记录本次实际使用的上游端口；命中注入模拟时直接返回（不连网络）。
    #[cfg(test)]
    {
        test_hooks::record_target(cfg.port);
        if let Some(mock) = test_hooks::query_for(cfg.port) {
            return match mock {
                test_hooks::MockQuery::Rows(cols, rows, truncated) => {
                    // 走与真实流式路径相同的 ResultBudget（列数 / 单字段 / 总响应 / max_rows），
                    // 否则预算逻辑在 HTTP 级测试里会被模拟结果绕过。
                    let mut budget = ResultBudget::new(limits, max_rows, &cols)?;
                    let mut out: Vec<Vec<String>> = Vec::new();
                    let mut capped = false;
                    for row in &rows {
                        let vals: Vec<mysql_async::Value> = row
                            .iter()
                            .map(|s| mysql_async::Value::Bytes(s.as_bytes().to_vec()))
                            .collect();
                        match budget.accept_row(&cols, vals.len(), |i| vals.get(i))? {
                            Some(f) => out.push(f),
                            None => {
                                capped = true;
                                break;
                            }
                        }
                    }
                    Ok((cols, out, truncated || capped))
                }
                test_hooks::MockQuery::Fail(e) => Err(ApiError::internal(format!("查询失败：{e}"))),
                test_hooks::MockQuery::Sleep(d) => {
                    tokio::time::sleep(d).await;
                    Ok((Vec::new(), Vec::new(), false))
                }
            };
        }
    }
    use mysql_async::prelude::*;
    let opts = crate::meta::mysql::opts(cfg)
        .map_err(|e| ApiError::internal(format!("查询失败：{e:#}")))?;
    let pool = mysql_async::Pool::new(opts);
    let mut conn = pool
        .get_conn()
        .await
        .map_err(|e| ApiError::internal(format!("查询失败：{e:#}")))?;
    let mut result = conn
        .query_iter(sql)
        .await
        .map_err(|e| ApiError::internal(format!("查询失败：{e:#}")))?;
    let cols: Vec<String> = result
        .columns()
        .map(|cs| cs.iter().map(|c| c.name_str().to_string()).collect())
        .unwrap_or_default();
    let mut budget = match ResultBudget::new(limits, max_rows, &cols) {
        Ok(b) => b,
        Err(e) => {
            drop(result);
            drop(conn);
            let _ = tokio::time::timeout(Duration::from_millis(300), pool.disconnect()).await;
            return Err(e);
        }
    };
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut truncated = false;
    let mut failure: Option<ApiError> = None;
    loop {
        match result.next().await {
            Err(e) => {
                failure = Some(ApiError::internal(format!("查询失败：{e:#}")));
                break;
            }
            Ok(None) => break,
            Ok(Some(row)) => {
                let n = row.len();
                match budget.accept_row(&cols, n, |i| row.as_ref(i)) {
                    Ok(Some(v)) => rows.push(v),
                    Ok(None) => {
                        truncated = true;
                        break;
                    }
                    Err(e) => {
                        failure = Some(e);
                        break;
                    }
                }
            }
        }
    }
    // 先释放结果与连接，再断开连接池（best-effort，最多等 300ms，不让收尾拖过请求）。
    drop(result);
    drop(conn);
    let _ = tokio::time::timeout(Duration::from_millis(300), pool.disconnect()).await;
    if let Some(e) = failure {
        return Err(e);
    }
    Ok((cols, rows, truncated))
}

/// 缓存：避免同一次查询被面板刷屏反复打 Doris。
/// 结果缓存：写入时刻 + 这条记录自己的 TTL（不能用全局常量，否则 cache_secs=30 也会被
/// 当成 1 小时，看板会看到过期数据）。
///
/// 2026-11-16 的坑：CACHE 原来声明在 `cache_get` 和 `cache_put` **各自函数体里**
/// （两个函数各有一个同名 static，是两块不同的内存），于是写进去的东西永远读不出来，
/// 接口每次都在源端重算。必须是模块级静态，且只有一个。
///
/// 2026-12-15 第三轮复审 P1：缓存 key 必须包含（见 `cache_key`）
/// 接口定义版本/SQL/参数 schema/行数超时、连接 id 与整行配置摘要、当前 SHOW GRANTS 摘要，
/// 以及**结构化**后的完整参数——绝不能再手工拼 `k=v;`（分隔符碰撞会跨请求串数据）。
///
/// 2026-12-16 P1-06：缓存现在有**硬上限**，不再是「超过 1000 才清一次过期」的无界 Map：
/// - `max_entries`（默认 512）与 `max_total_bytes`（默认 64 MiB）双上限，写入时对
///   **未过期**条目按 LRU（每个条目记录 `last_used` 逻辑时钟）淘汰，直到新条目放得下；
/// - `max_entry_bytes`（默认 4 MiB）：单条（key + 序列化 JSON）超过即不缓存，响应里
///   `cache` 明确为 `"skipped_too_large"`；
/// - 过期条目在 `get`/写入前清理，不计入淘汰统计；
/// - 统计 hits / misses / evictions / oversize_skips / expired / stores / entries / bytes，
///   通过 `GET /api/dataapis/calls` 响应的 `cache` 字段观测（不新增路由）。
const CACHE_MAX_ENTRIES_DEFAULT: usize = 512;
const CACHE_MAX_ENTRY_BYTES_DEFAULT: usize = 4 * 1024 * 1024;
const CACHE_MAX_TOTAL_BYTES_DEFAULT: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CachePolicy {
    max_entries: usize,
    max_total_bytes: usize,
    max_entry_bytes: usize,
}

fn cache_policy() -> CachePolicy {
    static POLICY: OnceLock<CachePolicy> = OnceLock::new();
    *POLICY.get_or_init(|| {
        let max_entries = env_usize(
            "DATA2X_DATAAPI_CACHE_MAX_ENTRIES",
            CACHE_MAX_ENTRIES_DEFAULT,
            1,
            100_000,
        );
        let max_entry_bytes = env_usize(
            "DATA2X_DATAAPI_CACHE_MAX_ENTRY_BYTES",
            CACHE_MAX_ENTRY_BYTES_DEFAULT,
            256,
            64 * 1024 * 1024,
        );
        let max_total_bytes = env_usize(
            "DATA2X_DATAAPI_CACHE_MAX_TOTAL_BYTES",
            CACHE_MAX_TOTAL_BYTES_DEFAULT,
            256,
            1024 * 1024 * 1024,
        )
        .max(max_entry_bytes);
        CachePolicy {
            max_entries,
            max_total_bytes,
            max_entry_bytes,
        }
    })
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct CacheCounters {
    hits: u64,
    misses: u64,
    evictions: u64,
    oversize_skips: u64,
    expired: u64,
    stores: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CachePut {
    Stored,
    SkippedOversize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CacheDecision {
    Disabled,
    Store,
    SkippedOversize,
}

/// 在没有真正占用缓存内存前判断：TTL<=0 不缓存；单条（key + 序列化 JSON）超过
/// `max_entry_bytes` 或 `max_total_bytes` 直接跳过。调用方据此在响应里写 `cache` 状态。
fn cache_decision(
    cache_secs: i64,
    key_len: usize,
    serialized_len: usize,
    policy: CachePolicy,
) -> CacheDecision {
    if cache_secs <= 0 {
        return CacheDecision::Disabled;
    }
    let bytes = key_len.saturating_add(serialized_len);
    if policy.max_entries == 0 || bytes > policy.max_entry_bytes || bytes > policy.max_total_bytes {
        CacheDecision::SkippedOversize
    } else {
        CacheDecision::Store
    }
}

#[derive(Debug)]
struct CacheEntry {
    at: Instant,
    ttl: Duration,
    value: Value,
    bytes: usize,
    last_used: u64,
}

struct ResultCache {
    policy: CachePolicy,
    entries: HashMap<String, CacheEntry>,
    total_bytes: usize,
    tick: u64,
    counters: CacheCounters,
}

impl ResultCache {
    fn new(policy: CachePolicy) -> Self {
        Self {
            policy,
            entries: HashMap::new(),
            total_bytes: 0,
            tick: 0,
            counters: CacheCounters::default(),
        }
    }

    /// 精确计算一个 JSON 值序列化后的字节数（只计数不分配）。
    fn serialized_len(v: &Value) -> usize {
        struct Count(usize);
        impl std::io::Write for Count {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0 = self.0.saturating_add(buf.len());
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut c = Count(0);
        match serde_json::to_writer(&mut c, v) {
            Ok(()) => c.0,
            Err(_) => usize::MAX,
        }
    }

    fn get(&mut self, k: &str) -> Option<Value> {
        self.tick = self.tick.wrapping_add(1);
        let tick = self.tick;
        let Some(e) = self.entries.get_mut(k) else {
            self.counters.misses += 1;
            return None;
        };
        if e.at.elapsed() < e.ttl {
            e.last_used = tick;
            let v = e.value.clone();
            self.counters.hits += 1;
            Some(v)
        } else {
            if let Some(old) = self.entries.remove(k) {
                self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
            }
            self.counters.expired += 1;
            self.counters.misses += 1;
            None
        }
    }

    fn purge_expired(&mut self) {
        let mut freed = 0usize;
        let mut removed = 0u64;
        self.entries.retain(|_, e| {
            if e.at.elapsed() < e.ttl {
                true
            } else {
                freed = freed.saturating_add(e.bytes);
                removed += 1;
                false
            }
        });
        if removed > 0 {
            self.total_bytes = self.total_bytes.saturating_sub(freed);
            self.counters.expired += removed;
        }
    }

    fn put(
        &mut self,
        k: String,
        ttl: Duration,
        v: Value,
        known_serialized_bytes: Option<usize>,
    ) -> CachePut {
        let serialized = known_serialized_bytes.unwrap_or_else(|| Self::serialized_len(&v));
        let bytes = serialized.saturating_add(k.len());
        let entry_limit = self.policy.max_entry_bytes.min(self.policy.max_total_bytes);
        if self.policy.max_entries == 0 || bytes > entry_limit {
            self.counters.oversize_skips += 1;
            return CachePut::SkippedOversize;
        }
        self.tick = self.tick.wrapping_add(1);
        let tick = self.tick;
        // 同 key 覆盖：先扣掉旧条目占用的字节。
        if let Some(old) = self.entries.remove(&k) {
            self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
        }
        // 先清理过期条目（过期不是「淘汰未过期条目」，单独计 expired）。
        self.purge_expired();
        // 超限时按 LRU 淘汰最久未使用的**未过期**条目，直到 entries / bytes 都放得下。
        while self.entries.len() >= self.policy.max_entries
            || self.total_bytes.saturating_add(bytes) > self.policy.max_total_bytes
        {
            let Some(victim) = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(old) = self.entries.remove(&victim) {
                self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
                self.counters.evictions += 1;
            }
        }
        if self.total_bytes.saturating_add(bytes) > self.policy.max_total_bytes {
            // 理论上不会走到（上面已清空）；保守兜底，仍不超上限。
            self.counters.oversize_skips += 1;
            return CachePut::SkippedOversize;
        }
        self.entries.insert(
            k,
            CacheEntry {
                at: Instant::now(),
                ttl,
                value: v,
                bytes,
                last_used: tick,
            },
        );
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.counters.stores += 1;
        CachePut::Stored
    }

    fn stats(&self) -> Value {
        json!({
            "entries": self.entries.len(),
            "bytes": self.total_bytes,
            "max_entries": self.policy.max_entries,
            "max_total_bytes": self.policy.max_total_bytes,
            "max_entry_bytes": self.policy.max_entry_bytes,
            "hits": self.counters.hits,
            "misses": self.counters.misses,
            "evictions": self.counters.evictions,
            "oversize_skips": self.counters.oversize_skips,
            "expired": self.counters.expired,
            "stores": self.counters.stores,
        })
    }
}

fn cache() -> &'static Mutex<ResultCache> {
    static CACHE: OnceLock<Mutex<ResultCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(ResultCache::new(cache_policy())))
}

fn cache_get(k: &str) -> Option<Value> {
    cache().lock().unwrap_or_else(|e| e.into_inner()).get(k)
}

fn cache_insert(k: String, ttl: Duration, v: Value, known_bytes: Option<usize>) -> CachePut {
    cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .put(k, ttl, v, known_bytes)
}

#[allow(dead_code)] // 测试与少量内部调用用的便捷写入；真实路径用 cache_insert 以报告 CachePut。
fn cache_put(k: String, ttl: Duration, v: Value) {
    let _ = cache_insert(k, ttl, v, None);
}

/// 缓存观测：`GET /api/dataapis/calls` 的 `cache` 字段（管理面、Admin only）。
fn cache_stats() -> Value {
    cache().lock().unwrap_or_else(|e| e.into_inner()).stats()
}

/// Data API 缓存身份（v2，SHA-256 十六进制）：
/// - 接口：id、updated_at、SQL、参数 schema、method、max_rows、timeout_secs；
/// - 连接：接口配置的 conn_id、实际解析出的连接 id、整行 conn 配置摘要（含只读开关/凭据密文）；
/// - 权限：当前只读账号 SHOW GRANTS 行的摘要（外部 GRANT/REVOKE 会换 key）；
/// - 参数：`BTreeMap<String, Vec<String>>` 经 serde_json 结构化序列化，键顺序稳定，
///   任意字符（= ; , 引号、换行、Unicode）都不会造成两组不同参数同 key。
fn cache_key(
    d: &ApiDef,
    p: &Params,
    conn_id: i64,
    conn_fingerprint: &str,
    grants_fingerprint: &str,
) -> String {
    let ordered: BTreeMap<&str, &Vec<String>> = p.iter().map(|(k, v)| (k.as_str(), v)).collect();
    let identity = json!({
        "v": 2,
        "api_id": d.id,
        "api_name": d.name,
        "api_updated_at": d.updated_at,
        "sql": d.sql,
        "params_schema": d.params,
        "method": d.method,
        "max_rows": d.max_rows,
        "timeout_secs": d.timeout_secs,
        "cache_secs": d.cache_secs,
        "conn_id": d.conn_id,
        "resolved_conn_id": conn_id,
        "conn_fingerprint": conn_fingerprint,
        "grants_fingerprint": grants_fingerprint,
        "params": ordered,
    });
    let canonical = serde_json::to_string(&identity).unwrap_or_default();
    format!("v2:{}", sha_hex(&canonical))
}

async fn call(
    State(st): State<AppState>,
    Path(name): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
    ci: Option<Extension<ConnectInfo<SocketAddr>>>,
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
    invoke(st, name, "GET", given, headers, ci).await
}

/// POST 版本：参数只从 JSON body 取（body 为空就按无参处理）。
async fn call_post(
    State(st): State<AppState>,
    Path(name): Path<String>,
    headers: HeaderMap,
    ci: Option<Extension<ConnectInfo<SocketAddr>>>,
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
    invoke(st, name, "POST", given, headers, ci).await
}

#[allow(clippy::too_many_lines)]
/// P2-02：对外统一拒绝口径。
/// 接口不存在 / 已停用 / 当前 API Key 没有这个接口的权限，对外一律 403 + 同一句话；
/// 具体原因只写内部审计（api_call.error）与日志，不返回定义、SQL、schema、method、enabled。
const OPEN_DENIED_MESSAGE: &str = "接口不存在或无权访问";

/// 与旧 `auth` 的接口范围判断一致：`apis` 为空 = 全部接口；否则逗号分隔精确匹配接口名。
/// 注意 `*` 在 `/open/{name}` 不是通配符（高权限 scope 只供管理面/MCP 使用）。
fn scope_allows(apis: &str, name: &str) -> bool {
    let apis = apis.trim();
    apis.is_empty() || apis.split(',').map(str::trim).any(|s| s == name)
}

#[allow(clippy::too_many_lines)]
async fn invoke(
    st: AppState,
    name: String,
    verb: &str,
    given: HashMap<String, Value>,
    headers: HeaderMap,
    ci: Option<Extension<ConnectInfo<SocketAddr>>>,
) -> ApiResult<Json<Value>> {
    let t0 = Instant::now();
    // Audit IP must follow the same trust boundary as login: only honour
    // forwarded headers when the TCP peer is in DATA2X_TRUSTED_PROXIES.
    let peer = ci.map(|Extension(ConnectInfo(addr))| addr.ip());
    let ip = crate::state::resolve_client_ip(peer, &headers);

    // P2-02：**先校验 API Key 本身**（存在 / 未停用 / 未过期 / 限流配额），
    // 再做任何接口定义解析或 method / enabled 判断。未认证请求拿不到任何接口信息，
    // 也不能用 404/405/「接口已停用」的差异枚举接口名或方法。
    // 密钥校验失败只写日志不落 api_call：匿名随机路径不能借失败的 key 校验刷审计表。
    let ctx = match verify_key(&st, &headers).await {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!(
                api = %name,
                status = e.status.as_u16(),
                reason = %e.message,
                ip = %ip,
                "Data API 密钥校验失败"
            );
            return Err(e);
        }
    };
    let caller = Caller {
        id: ctx.id,
        name: ctx.name,
    };
    let denied = || ApiError::new(StatusCode::FORBIDDEN, OPEN_DENIED_MESSAGE);

    // 1) 先看 Key 的 scope；无权限时连定义都不读，对外与「不存在」完全一致。
    if !scope_allows(&ctx.apis, &name) {
        let e = denied();
        audit(
            &st,
            Hit {
                api: &name,
                key: &caller.name,
                ip: &ip,
            },
            403,
            t0,
            0,
            Some(&format!("[scope] 这把密钥没有 {name} 的权限")),
        )
        .await;
        return Err(e);
    }

    // 2) 再取定义；不存在对外同样是统一 403（旧版 404 可被用来枚举接口名）。
    let d = match load_by_name(&st, &name).await {
        Ok(d) => d,
        Err(e) if e.status == StatusCode::NOT_FOUND => {
            let e2 = denied();
            audit(
                &st,
                Hit {
                    api: &name,
                    key: &caller.name,
                    ip: &ip,
                },
                403,
                t0,
                0,
                Some(&format!("[not_found] {name} 不存在（{}）", e.message)),
            )
            .await;
            return Err(e2);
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
                Some(&format!("[load_failed] {}", e.message)),
            )
            .await;
            return Err(e);
        }
    };

    // 3) 停用接口：对外仍是统一 403；且必须在 method 检查之前，不能再用 405 暴露方法。
    if !d.enabled {
        let e = denied();
        audit(
            &st,
            Hit {
                api: &name,
                key: &caller.name,
                ip: &ip,
            },
            403,
            t0,
            0,
            Some("[disabled] 接口已停用"),
        )
        .await;
        return Err(e);
    }

    // 方法对不上就直说，别让人对着 400「缺少参数」猜半天（仅已认证且有 scope 的调用方可见）
    if d.method.eq_ignore_ascii_case("POST") && verb == "GET" {
        let e = ApiError::new(
            StatusCode::METHOD_NOT_ALLOWED,
            format!("接口 {} 只接受 POST（参数放 JSON body）", d.name),
        );
        audit(
            &st,
            Hit {
                api: &name,
                key: &caller.name,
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
                key: &caller.name,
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

    // P2-01：一次请求一个 deadline。连接解析（含默认选择）、SHOW GRANTS、用户 SQL 共用它；
    // 任一阶段超时都是 504，失败 fail-closed，绝不回退旧缓存。
    let deadline = Deadline::after_secs(d.timeout_secs);
    // 第三轮复审 P1：缓存命中前也必须重新解析只读连接并核对 SHOW GRANTS。
    // 关闭 data_readonly、清空/轮换只读凭据、DB 权限变化或源库不可达时，绝不返回旧缓存；
    // 这里的失败审计口径与 run_api 失败一致。
    let vc = match verified_conn_for_until(&st, &d, Some(deadline)).await {
        Ok(v) => v,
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
            return Err(e);
        }
    };

    // 仅测试：在「连接已验证」之后、真正用快照执行 SQL 之前触发，用来模拟
    // 「验证通过后管理员又改了连接配置」，断言本次请求仍用已验证的那份快照。
    #[cfg(test)]
    test_hooks::run_after_verify().await;

    // 缓存身份 = 接口定义 + 连接配置摘要 + SHOW GRANTS 摘要 + 结构化完整参数。
    let ck = cache_key(
        &d,
        &p,
        vc.conn.id,
        &vc.conn.fingerprint,
        &vc.grants_fingerprint,
    );
    if d.cache_secs > 0 {
        if let Some(mut v) = cache_get(&ck) {
            // 命中缓存时这个请求本身只花了几毫秒，把 ms 改成「本次请求耗时」，
            // 原来的计算耗时挪到 compute_ms —— 否则调用方看到的 ms 是上一次的 13 秒
            if let Some(o) = v.as_object_mut() {
                let compute = o.get("ms").cloned().unwrap_or(json!(0));
                o.insert("cached".into(), json!(true));
                o.insert("compute_ms".into(), compute);
                o.insert("ms".into(), json!(t0.elapsed().as_millis() as i64));
                o.insert("cache".into(), json!("hit"));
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

    match run_api_with_conn_until(&d, &p, &vc.conn.cfg, deadline).await {
        Ok((cols, rows, truncated)) => {
            let limits = result_limits();
            let policy = cache_policy();
            // `cache` 状态对外可见，便于调用方/看板区分：未启用、已缓存、因超单条上限未缓存。
            let initial_cache = if d.cache_secs > 0 {
                "stored"
            } else {
                "disabled"
            };
            let mut body = json!({
                "ok": true,
                "api": d.name,
                "at": now_iso(),
                "cached": false,
                "cache": initial_cache,
                "ms": t0.elapsed().as_millis() as i64,
                "rows": rows.len(),
                "truncated": truncated,
                "columns": cols,
                "data": rows,
            });
            // P1-06：序列化后再做一次硬校验（流式预算已按同样的转义口径估算，这里是最终闸门）。
            let mut serialized = serde_json::to_vec(&body)
                .map_err(|e| ApiError::internal(format!("响应序列化失败：{e}")))?;
            if serialized.len() > limits.max_response_bytes {
                return Err(response_too_large(
                    limits.max_response_bytes,
                    serialized.len(),
                ));
            }
            if d.cache_secs > 0 {
                let ttl = Duration::from_secs(d.cache_secs as u64);
                match cache_decision(d.cache_secs, ck.len(), serialized.len(), policy) {
                    CacheDecision::Store => {
                        match cache_insert(ck.clone(), ttl, body.clone(), Some(serialized.len())) {
                            CachePut::Stored => {}
                            CachePut::SkippedOversize => {
                                // 理论上 decision=Store 不会走到；保守处理成明确状态。
                                body["cache"] = json!("skipped_too_large");
                                serialized = serde_json::to_vec(&body).map_err(|e| {
                                    ApiError::internal(format!("响应序列化失败：{e}"))
                                })?;
                                if serialized.len() > limits.max_response_bytes {
                                    return Err(response_too_large(
                                        limits.max_response_bytes,
                                        serialized.len(),
                                    ));
                                }
                            }
                        }
                    }
                    CacheDecision::SkippedOversize => {
                        // 单条（key + 序列化响应）超过 max_entry_bytes / max_total_bytes：
                        // 不缓存，但照常返回本次结果，并明确标 `cache: "skipped_too_large"`。
                        // put 对同尺寸条目只计 oversize_skips、不会分配或存储。
                        let _ = cache_insert(ck.clone(), ttl, Value::Null, Some(serialized.len()));
                        body["cache"] = json!("skipped_too_large");
                        serialized = serde_json::to_vec(&body)
                            .map_err(|e| ApiError::internal(format!("响应序列化失败：{e}")))?;
                        if serialized.len() > limits.max_response_bytes {
                            return Err(response_too_large(
                                limits.max_response_bytes,
                                serialized.len(),
                            ));
                        }
                    }
                    CacheDecision::Disabled => {}
                }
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

async fn openapi(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    // SEC-05：/open/openapi.json 与 /open catalog 使用同一把 API Key、同一个 `_catalog`
    // scope。先鉴权再查库：匿名 / 无 _catalog 的请求拿不到任何启用接口的路径与参数。
    auth(&st, &headers, "_catalog").await?;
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

/// 仅测试编译的钩子（生产构建不存在）：让 P1-05 的「请求内连接快照」与 P2-01 的「统一 deadline」
/// 能在没有真实 Doris/MySQL 的测试环境里做端到端验证。
///
/// - `set_grants(port, ..)`：`SHOW GRANTS` 不再连库，返回模拟结果 / 模拟失败 / 模拟慢查询；
/// - `set_query(port, ..)`：用户 SQL 按「快照里的端口」返回模拟结果 / 失败 / 慢查询；
/// - `record_target`：记录 `stream_query_bounded` 实际要连的上游端口，用来断言用的是哪份快照；
/// - `set_after_verify(..)`：`invoke` 在 `verified_conn_for_until` 成功后、执行 SQL 前触发一次，
///   测试用它模拟「验证通过后管理员改了连接配置」。
#[cfg(test)]
mod test_hooks {
    use super::*;
    use std::collections::HashMap;
    use std::pin::Pin;

    pub(super) type HookFut = Pin<Box<dyn std::future::Future<Output = ()> + Send>>;
    type Hook = Box<dyn FnOnce() -> HookFut + Send>;

    #[derive(Clone)]
    pub(super) enum MockGrants {
        Rows(Vec<Vec<String>>),
        Fail(String),
        Sleep(Duration),
    }

    #[derive(Clone)]
    pub(super) enum MockQuery {
        Rows(Vec<String>, Vec<Vec<String>>, bool),
        Fail(String),
        Sleep(Duration),
    }

    static GRANTS: OnceLock<Mutex<HashMap<u16, MockGrants>>> = OnceLock::new();
    static QUERIES: OnceLock<Mutex<HashMap<u16, MockQuery>>> = OnceLock::new();
    static TARGETS: OnceLock<Mutex<Vec<u16>>> = OnceLock::new();
    static AFTER_VERIFY: OnceLock<Mutex<Option<Hook>>> = OnceLock::new();

    fn grants_map() -> &'static Mutex<HashMap<u16, MockGrants>> {
        GRANTS.get_or_init(|| Mutex::new(HashMap::new()))
    }
    fn queries_map() -> &'static Mutex<HashMap<u16, MockQuery>> {
        QUERIES.get_or_init(|| Mutex::new(HashMap::new()))
    }
    fn targets_list() -> &'static Mutex<Vec<u16>> {
        TARGETS.get_or_init(|| Mutex::new(Vec::new()))
    }
    fn after_verify_slot() -> &'static Mutex<Option<Hook>> {
        AFTER_VERIFY.get_or_init(|| Mutex::new(None))
    }

    pub(super) fn reset() {
        grants_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        queries_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        targets_list()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        *after_verify_slot()
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }

    pub(super) fn set_grants(port: u16, m: MockGrants) {
        grants_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(port, m);
    }

    pub(super) fn set_query(port: u16, m: MockQuery) {
        queries_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(port, m);
    }

    pub(super) fn grants_for(port: u16) -> Option<MockGrants> {
        grants_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&port)
            .cloned()
    }

    pub(super) fn query_for(port: u16) -> Option<MockQuery> {
        queries_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&port)
            .cloned()
    }

    pub(super) fn record_target(port: u16) {
        targets_list()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(port);
    }

    pub(super) fn targets() -> Vec<u16> {
        targets_list()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub(super) fn set_after_verify<F, Fut>(f: F)
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        *after_verify_slot()
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(Box::new(move || Box::pin(f())));
    }

    pub(super) async fn run_after_verify() {
        let hook = after_verify_slot()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(h) = hook {
            h().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// P1-06/P2-01 的缓存统计与模拟 MySQL hook 是进程级全局状态，并行用例会互相 reset/串缓存；
    /// 本模块所有测试用同一把异步锁串行执行。生产代码不使用这把锁。
    static TEST_SERIAL: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    fn serial() -> &'static tokio::sync::Mutex<()> {
        TEST_SERIAL.get_or_init(|| tokio::sync::Mutex::new(()))
    }

    #[tokio::test]
    async fn bind_params_quotes_and_escapes() {
        let _serial = serial().lock().await;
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

    #[tokio::test]
    async fn filter_wrap_escapes_ident_and_value() {
        let _serial = serial().lock().await;
        let got = filter_wrap("select * from t", "AREA", "O'Reilly");
        assert!(got.contains("`AREA` = 'O''Reilly'"), "{got}");
        assert!(got.starts_with("select * from (\nselect * from t\n) _d2x_filter"));
    }

    #[tokio::test]
    async fn bind_params_and_filter_wrap_escape_backslash_before_quote() {
        let _serial = serial().lock().await;
        let mut m = HashMap::new();
        m.insert("who".to_string(), r"x\' OR 1=1 -- ".to_string());
        let got = bind_params("select * from t where n = :who", &m).unwrap();
        assert!(got.contains(r"n = 'x\\'' OR 1=1 -- '"), "{got}");
        assert!(!got.contains(r"n = 'x\''"), "{got}");

        let got = filter_wrap("select * from t", "who", r"x\' OR 1=1 -- ");
        assert!(got.contains(r"`who` = 'x\\'' OR 1=1 -- '"), "{got}");
    }

    #[tokio::test]
    async fn method_is_get_or_post_only() {
        let _serial = serial().lock().await;
        assert_eq!(method_of(&None), "GET");
        assert_eq!(method_of(&Some("post".into())), "POST");
        assert_eq!(method_of(&Some(" DELETE ".into())), "GET");
    }

    #[tokio::test]
    async fn readonly_guard_rejects_writes() {
        let _serial = serial().lock().await;
        assert!(sql_readonly("select 1").is_ok());
        assert!(sql_readonly("  WITH t AS (select 1) select * from t").is_ok());
        assert!(sql_readonly("delete from x").is_err());
        assert!(sql_readonly("select 1; drop table x").is_err());
        assert!(sql_readonly("").is_err());
    }

    #[tokio::test]
    async fn limit_is_pushed_down() {
        let _serial = serial().lock().await;
        let s = wrap_sql("select * from t;", 100);
        assert!(s.contains("LIMIT 101"), "{s}");
        assert!(!s.contains(';'), "{s}");
        assert!(s.starts_with("SELECT * FROM ("), "{s}");
    }

    #[tokio::test]
    async fn placeholders_must_be_declared_or_builtin() {
        let _serial = serial().lock().await;
        let declared = vec!["docs".to_string()];
        assert!(check_placeholders("where a=:docs and b=':yesterday'", &declared).is_ok());
        assert!(check_placeholders("where d >= :yesterday", &declared).is_ok());
        // 时间占位符写在引号里 = 不会被替换，必须报错
        assert!(check_placeholders("where d >= ':yesterday'", &declared).is_ok());
        assert!(check_placeholders("where a=:docz", &declared).is_err());
    }

    #[test]
    fn execution_placeholder_scan_returns_declared_and_builtin_names() {
        assert_eq!(
            scanned_params(
                "SELECT * FROM t WHERE region=:region AND d>=:yesterday AND note=':ignored'"
            ),
            vec!["region", "yesterday"]
        );
    }

    #[tokio::test]
    async fn names_are_path_safe() {
        let _serial = serial().lock().await;
        assert!(name_ok("sales_by_dept"));
        assert!(name_ok("bill-2026"));
        assert!(!name_ok("a b"));
        assert!(!name_ok("../etc"));
        assert!(!name_ok(""));
    }

    #[tokio::test]
    async fn hash_is_stable() {
        let _serial = serial().lock().await;
        assert_eq!(sha_hex("abc").len(), 64);
        assert_eq!(sha_hex("abc"), sha_hex("abc"));
        assert!(!ct_eq(&sha_hex("abc"), &sha_hex("abd")));
    }
    #[tokio::test]
    async fn cache_respects_its_own_ttl() {
        let _serial = serial().lock().await;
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

    /// 构造缓存身份单测用的接口定义（不落库，也不连源库）。
    fn cache_test_api() -> ApiDef {
        ApiDef {
            id: 7001,
            name: "cache_probe".into(),
            title: "缓存探针".into(),
            sql: "select 1 as x".into(),
            params: json!([]),
            method: "GET".into(),
            columns: json!([]),
            conn_id: 0,
            max_rows: 100,
            timeout_secs: 20,
            cache_secs: 3600,
            enabled: true,
            created_at: "2026-12-15T00:00:00.000+08:00".into(),
            updated_at: "2026-12-15T00:00:00.000+08:00".into(),
        }
    }

    /// 第三轮复审 P1：缓存 key 必须是结构化身份，不能因 `= ; ,` 等分隔符造成参数碰撞。
    #[tokio::test]
    async fn cache_key_is_structured_and_delimiters_cannot_collide() {
        let _serial = serial().lock().await;
        let d = cache_test_api();
        let mut a: Params = Params::new();
        a.insert("a".into(), vec!["1;b=2".into()]);
        a.insert("b".into(), vec!["3".into()]);
        let mut b: Params = Params::new();
        b.insert("a".into(), vec!["1".into()]);
        b.insert("b".into(), vec!["2;b=3".into()]);
        let ka = cache_key(&d, &a, 1, "unit-conn", "unit-grants");
        let kb = cache_key(&d, &b, 1, "unit-conn", "unit-grants");
        assert!(ka.starts_with("v2:") && ka.len() == 67, "{ka}");
        assert_ne!(
            ka, kb,
            "复审示例 {{a:\"1;b=2\", b:\"3\"}} 与 {{a:\"1\", b:\"2;b=3\"}} 不得同 key"
        );
        // 多值边界：`x,y` 作为一个值，与两个值 `x` / `y` 不是同一组参数。
        let mut one_value: Params = Params::new();
        one_value.insert("a".into(), vec!["x,y".into()]);
        let mut two_values: Params = Params::new();
        two_values.insert("a".into(), vec!["x".into(), "y".into()]);
        assert_ne!(
            cache_key(&d, &one_value, 1, "unit-conn", "unit-grants"),
            cache_key(&d, &two_values, 1, "unit-conn", "unit-grants")
        );
        // 空字符串参数也参与身份，不能与「没传该参数」混为一谈。
        let mut empty_value: Params = Params::new();
        empty_value.insert("a".into(), vec![String::new()]);
        assert_ne!(
            cache_key(&d, &empty_value, 1, "unit-conn", "unit-grants"),
            cache_key(&d, &Params::new(), 1, "unit-conn", "unit-grants")
        );
        // 内容相同、插入顺序不同的参数表必须得到相同 key（BTreeMap 规范序）。
        let mut reordered: Params = Params::new();
        reordered.insert("b".into(), vec!["3".into()]);
        reordered.insert("a".into(), vec!["1;b=2".into()]);
        assert_eq!(ka, cache_key(&d, &reordered, 1, "unit-conn", "unit-grants"));
    }

    /// 第三轮复审 P1：SQL / updated_at / 参数 schema / max_rows 或 SHOW GRANTS 变化后，
    /// 旧缓存 key 不再命中（旧条目仍在内存，但不会被读出来）。
    #[tokio::test]
    async fn cache_identity_changes_when_api_definition_or_grants_change() {
        let _serial = serial().lock().await;
        let d = cache_test_api();
        let p: Params = Params::new();
        let base = cache_key(&d, &p, 1, "unit-conn", "unit-grants-a");
        cache_put(
            base.clone(),
            Duration::from_secs(60),
            json!({"sentinel": "old-api-def"}),
        );
        assert!(cache_get(&base).is_some());

        // 只改 SQL（即使 updated_at 没变，例如手工改库）也必须换 key。
        let mut sql_changed = d.clone();
        sql_changed.sql = "select 2 as x, 'secret' as s".into();
        let k_sql = cache_key(&sql_changed, &p, 1, "unit-conn", "unit-grants-a");
        assert_ne!(base, k_sql);
        assert!(cache_get(&k_sql).is_none(), "改 SQL 后不得命中旧缓存");

        // 定义更新（updated_at 变化）换 key。
        let mut touched = d.clone();
        touched.updated_at = "2026-12-15T00:00:01.000+08:00".into();
        let k_updated = cache_key(&touched, &p, 1, "unit-conn", "unit-grants-a");
        assert_ne!(base, k_updated);
        assert!(cache_get(&k_updated).is_none());

        // 参数 schema 与行数上限变化也换 key。
        let mut schema_changed = d.clone();
        schema_changed.params = json!([{"name": "a", "required": true}]);
        assert_ne!(
            base,
            cache_key(&schema_changed, &p, 1, "unit-conn", "unit-grants-a")
        );
        let mut rows_changed = d.clone();
        rows_changed.max_rows = 101;
        assert_ne!(
            base,
            cache_key(&rows_changed, &p, 1, "unit-conn", "unit-grants-a")
        );

        // 外部 GRANT / REVOKE 改变 SHOW GRANTS 摘要 → 旧缓存不得命中。
        let k_grants = cache_key(&d, &p, 1, "unit-conn", "unit-grants-b");
        assert_ne!(base, k_grants);
        assert!(cache_get(&k_grants).is_none(), "权限变化后不得返回旧缓存");
        assert!(cache_get(&base).is_some(), "只是换 key，旧条目本身未被读取");
    }

    /// 第三轮复审 P1：连接 id / 连接配置摘要变化后旧缓存不得命中；
    /// 显式 conn_id 与默认解析出的连接 id 都参与身份。
    #[tokio::test]
    async fn cache_identity_changes_when_connection_changes() {
        let _serial = serial().lock().await;
        let d = cache_test_api();
        let p: Params = Params::new();
        let base = cache_key(&d, &p, 1, "unit-conn-a", "unit-grants");
        cache_put(
            base.clone(),
            Duration::from_secs(60),
            json!({"sentinel": "old-conn"}),
        );
        // 解析出的连接 id 变了（例如默认只读连接从 #1 换成 #2）。
        let other_conn_id = cache_key(&d, &p, 2, "unit-conn-a", "unit-grants");
        assert_ne!(base, other_conn_id);
        assert!(cache_get(&other_conn_id).is_none());
        // 同一 id 但连接整行配置变了（host / 只读账号 / 凭据 / 只读开关 / 证书等）。
        let changed_cfg = cache_key(&d, &p, 1, "unit-conn-b", "unit-grants");
        assert_ne!(base, changed_cfg);
        assert!(cache_get(&changed_cfg).is_none());
        // 接口显式指向的连接 id 改变（即使实际解析到的仍是同一个连接）。
        let mut explicit = d.clone();
        explicit.conn_id = 42;
        assert_ne!(
            base,
            cache_key(&explicit, &p, 1, "unit-conn-a", "unit-grants")
        );
        assert!(cache_get(&base).is_some());
    }

    /// 第三轮复审 P1 的 HTTP 级回归：旧缓存条目存在时关闭 `data_readonly`，
    /// `/open/{name}` 必须在读缓存之前就拒绝（400），响应里不能出现旧结果哨兵。
    #[tokio::test]
    async fn disabling_readonly_rejects_even_when_cached_entry_exists() {
        let _serial = serial().lock().await;
        let env = TestEnv::new(true).await;
        let _ = crate::crypto::init(env.db_path.to_str().unwrap());
        let st = &env.st;
        let ts = now_iso();
        let ro_enc = crate::crypto::encrypt("ro-secret").unwrap();
        let conn_id = sqlx::query(
            "INSERT INTO conn (name, kind, host, port, username, password, created_at, updated_at, \
             data_readonly, data_ro_username, data_ro_password) \
             VALUES ('ro-cache-doris','doris','127.0.0.1',9030,'u','p',?,?,1,'ro_reader',?)",
        )
        .bind(&ts)
        .bind(&ts)
        .bind(&ro_enc)
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid();
        let api_id = sqlx::query(
            "INSERT INTO data_api (name, title, sql, params, method, columns, conn_id, max_rows, \
             timeout_secs, cache_secs, enabled, created_at, updated_at) \
             VALUES ('cache_probe','缓存探针','select 1 as x','[]','GET','[]',?,100,20,3600,1,?,?)",
        )
        .bind(conn_id)
        .bind(&ts)
        .bind(&ts)
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid();
        let d = load_api(st, api_id).await.unwrap();
        let p: Params = Params::new();
        // 先解析（不连源库），按当前真实连接指纹构造旧缓存 key 并写入哨兵结果。
        let before = resolve_conn_for(st, &d).await.unwrap();
        let old_key = cache_key(&d, &p, before.id, &before.fingerprint, "unit-grants");
        cache_put(
            old_key.clone(),
            Duration::from_secs(3600),
            json!({"ok": true, "cached": false, "rows": 1, "data": [["CACHED-LEAK"]]}),
        );
        assert!(cache_get(&old_key).is_some(), "旧缓存哨兵应已写入");

        // 管理员关闭只读开关；旧条目仍在内存且未过期。
        sqlx::query("UPDATE conn SET data_readonly = 0 WHERE id = ?")
            .bind(conn_id)
            .execute(&st.db)
            .await
            .unwrap();
        let (_kid, key) = insert_api_key(st, "cache-key", "cache_probe").await;
        let auth_header = format!("Bearer {key}");
        let (status, resp) = http(
            st,
            "GET",
            "/open/cache_probe",
            &[("authorization", auth_header.as_str())],
            None,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "关闭只读后必须拒绝，实际 {status} body={resp}"
        );
        assert!(
            !resp.contains("CACHED-LEAK"),
            "关闭只读后绝不能返回旧缓存：{resp}"
        );
        assert!(
            resp.contains("未标记为「Data API 只读连接」"),
            "应给出可诊断的只读拒绝原因：{resp}"
        );
        // 旧条目并没有被删/读，而是因为缓存身份里含只读状态与指纹，新请求根本不会命中它。
        assert!(cache_get(&old_key).is_some());
        env.cleanup();
    }

    // ———————————————————— 以下为路由级权限/边界回归（SEC-02 2.3 / SEC-03 / SEC-05） ————————————————————
    //
    // 直接挂 `dataapi::routes()`（不挂全局 guard / policy），验证的是 handler 内的纵深；
    // 测试用户/会话直接写 SQLite，不经过任何密码策略；不依赖真实 Doris。

    use axum::body::Body;
    use axum::http::Request;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tower::ServiceExt;

    struct TestEnv {
        st: AppState,
        db_path: PathBuf,
    }

    impl TestEnv {
        fn settings(auth_on: bool) -> crate::state::Settings {
            crate::state::Settings {
                engine: "native".into(),
                st_url: "http://127.0.0.1:1".into(),
                work_dir: std::env::temp_dir()
                    .join("d2x-dataapi-tests")
                    .to_string_lossy()
                    .to_string(),
                retries: 0,
                poll_ms: 1000,
                webhook: None,
                webhook_kind: "dingtalk".into(),
                webhook_on: "fail".into(),
                max_runs: 1,
                role: "all".into(),
                internal_token: "dataapi-test-token".into(),
                executor_url: None,
                notify_url: None,
                deps: vec![],
                auth_on,
                session_hours: 24,
            }
        }

        async fn new(auth_on: bool) -> Self {
            static SEQ: AtomicUsize = AtomicUsize::new(0);
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let db_path = std::env::temp_dir().join(format!(
                "d2x-dataapi-test-{}-{}-{}.db",
                std::process::id(),
                nanos,
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let db = crate::db::open(db_path.to_str().unwrap()).await.unwrap();
            let cfg = Self::settings(auth_on);
            let st = AppState {
                db,
                st: crate::engine::seatunnel::StClient::new(cfg.st_url.clone()),
                native: Arc::new(crate::engine::native::Hub::new()),
                running: Default::default(),
                sem: Arc::new(tokio::sync::Semaphore::new(1)),
                gate: Arc::new(crate::engine::resource::Gate::new()),
                limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
                cfg: Arc::new(cfg),
            };
            Self { st, db_path }
        }

        fn cleanup(&self) {
            let _ = std::fs::remove_file(&self.db_path);
            let _ = std::fs::remove_file(format!("{}-wal", self.db_path.display()));
            let _ = std::fs::remove_file(format!("{}-shm", self.db_path.display()));
        }
    }

    /// 直接插用户 + 会话，绕开密码策略/用户 API（测试只关心会话角色）。返回 (user_id, token)。
    async fn add_session_user(st: &AppState, username: &str, role: &str) -> (i64, String) {
        let ts = now_iso();
        let id = sqlx::query(
            "INSERT INTO app_user (username, password_hash, role, enabled, created_at, updated_at) \
             VALUES (?, 'hash-not-used-by-session', ?, 1, ?, ?)",
        )
        .bind(username)
        .bind(role)
        .bind(&ts)
        .bind(&ts)
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid();
        let token = crate::auth::create_session(&st.db, id, 24, "dataapi-test", "127.0.0.1")
            .await
            .unwrap();
        (id, token)
    }

    fn cookie(token: &str) -> String {
        format!("{}={token}", crate::api::auth::COOKIE)
    }

    fn parse_json(body: &str) -> Value {
        serde_json::from_str(body).unwrap_or_else(|e| panic!("响应不是 JSON: {e}; body={body}"))
    }

    async fn http(
        st: &AppState,
        method: &str,
        uri: &str,
        headers: &[(&str, &str)],
        body: Option<&str>,
    ) -> (StatusCode, String) {
        let app = Router::new().merge(routes()).with_state(st.clone());
        http_app(&app, method, uri, headers, body).await
    }

    /// 与 `http` 相同，但发往调用方已合并好的 Router（用于同时挂 connections 等路由）。
    async fn http_app(
        app: &Router,
        method: &str,
        uri: &str,
        headers: &[(&str, &str)],
        body: Option<&str>,
    ) -> (StatusCode, String) {
        let mut b = Request::builder().method(method).uri(uri);
        for (k, v) in headers {
            b = b.header(*k, *v);
        }
        let req = match body {
            Some(json) => b
                .header("content-type", "application/json")
                .body(Body::from(json.to_string()))
                .unwrap(),
            None => b.body(Body::empty()).unwrap(),
        };
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        // 4MiB 的旧上限读不下 P1-06 的 4.5MB 超单条缓存预算但未超响应预算用例；
        // 单次响应预算默认 8MiB，测试读取上限留到 16MiB，超预算用例仍由路由返回 413。
        let bytes = axum::body::to_bytes(resp.into_body(), 16 << 20)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&bytes).to_string())
    }

    /// 直接种子一把 Key：哈希算法与 `verify_key` 一致（sha256(完整 `d2x_` key)）。
    async fn insert_api_key(st: &AppState, name: &str, apis: &str) -> (i64, String) {
        let seed = format!("seed-{name}-{}-{}", now_iso(), rand_hex(8));
        let seed_hash = sha_hex(&seed);
        let body = &seed_hash[..48];
        let full = format!("d2x_{body}");
        let prefix = &body[..8];
        let id = sqlx::query(
            "INSERT INTO api_key (name, prefix, hash, apis, per_minute, qps, quota_per_day, enabled, created_at) \
             VALUES (?, ?, ?, ?, 1000, 0.0, 0, 1, ?)",
        )
        .bind(name)
        .bind(prefix)
        .bind(sha_hex(&full))
        .bind(apis)
        .bind(now_iso())
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid();
        (id, full)
    }

    async fn insert_data_api(st: &AppState, name: &str) -> i64 {
        let ts = now_iso();
        sqlx::query(
            "INSERT INTO data_api (name, title, sql, params, method, columns, conn_id, max_rows, timeout_secs, cache_secs, enabled, created_at, updated_at) \
             VALUES (?, '探针', 'select 1 as x', '[]', 'GET', '[]', 0, 100, 20, 0, 1, ?, ?)",
        )
        .bind(name)
        .bind(&ts)
        .bind(&ts)
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid()
    }

    #[tokio::test]
    async fn elevated_scope_gate_is_conservative() {
        let _serial = serial().lock().await;
        assert_eq!(
            scope_tokens(" mcp , open:a ,, mcp:write "),
            vec!["mcp", "open:a", "mcp:write"]
        );
        assert!(scope_tokens(" , ").is_empty());

        // 高权限/敏感：*、mcp:write（大小写不敏感）、空串/纯空白/纯逗号（空=全部允许）。
        for s in [
            "*",
            " * ",
            "mcp:write",
            "MCP:WRITE",
            "mcp:Write",
            "open:a, mcp:write",
            "mcp:read, *",
            "",
            "   ",
            ",,",
            " , , ",
        ] {
            assert!(scope_is_elevated(s), "{s:?} 应视为高权限/敏感 scope");
            let e = ensure_scope_issuable(s, false).unwrap_err();
            assert_eq!(e.status, StatusCode::FORBIDDEN, "{s:?} 非 admin 应 403");
            assert!(ensure_scope_issuable(s, true).is_ok(), "{s:?} admin 应允许");
        }

        // 普通只读 scope 不算高权限；只有精确 token，不做前缀/子串匹配。
        for s in [
            "mcp",
            "mcp:read",
            "_catalog",
            "open_probe",
            "mcp:write2",
            "open:mcp:write",
            "open:*,mcp",
            "mcp:write-x",
        ] {
            assert!(!scope_is_elevated(s), "{s:?} 不该视为高权限 scope");
            assert!(
                ensure_scope_issuable(s, false).is_ok(),
                "{s:?} 普通只读 scope 的纯函数闸门应放行"
            );
        }
    }

    #[tokio::test]
    async fn keys_management_is_admin_only_and_plaintext_only_on_create() {
        let _serial = serial().lock().await;
        let env = TestEnv::new(true).await;
        let st = &env.st;
        let (_admin_id, admin_tok) = add_session_user(st, "admin_keys", "admin").await;
        let (_viewer_id, viewer_tok) = add_session_user(st, "viewer_keys", "viewer").await;
        let (_editor_id, editor_tok) = add_session_user(st, "editor_keys", "editor").await;
        let key_id = insert_api_key(st, "seed-key", "open_probe").await.0;
        let one_uri = format!("/api/keys/{key_id}");
        let usage_uri = format!("/api/keys/{key_id}/usage");

        // 1) 未登录 /api/keys*：全部 401（路由未挂 guard，401 来自 handler 内 require_admin）。
        let anon_cases: [(&str, &str, Option<&str>); 5] = [
            ("GET", "/api/keys", None),
            (
                "POST",
                "/api/keys",
                Some(r#"{"name":"anon-evil","apis":"*"}"#),
            ),
            ("PUT", one_uri.as_str(), Some(r#"{"apis":"*"}"#)),
            ("DELETE", one_uri.as_str(), None),
            ("GET", usage_uri.as_str(), None),
        ];
        for (method, uri, body) in anon_cases {
            let (status, resp) = http(st, method, uri, &[], body).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "未登录 {method} {uri} 应 401，实际 {status} body={resp}"
            );
            assert!(!resp.contains("d2x_"), "401 响应不得泄露密钥：{resp}");
        }
        let anon_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM api_key WHERE name LIKE 'anon-%'")
                .fetch_one(&st.db)
                .await
                .unwrap();
        assert_eq!(anon_count, 0, "未登录创建不得落库");

        // 2) viewer / editor：任何 /api/keys* 请求都 403，且不能创建/改动/删除任何 Key。
        for (who, token) in [("viewer", &viewer_tok), ("editor", &editor_tok)] {
            let c = cookie(token);
            let h = [("cookie", c.as_str())];

            let (status, resp) = http(st, "GET", "/api/keys", &h, None).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} GET /api/keys 应 403，实际 {status} body={resp}"
            );

            for (scope_label, apis) in [("mcp-write", "mcp:write"), ("star", "*"), ("empty", "")] {
                let body = json!({
                    "name": format!("evil-{who}-{scope_label}"),
                    "apis": apis,
                })
                .to_string();
                let (status, resp) = http(st, "POST", "/api/keys", &h, Some(&body)).await;
                assert_eq!(
                    status,
                    StatusCode::FORBIDDEN,
                    "{who} 创建 {scope_label} Key 应 403，实际 {status} body={resp}"
                );
            }
            let evil_count: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM api_key WHERE name LIKE ?")
                    .bind(format!("evil-{who}-%"))
                    .fetch_one(&st.db)
                    .await
                    .unwrap();
            assert_eq!(evil_count, 0, "{who} 的创建请求不得落库");

            let hijack = r#"{"name":"hijacked","apis":"*","enabled":false,"expires_at":"2099-01-01T00:00:00+08:00","quota_per_day":999999}"#;
            let (status, resp) = http(st, "PUT", &one_uri, &h, Some(hijack)).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} PUT 改 scope/启停/有效期应 403，实际 {status} body={resp}"
            );
            let (name, apis, enabled, expires_at, quota): (
                String,
                String,
                i64,
                Option<String>,
                i64,
            ) = sqlx::query_as(
                "SELECT name, apis, enabled, expires_at, quota_per_day FROM api_key WHERE id = ?",
            )
            .bind(key_id)
            .fetch_one(&st.db)
            .await
            .unwrap();
            assert_eq!(
                (
                    name.as_str(),
                    apis.as_str(),
                    enabled,
                    expires_at.as_deref(),
                    quota
                ),
                ("seed-key", "open_probe", 1, None, 0),
                "{who} 的 PUT 不得改动 Key（含扩权/重新启用/延期/配额）"
            );

            let (status, resp) = http(st, "GET", &usage_uri, &h, None).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} GET usage 应 403，实际 {status} body={resp}"
            );
            let (status, resp) = http(st, "DELETE", &one_uri, &h, None).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} DELETE Key 应 403，实际 {status} body={resp}"
            );
            let still_there: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM api_key WHERE id = ?")
                .bind(key_id)
                .fetch_one(&st.db)
                .await
                .unwrap();
            assert_eq!(still_there, 1, "{who} 不得删除 Key");
        }

        // 3) admin：管理接口全部可用；明文只在创建响应出现一次，列表/用量不回显。
        let admin_cookie = cookie(&admin_tok);
        let ah = [("cookie", admin_cookie.as_str())];

        // 普通用户不能签发高权限 scope；admin 可以签发 mcp:write / * / 空串。
        let mut admin_keys: Vec<(i64, String)> = Vec::new();
        for (name, apis) in [
            ("admin-mcp", "mcp:write"),
            ("admin-star", "*"),
            ("admin-empty", ""),
        ] {
            let body = json!({ "name": name, "apis": apis }).to_string();
            let (status, resp) = http(st, "POST", "/api/keys", &ah, Some(&body)).await;
            assert_eq!(
                status,
                StatusCode::OK,
                "admin 创建 {name} 应 200，实际 {status} body={resp}"
            );
            let v = parse_json(&resp);
            let full = v["key"].as_str().unwrap().to_string();
            assert!(full.starts_with("d2x_"), "创建响应应返回一次明文: {resp}");
            let (id, db_apis): (i64, String) =
                sqlx::query_as("SELECT id, apis FROM api_key WHERE name = ?")
                    .bind(name)
                    .fetch_one(&st.db)
                    .await
                    .unwrap();
            assert_eq!(db_apis, apis, "admin 签发时 scope 原样保存");
            admin_keys.push((id, full));
        }

        let (status, list_body) = http(st, "GET", "/api/keys", &ah, None).await;
        assert_eq!(status, StatusCode::OK, "admin GET /api/keys: {list_body}");
        let list = parse_json(&list_body);
        assert_eq!(list["items"].as_array().unwrap().len(), 4);
        assert!(
            !list_body.contains("d2x_"),
            "列表不得返回明文 Key: {list_body}"
        );
        for (_, full) in &admin_keys {
            assert!(!list_body.contains(full), "列表不得回显创建时的明文");
        }

        let (created_id, created_plain) = admin_keys[0].clone();
        let created_usage = format!("/api/keys/{created_id}/usage");
        let (status, usage_body) = http(st, "GET", &created_usage, &ah, None).await;
        assert_eq!(status, StatusCode::OK, "admin GET usage: {usage_body}");
        assert!(
            !usage_body.contains(&created_plain),
            "usage 不得回显明文: {usage_body}"
        );

        // 改 scope（扩成 *）、停用、延期；再改空串（全部允许）。
        let created_uri = format!("/api/keys/{created_id}");
        let patch = r#"{"name":"admin-mcp-renamed","apis":"*","enabled":false,"expires_at":"2099-01-01T00:00:00+08:00"}"#;
        let (status, resp) = http(st, "PUT", &created_uri, &ah, Some(patch)).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "admin PUT 改 * / 停用 / 延期: {resp}"
        );
        let (name, apis, enabled, expires_at): (String, String, i64, Option<String>) =
            sqlx::query_as("SELECT name, apis, enabled, expires_at FROM api_key WHERE id = ?")
                .bind(created_id)
                .fetch_one(&st.db)
                .await
                .unwrap();
        assert_eq!(name, "admin-mcp-renamed");
        assert_eq!(apis, "*");
        assert_eq!(enabled, 0);
        assert_eq!(expires_at.as_deref(), Some("2099-01-01T00:00:00+08:00"));

        let (status, resp) = http(st, "PUT", &created_uri, &ah, Some(r#"{"apis":""}"#)).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "admin 可把 scope 改成空串(全部允许): {resp}"
        );
        let apis_now: String = sqlx::query_scalar("SELECT apis FROM api_key WHERE id = ?")
            .bind(created_id)
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!(apis_now, "");

        let (status, resp) = http(st, "PUT", &created_uri, &ah, Some(r#"{"enabled":true}"#)).await;
        assert_eq!(status, StatusCode::OK, "admin 可重新启用: {resp}");
        let enabled_now: i64 = sqlx::query_scalar("SELECT enabled FROM api_key WHERE id = ?")
            .bind(created_id)
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!(enabled_now, 1);

        let (status, resp) = http(st, "DELETE", &created_uri, &ah, None).await;
        assert_eq!(status, StatusCode::OK, "admin DELETE Key: {resp}");
        let gone: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM api_key WHERE id = ?")
            .bind(created_id)
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!(gone, 0);

        env.cleanup();
    }

    /// DATA-02：连接管理 API 持久化 `data_readonly`；旧客户端不传该字段时保持旧值，新建默认 false。
    #[tokio::test]
    async fn connection_data_readonly_roundtrips_through_api() {
        let _serial = serial().lock().await;
        let env = TestEnv::new(false).await;
        let st = &env.st;
        // 连接 API 会把密码加密入库：测试进程里初始化一次密钥（与启动流程一致）。
        let _ = crate::crypto::init(env.db_path.to_str().unwrap());
        let app = Router::new()
            .merge(routes())
            .merge(crate::api::connections::routes())
            .with_state(st.clone());
        let body = |name: &str, ro: Option<bool>| {
            let mut v = serde_json::json!({
                "name": name, "kind": "doris", "host": "127.0.0.1", "port": 9030,
                "database": null, "username": "ro_user", "password": "pw",
                "options": null, "remark": null
            });
            if let Some(ro) = ro {
                v["data_readonly"] = serde_json::json!(ro);
            }
            v.to_string()
        };
        // 第二轮：带专属只读账号的请求体（旧客户端不传 data_ro_*，应保持旧值）。
        let body_with_ro = |name: &str, ro: Option<bool>| {
            let mut v: serde_json::Value = serde_json::from_str(&body(name, ro)).unwrap();
            v["data_ro_username"] = serde_json::json!("ro_user");
            v["data_ro_password"] = serde_json::json!("ro-pw");
            v.to_string()
        };

        // 旧客户端新建（不传 data_readonly）：默认 false。
        let (s, legacy) = http_app(
            &app,
            "POST",
            "/api/connections",
            &[],
            Some(&body("legacy", None)),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "legacy create: {legacy}");
        let legacy_json = parse_json(&legacy);
        let legacy_id = legacy_json["id"].as_i64().unwrap();
        assert_eq!(
            legacy_json["data_readonly"].as_bool(),
            Some(false),
            "{legacy}"
        );
        assert!(legacy_json["data_ro_username"].is_null(), "{legacy}");
        assert_eq!(
            legacy_json["has_data_ro_password"].as_bool(),
            Some(false),
            "{legacy}"
        );

        // 新客户端新建并勾选只读：返回 true，且 GET 列表/详情持久化。
        let (s, created) = http_app(
            &app,
            "POST",
            "/api/connections",
            &[],
            Some(&body_with_ro("ro-doris", Some(true))),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "create ro: {created}");
        let cj = parse_json(&created);
        let ro_id = cj["id"].as_i64().unwrap();
        assert_eq!(cj["data_readonly"].as_bool(), Some(true), "{created}");
        assert_eq!(
            cj["data_ro_username"].as_str(),
            Some("ro_user"),
            "{created}"
        );
        assert_eq!(
            cj["has_data_ro_password"].as_bool(),
            Some(true),
            "{created}"
        );
        assert!(
            cj.get("data_ro_password").is_none(),
            "只读口令不得回显: {created}"
        );

        let (s, list) = http_app(&app, "GET", "/api/connections", &[], None).await;
        assert_eq!(s, StatusCode::OK, "list: {list}");
        let arr = parse_json(&list);
        let ro_item = arr
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"].as_i64() == Some(ro_id))
            .unwrap();
        assert_eq!(ro_item["data_readonly"].as_bool(), Some(true), "{list}");
        assert_eq!(
            ro_item["data_ro_username"].as_str(),
            Some("ro_user"),
            "{list}"
        );
        assert_eq!(
            ro_item["has_data_ro_password"].as_bool(),
            Some(true),
            "{list}"
        );
        let legacy_item = arr
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"].as_i64() == Some(legacy_id))
            .unwrap();
        assert_eq!(
            legacy_item["data_readonly"].as_bool(),
            Some(false),
            "{list}"
        );

        // 旧客户端 PUT（不传 data_readonly）：保持 true，不被覆盖成 false。
        let (s, updated) = http_app(
            &app,
            "PUT",
            &format!("/api/connections/{ro_id}"),
            &[],
            Some(&body("ro-doris-renamed", None)),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "update legacy: {updated}");
        assert_eq!(
            parse_json(&updated)["data_readonly"].as_bool(),
            Some(true),
            "{updated}"
        );
        assert_eq!(
            parse_json(&updated)["name"].as_str(),
            Some("ro-doris-renamed")
        );
        // 旧客户端不传 data_ro_*：只读账号与口令保持，不被清空。
        assert_eq!(
            parse_json(&updated)["data_ro_username"].as_str(),
            Some("ro_user"),
            "{updated}"
        );
        assert_eq!(
            parse_json(&updated)["has_data_ro_password"].as_bool(),
            Some(true),
            "{updated}"
        );

        // 新版显式清空只读口令（用户名保留）：has_data_ro_password=false；
        // 再传空用户名则一并清空。
        let mut clear_pw: serde_json::Value =
            serde_json::from_str(&body_with_ro("ro-doris-renamed", Some(true))).unwrap();
        clear_pw["data_ro_password"] = serde_json::json!("");
        let (s, updated) = http_app(
            &app,
            "PUT",
            &format!("/api/connections/{ro_id}"),
            &[],
            Some(&clear_pw.to_string()),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "clear ro pw: {updated}");
        assert_eq!(
            parse_json(&updated)["has_data_ro_password"].as_bool(),
            Some(false),
            "{updated}"
        );
        assert_eq!(
            parse_json(&updated)["data_ro_username"].as_str(),
            Some("ro_user"),
            "{updated}"
        );
        // 恢复口令，供后续断言 false 时仍保留凭据。
        let (s, _restored) = http_app(
            &app,
            "PUT",
            &format!("/api/connections/{ro_id}"),
            &[],
            Some(&body_with_ro("ro-doris-renamed", Some(true))),
        )
        .await;
        assert_eq!(s, StatusCode::OK);

        // 显式取消勾选：改为 false。
        let (s, updated) = http_app(
            &app,
            "PUT",
            &format!("/api/connections/{ro_id}"),
            &[],
            Some(&body("ro-doris-renamed", Some(false))),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "update false: {updated}");
        assert_eq!(
            parse_json(&updated)["data_readonly"].as_bool(),
            Some(false),
            "{updated}"
        );

        env.cleanup();
    }

    #[tokio::test]
    async fn dataapi_management_and_try_are_admin_only() {
        let _serial = serial().lock().await;
        let env = TestEnv::new(true).await;
        let st = &env.st;
        let (_admin_id, admin_tok) = add_session_user(st, "admin_apis", "admin").await;
        let (_viewer_id, viewer_tok) = add_session_user(st, "viewer_apis", "viewer").await;
        let (_editor_id, editor_tok) = add_session_user(st, "editor_apis", "editor").await;
        let probe_id = insert_data_api(st, "probe_api").await;
        let one_uri = format!("/api/dataapis/{probe_id}");
        let try_uri = format!("/api/dataapis/{probe_id}/try");
        let try_missing = "/api/dataapis/999999/try";

        // 1) 未登录：全部 401，且不创建/不改定义（test 传非法 SQL 也必须是 401 而非 400）。
        let anon_cases: [(&str, &str, Option<&str>); 10] = [
            ("GET", "/api/dataapis", None),
            (
                "POST",
                "/api/dataapis",
                Some(r#"{"name":"anon_api","sql":"select 1","params":[]}"#),
            ),
            ("GET", one_uri.as_str(), None),
            (
                "PUT",
                one_uri.as_str(),
                Some(r#"{"name":"probe_api","title":"hacked","sql":"select 2","params":[]}"#),
            ),
            ("DELETE", one_uri.as_str(), None),
            ("GET", "/api/dataapis/calls", None),
            (
                "POST",
                "/api/dataapis/test",
                Some(r#"{"sql":"delete from t"}"#),
            ),
            (
                "POST",
                "/api/dataapis/test",
                Some(r#"{"sql":"select 1","conn_id":999999}"#),
            ),
            ("POST", try_missing, Some("{}")),
            ("POST", try_uri.as_str(), Some("{}")),
        ];
        for (method, uri, body) in anon_cases {
            let (status, resp) = http(st, method, uri, &[], body).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "未登录 {method} {uri} 应 401，实际 {status} body={resp}"
            );
        }
        let anon_api: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM data_api WHERE name = 'anon_api'")
                .fetch_one(&st.db)
                .await
                .unwrap();
        assert_eq!(anon_api, 0, "未登录创建不得落库");

        // 2) viewer / editor：Data API 定义管理、试跑、调用记录全部 403，且不改 DB。
        for (who, token) in [("viewer", &viewer_tok), ("editor", &editor_tok)] {
            let c = cookie(token);
            let h = [("cookie", c.as_str())];

            let (status, resp) = http(st, "GET", "/api/dataapis", &h, None).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} GET /api/dataapis 应 403，实际 {status} body={resp}"
            );
            let body = json!({
                "name": format!("evil_api_{who}"),
                "title": "evil",
                "sql": "select 1",
                "params": [],
            })
            .to_string();
            let (status, resp) = http(st, "POST", "/api/dataapis", &h, Some(&body)).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} POST /api/dataapis 应 403，实际 {status} body={resp}"
            );
            let (status, resp) = http(st, "GET", &one_uri, &h, None).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} GET 单个定义含 SQL 应 403，实际 {status} body={resp}"
            );
            let body = r#"{"name":"probe_api","title":"hacked","sql":"select 2","params":[]}"#;
            let (status, resp) = http(st, "PUT", &one_uri, &h, Some(body)).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} PUT 定义应 403，实际 {status} body={resp}"
            );
            let (status, resp) = http(st, "DELETE", &one_uri, &h, None).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} DELETE 定义应 403，实际 {status} body={resp}"
            );
            let (status, resp) = http(st, "GET", "/api/dataapis/calls", &h, None).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} GET calls 应 403，实际 {status} body={resp}"
            );
            // 非法 SQL 若先过 sql_readonly 会是 400；这里必须 403，证明 require_admin 在最前。
            let (status, resp) = http(
                st,
                "POST",
                "/api/dataapis/test",
                &h,
                Some(r#"{"sql":"delete from t"}"#),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} test 非法 SQL 应先被 403 挡下，实际 {status} body={resp}"
            );
            // 合法 SQL + 不存在的源库连接：必须 403，证明拒绝先于 conn_for（不建连接）。
            let (status, resp) = http(
                st,
                "POST",
                "/api/dataapis/test",
                &h,
                Some(r#"{"sql":"select 1","conn_id":999999}"#),
            )
            .await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} test 应 403（不得走到连源库），实际 {status} body={resp}"
            );
            // 不存在的接口 id：若先 load_api 会是 404；这里必须 403。
            let (status, resp) = http(st, "POST", try_missing, &h, Some("{}")).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} try 不存在 id 应先 403，实际 {status} body={resp}"
            );
            let (status, resp) = http(st, "POST", &try_uri, &h, Some("{}")).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{who} try 已存在接口应 403，实际 {status} body={resp}"
            );

            // DB 未被任何管理/试跑请求改动。
            let (name, title, sql, exists): (String, String, String, i64) =
                sqlx::query_as("SELECT name, title, sql, (SELECT COUNT(*) FROM data_api) FROM data_api WHERE id = ?")
                    .bind(probe_id)
                    .fetch_one(&st.db)
                    .await
                    .unwrap();
            assert_eq!(
                (name.as_str(), title.as_str(), sql.as_str(), exists),
                ("probe_api", "探针", "select 1 as x", 1),
                "{who} 不得改动/新增 Data API 定义"
            );
        }

        // 3) admin：管理接口可用，并越过鉴权到达既有 SQL 校验/连接层（不是 403）。
        let admin_cookie = cookie(&admin_tok);
        let ah = [("cookie", admin_cookie.as_str())];

        let (status, resp) = http(st, "GET", "/api/dataapis", &ah, None).await;
        assert_eq!(status, StatusCode::OK, "admin GET 列表: {resp}");
        let list = parse_json(&resp);
        assert_eq!(list["items"][0]["name"], "probe_api");
        assert_eq!(list["items"][0]["sql"], "select 1 as x");

        let (status, resp) = http(st, "GET", &one_uri, &ah, None).await;
        assert_eq!(status, StatusCode::OK, "admin GET 单个定义: {resp}");
        assert_eq!(parse_json(&resp)["name"], "probe_api");

        let body = r#"{"name":"admin_api","title":"管理员建","sql":"select 1 as v","params":[]}"#;
        let (status, resp) = http(st, "POST", "/api/dataapis", &ah, Some(body)).await;
        assert_eq!(status, StatusCode::OK, "admin 创建定义: {resp}");
        let created = parse_json(&resp);
        let created_id = created["id"].as_i64().unwrap();
        let created_uri = format!("/api/dataapis/{created_id}");

        let body = r#"{"name":"admin_api","title":"管理员改","sql":"select 2 as v","params":[]}"#;
        let (status, resp) = http(st, "PUT", &created_uri, &ah, Some(body)).await;
        assert_eq!(status, StatusCode::OK, "admin 更新定义: {resp}");
        let (title, sql): (String, String) =
            sqlx::query_as("SELECT title, sql FROM data_api WHERE id = ?")
                .bind(created_id)
                .fetch_one(&st.db)
                .await
                .unwrap();
        assert_eq!(
            (title.as_str(), sql.as_str()),
            ("管理员改", "select 2 as v")
        );

        // 既有 SQL 校验保留：admin 传非 SELECT 仍是 400（不是 403，也不连库）。
        let (status, resp) = http(
            st,
            "POST",
            "/api/dataapis/test",
            &ah,
            Some(r#"{"sql":"delete from t"}"#),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "admin test 非法 SQL 应被 sql_readonly 拒 400: {resp}"
        );
        assert!(resp.contains("select / with"), "应保留原错误语义: {resp}");

        // admin 合法 SQL + 不存在的 conn：越过鉴权后到 conn_for 的 404（SQLite 查询失败，不连网络）。
        let (status, resp) = http(
            st,
            "POST",
            "/api/dataapis/test",
            &ah,
            Some(r#"{"sql":"select 1","conn_id":999999}"#),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "admin test 应到达 conn_for 报连接不存在(404)，实际 {status} body={resp}"
        );
        assert!(resp.contains("连接 999999 不存在"), "{resp}");

        // admin 试跑已保存接口：越过鉴权后走到 conn_for，本地无 Doris 连接 → 400（不连网络）。
        let (status, resp) = http(st, "POST", &try_uri, &ah, Some("{}")).await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "admin try 应到达源库连接层报无 Doris 连接(400)，实际 {status} body={resp}"
        );
        assert!(resp.contains("没有 Doris 连接"), "{resp}");

        let (status, resp) = http(st, "GET", "/api/dataapis/calls", &ah, None).await;
        assert_eq!(status, StatusCode::OK, "admin GET calls: {resp}");
        assert!(resp.contains("\"items\""), "{resp}");

        let (status, resp) = http(st, "DELETE", &created_uri, &ah, None).await;
        assert_eq!(status, StatusCode::OK, "admin DELETE 定义: {resp}");
        let gone: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM data_api WHERE id = ?")
            .bind(created_id)
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!(gone, 0);

        env.cleanup();
    }

    #[tokio::test]
    async fn open_catalog_and_openapi_require_catalog_scope() {
        let _serial = serial().lock().await;
        let env = TestEnv::new(true).await;
        let st = &env.st;
        let (_admin_id, admin_tok) = add_session_user(st, "admin_open", "admin").await;
        let admin_cookie = cookie(&admin_tok);
        let ah = [("cookie", admin_cookie.as_str())];

        // 管理员建一个启用的对外接口；/open 的 Key 只认 API Key，不认管理员会话 Cookie。
        let body = r#"{"name":"open_probe","title":"探针","sql":"select 1 as x","params":[]}"#;
        let (status, resp) = http(st, "POST", "/api/dataapis", &ah, Some(body)).await;
        assert_eq!(status, StatusCode::OK, "admin 创建 open_probe: {resp}");

        let mut keys: HashMap<&str, String> = HashMap::new();
        for (name, apis) in [
            ("open-only", "open_probe"),
            ("catalog-only", "_catalog"),
            ("both", "_catalog, open_probe"),
            ("empty", ""),
            ("star", "*"),
            ("other", "other_api"),
        ] {
            let body = json!({ "name": name, "apis": apis }).to_string();
            let (status, resp) = http(st, "POST", "/api/keys", &ah, Some(&body)).await;
            assert_eq!(status, StatusCode::OK, "admin 创建 Key {name}: {resp}");
            let v = parse_json(&resp);
            keys.insert(name, v["key"].as_str().unwrap().to_string());
        }

        // 管理员会话 Cookie 不能当 API Key 用（/open 只认 api_key 表）。
        for uri in ["/open", "/open/openapi.json", "/open/open_probe"] {
            let (status, resp) = http(st, "GET", uri, &ah, None).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "仅带会话 Cookie 访问 {uri} 应 401（不能当 API Key），实际 {status} body={resp}"
            );
        }

        // 无 Key：catalog / openapi / 接口自身全部 401；openapi 的 401 响应不含任何接口信息。
        for uri in ["/open", "/open/openapi.json", "/open/open_probe"] {
            let (status, resp) = http(st, "GET", uri, &[], None).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "无 Key GET {uri} 应 401，实际 {status} body={resp}"
            );
        }
        let (status, resp) = http(st, "GET", "/open/openapi.json", &[], None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert!(
            !resp.contains("open_probe") && !resp.contains("\"paths\""),
            "匿名 openapi.json 不得泄露任何启用接口/paths: {resp}"
        );

        // 无 _catalog 的 Key：catalog 与 openapi 都是 403；但若它有 open_probe，仍能调接口本身。
        let open_only = format!("Bearer {}", keys["open-only"]);
        let oh = [("authorization", open_only.as_str())];
        for uri in ["/open", "/open/openapi.json"] {
            let (status, resp) = http(st, "GET", uri, &oh, None).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "仅有 open_probe scope 访问 {uri} 应 403，实际 {status} body={resp}"
            );
            assert!(
                !resp.contains("/open/open_probe"),
                "403 不得泄露 paths: {resp}"
            );
        }
        let (status, resp) = http(st, "GET", "/open/open_probe", &oh, None).await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "open_probe Key 应通过鉴权到达连接层(本地无 Doris → 400)，实际 {status} body={resp}"
        );
        assert!(resp.contains("没有 Doris 连接"), "{resp}");

        // 仅有 _catalog：catalog/openapi 200；没有 open_probe scope 时接口本身 403。
        let catalog_only = format!("Bearer {}", keys["catalog-only"]);
        let ch = [("authorization", catalog_only.as_str())];
        let (status, resp) = http(st, "GET", "/open", &ch, None).await;
        assert_eq!(status, StatusCode::OK, "_catalog Key GET /open: {resp}");
        let catalog = parse_json(&resp);
        assert_eq!(catalog["count"], 1);
        assert_eq!(catalog["apis"][0]["name"], "open_probe");
        let (status, resp) = http(st, "GET", "/open/openapi.json", &ch, None).await;
        assert_eq!(status, StatusCode::OK, "_catalog Key GET openapi: {resp}");
        let spec = parse_json(&resp);
        assert!(
            spec["paths"]["/open/open_probe"].is_object(),
            "openapi 应包含启用接口: {resp}"
        );
        let (status, resp) = http(st, "GET", "/open/open_probe", &ch, None).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "_catalog Key 没有 open_probe scope，调接口应 403，实际 {status} body={resp}"
        );

        // 同时带 _catalog + open_probe：两处都通。
        let both = format!("Bearer {}", keys["both"]);
        let bh = [("authorization", both.as_str())];
        for uri in ["/open", "/open/openapi.json"] {
            let (status, resp) = http(st, "GET", uri, &bh, None).await;
            assert_eq!(status, StatusCode::OK, "both Key GET {uri}: {resp}");
        }
        let (status, resp) = http(st, "GET", "/open/open_probe", &bh, None).await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "both Key 调 open_probe 应过鉴权到连接层(400)，实际 {status} body={resp}"
        );

        // 空 apis：保留老语义 —— /open、openapi、接口全部允许（敏感 scope，只有 admin 能签发）。
        let empty = format!("Bearer {}", keys["empty"]);
        let eh = [("authorization", empty.as_str())];
        for uri in ["/open", "/open/openapi.json"] {
            let (status, resp) = http(st, "GET", uri, &eh, None).await;
            assert_eq!(
                status,
                StatusCode::OK,
                "空 apis Key GET {uri} 应保持 200（历史语义）: {resp}"
            );
        }
        let (status, resp) = http(st, "GET", "/open/open_probe", &eh, None).await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "空 apis Key 调 open_probe 应过鉴权到连接层(400)，实际 {status} body={resp}"
        );

        // `*` 只在 MCP 表示全权；在 /open 里不是通配符（保持既有语义）。
        let star = format!("Bearer {}", keys["star"]);
        let sh = [("authorization", star.as_str())];
        for uri in ["/open", "/open/openapi.json", "/open/open_probe"] {
            let (status, resp) = http(st, "GET", uri, &sh, None).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "'*' Key GET {uri} 在 /open 下应 403（* 非通配符），实际 {status} body={resp}"
            );
        }

        // 无关 scope：全部 403。
        let other = format!("Bearer {}", keys["other"]);
        let xh = [("authorization", other.as_str())];
        for uri in ["/open", "/open/openapi.json", "/open/open_probe"] {
            let (status, resp) = http(st, "GET", uri, &xh, None).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "other_api Key GET {uri} 应 403，实际 {status} body={resp}"
            );
        }

        env.cleanup();
    }

    #[tokio::test]
    async fn auth_off_keeps_local_management_open() {
        let _serial = serial().lock().await;
        let env = TestEnv::new(false).await;
        let st = &env.st;

        // auth off：与全局 guard 语义一致，无会话也可使用管理接口（仅限隔离本地开发）。
        let (status, resp) = http(st, "GET", "/api/keys", &[], None).await;
        assert_eq!(status, StatusCode::OK, "auth off GET /api/keys: {resp}");

        let body = r#"{"name":"local-write","apis":"mcp:write"}"#;
        let (status, resp) = http(st, "POST", "/api/keys", &[], Some(body)).await;
        assert_eq!(status, StatusCode::OK, "auth off POST /api/keys: {resp}");
        assert!(parse_json(&resp)["key"]
            .as_str()
            .unwrap()
            .starts_with("d2x_"));

        let body = r#"{"name":"local_api","sql":"select 1","params":[]}"#;
        let (status, resp) = http(st, "POST", "/api/dataapis", &[], Some(body)).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "auth off POST /api/dataapis: {resp}"
        );

        // auth off 只跳过鉴权，不跳过 SQL 校验/连接层边界。
        let (status, resp) = http(
            st,
            "POST",
            "/api/dataapis/test",
            &[],
            Some(r#"{"sql":"delete from t"}"#),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "auth off 时 test 仍走 sql_readonly: {resp}"
        );
        let (status, resp) = http(
            st,
            "POST",
            "/api/dataapis/test",
            &[],
            Some(r#"{"sql":"select 1"}"#),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "auth off 时 select 1 应走到 conn_for 报无 Doris 连接: {resp}"
        );
        assert!(resp.contains("没有 Doris 连接"), "{resp}");

        env.cleanup();
    }

    /// DATA-02：Data API 只允许使用显式标记为只读的连接（默认拒绝）。
    /// 直接测 `conn_for`（真正建立源库连接前的唯一入口），不依赖真实 Doris。
    #[tokio::test]
    async fn dataapi_requires_connection_marked_readonly() {
        let _serial = serial().lock().await;
        let env = TestEnv::new(false).await;
        let _ = crate::crypto::init(env.db_path.to_str().unwrap());
        let st = &env.st;
        let ts = now_iso();
        let api_id = insert_data_api(st, "ro_probe").await;
        let load = |id: i64| {
            let st = st.clone();
            async move { load_api(&st, id).await.unwrap() }
        };

        // 没有任何连接：沿用原有 400 文案。
        let d = load(api_id).await;
        let e = conn_for(st, &d).await.expect_err("无连接必须拒绝");
        assert_eq!(e.status, StatusCode::BAD_REQUEST);
        assert!(e.message.contains("没有 Doris 连接"), "{}", e.message);

        // 有一条 Doris 连接但未标记只读：默认连接与显式 conn_id 都必须拒绝。
        let conn_id = sqlx::query(
            "INSERT INTO conn (name, kind, host, port, username, password, created_at, updated_at) \
             VALUES ('rw-doris','doris','127.0.0.1',9030,'u','p',?,?)",
        )
        .bind(&ts)
        .bind(&ts)
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid();
        let e = conn_for(st, &d)
            .await
            .expect_err("未标记只读的默认连接必须拒绝");
        assert_eq!(e.status, StatusCode::BAD_REQUEST);
        assert!(
            e.message.contains("未标记为「Data API 只读连接」"),
            "{}",
            e.message
        );
        assert!(
            e.message.contains(&format!("#{conn_id}")),
            "文案应指出连接 id: {}",
            e.message
        );

        sqlx::query("UPDATE data_api SET conn_id = ? WHERE id = ?")
            .bind(conn_id)
            .bind(api_id)
            .execute(&st.db)
            .await
            .unwrap();
        let d = load(api_id).await;
        let e = conn_for(st, &d)
            .await
            .expect_err("显式指向未标记只读连接必须拒绝");
        assert_eq!(e.status, StatusCode::BAD_REQUEST);
        assert!(
            e.message.contains("未标记为「Data API 只读连接」"),
            "{}",
            e.message
        );

        // 显式 conn_id 指向不存在的连接：404，不能静默回退到别的 Doris 连接。
        sqlx::query("UPDATE data_api SET conn_id = 999999 WHERE id = ?")
            .bind(api_id)
            .execute(&st.db)
            .await
            .unwrap();
        let d = load(api_id).await;
        let e = conn_for(st, &d)
            .await
            .expect_err("不存在的显式连接必须 404");
        assert_eq!(e.status, StatusCode::NOT_FOUND, "{}", e.message);
        assert!(e.message.contains("不存在"), "{}", e.message);

        // 仅标记只读但未配置专属只读账号：仍然拒绝，且绝不能回退到同步主账号。
        sqlx::query("UPDATE conn SET data_readonly = 1 WHERE id = ?")
            .bind(conn_id)
            .execute(&st.db)
            .await
            .unwrap();
        sqlx::query("UPDATE data_api SET conn_id = 0 WHERE id = ?")
            .bind(api_id)
            .execute(&st.db)
            .await
            .unwrap();
        let d = load(api_id).await;
        let e = conn_for(st, &d)
            .await
            .expect_err("只标记只读、未配置只读凭据必须拒绝");
        assert_eq!(e.status, StatusCode::BAD_REQUEST);
        assert!(e.message.contains("没有配置专属只读账号"), "{}", e.message);

        // 配置独立只读凭据后放行：conn_for 返回的必须是只读凭据，而不是主账号。
        let ro_enc = crate::crypto::encrypt("ro-secret").unwrap();
        sqlx::query("UPDATE conn SET data_ro_username = ?, data_ro_password = ? WHERE id = ?")
            .bind("ro_reader")
            .bind(&ro_enc)
            .bind(conn_id)
            .execute(&st.db)
            .await
            .unwrap();
        let cfg = conn_for(st, &d).await.expect("配置只读凭据后应放行");
        assert_eq!(cfg.host, "127.0.0.1");
        assert_eq!(cfg.port, 9030);
        assert_eq!(cfg.username, "ro_reader", "Data API 必须使用独立只读账号");
        assert_eq!(cfg.password, "ro-secret");
        let sync_cfg = crate::api::connections::load_cfg(&st.db, conn_id)
            .await
            .unwrap();
        assert_eq!(sync_cfg.username, "u", "同步任务主账号不受影响");
        assert_eq!(sync_cfg.password, "p");

        // 显式 conn_id 指向已标记只读的连接也放行。
        sqlx::query("UPDATE data_api SET conn_id = ? WHERE id = ?")
            .bind(conn_id)
            .bind(api_id)
            .execute(&st.db)
            .await
            .unwrap();
        let d = load(api_id).await;
        assert_eq!(conn_for(st, &d).await.unwrap().host, "127.0.0.1");

        env.cleanup();
    }

    /// DATA-02：只读账号的 SHOW GRANTS 解析——只读权限放行，任何写/管理权限 fail-closed。
    #[tokio::test]
    async fn readonly_grants_parser_accepts_only_read_privileges() {
        let _serial = serial().lock().await;
        let row = |s: &str| vec![s.to_string()];
        assert!(parse_readonly_grants(&[row("GRANT USAGE ON *.* TO 'ro'@'%'")]).is_ok());
        assert!(
            parse_readonly_grants(&[row("GRANT SELECT, SHOW VIEW ON `db`.* TO 'ro'@'%'")]).is_ok()
        );
        assert!(parse_readonly_grants(&[row(
            "GRANT SELECT (`id`, `name`) ON `db`.`t` TO 'ro'@'%'"
        )])
        .is_ok());
        // Apache Doris 的 SHOW GRANTS 用 *_PRIV 后缀；只读账号应放行。
        assert!(parse_readonly_grants(&[row("GRANT SELECT_PRIV ON `db`.* TO 'ro'@'%'")]).is_ok());
        assert!(
            parse_readonly_grants(&[row("GRANT USAGE_PRIV ON RESOURCE 'spark0' TO 'ro'@'%'")])
                .is_ok()
        );
        for bad in [
            "GRANT ALL PRIVILEGES ON *.* TO 'ro'@'%'",
            "GRANT SELECT, INSERT ON db.* TO 'ro'@'%'",
            "GRANT SELECT_PRIV, LOAD_PRIV ON db.* TO 'ro'@'%'",
            "GRANT SELECT, UPDATE ON db.* TO 'ro'@'%'",
            "GRANT SELECT, DELETE ON db.* TO 'ro'@'%'",
            "GRANT SELECT, CREATE ON db.* TO 'ro'@'%'",
            "GRANT SELECT ON db.* TO 'ro'@'%' WITH GRANT OPTION",
            "GRANT `read_role` TO 'ro'@'%'",
            "not a grant row",
        ] {
            assert!(parse_readonly_grants(&[row(bad)]).is_err(), "应拒绝: {bad}");
        }
        assert!(parse_readonly_grants(&[]).is_err(), "空结果不能当作只读");
        assert!(parse_readonly_grants(&[vec!["".into()]]).is_err());
        // 多条授权合并检查：任意一条有写权限都拒绝。
        assert!(parse_readonly_grants(&[
            row("GRANT USAGE ON *.* TO 'ro'@'%'"),
            row("GRANT SELECT ON db.* TO 'ro'@'%'"),
            row("GRANT DROP ON db.* TO 'ro'@'%'"),
        ])
        .is_err());
    }

    /// DATA-02：API Key 生命周期审计——同一事务记录元数据、只管理员可读、不落明文/哈希。
    #[tokio::test]
    async fn api_key_lifecycle_is_audited_without_secrets() {
        let _serial = serial().lock().await;
        let env = TestEnv::new(true).await;
        let st = &env.st;
        let (_admin_id, admin_token) = add_session_user(st, "audit_admin", "admin").await;
        let (_editor_id, editor_token) = add_session_user(st, "audit_editor", "editor").await;
        let admin_cookie = cookie(&admin_token);
        let editor_cookie = cookie(&editor_token);
        let admin_h = [("cookie", admin_cookie.as_str())];
        let editor_h = [("cookie", editor_cookie.as_str())];

        let body =
            r#"{"name":"audit-key","apis":"open:a","per_minute":60,"qps":0,"quota_per_day":0}"#;
        let (s, created) = http(st, "POST", "/api/keys", &admin_h, Some(body)).await;
        assert_eq!(s, StatusCode::OK, "create: {created}");
        let created_json = parse_json(&created);
        let full = created_json["key"].as_str().unwrap().to_string();
        let prefix = created_json["prefix"].as_str().unwrap().to_string();
        assert!(full.starts_with("d2x_"));
        let id: i64 = sqlx::query_scalar("SELECT id FROM api_key WHERE name = 'audit-key'")
            .fetch_one(&st.db)
            .await
            .unwrap();
        let hash: String = sqlx::query_scalar("SELECT hash FROM api_key WHERE id = ?")
            .bind(id)
            .fetch_one(&st.db)
            .await
            .unwrap();

        // 停用 → 启用 → 改 allowed apis → 删除，覆盖五类操作。
        for (method, uri, payload, expect) in [
            (
                "PUT",
                format!("/api/keys/{id}"),
                r#"{"enabled":false}"#,
                StatusCode::OK,
            ),
            (
                "PUT",
                format!("/api/keys/{id}"),
                r#"{"enabled":true}"#,
                StatusCode::OK,
            ),
            (
                "PUT",
                format!("/api/keys/{id}"),
                r#"{"apis":"open:a,open:b","per_minute":120,"qps":5.5,"quota_per_day":1000,"expires_at":"2030-01-01T00:00:00Z"}"#,
                StatusCode::OK,
            ),
            ("DELETE", format!("/api/keys/{id}"), "", StatusCode::OK),
        ] {
            let b = if payload.is_empty() {
                None
            } else {
                Some(payload)
            };
            let (s, resp) = http(st, method, &uri, &admin_h, b).await;
            assert_eq!(s, expect, "{method} {uri}: {resp}");
        }
        // 再次删除不存在 key：幂等成功，但不新增审计。
        let (s, _) = http(st, "DELETE", &format!("/api/keys/{id}"), &admin_h, None).await;
        assert_eq!(s, StatusCode::OK);

        // 非管理员读取审计：403（不能靠审计接口旁路看别人的 Key 元数据）。
        let (s, resp) = http(st, "GET", "/api/keys/audit", &editor_h, None).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "editor 读取审计: {resp}");
        // 未登录：401。
        let (s, _) = http(st, "GET", "/api/keys/audit", &[], None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);

        let (s, audit_body) = http(st, "GET", "/api/keys/audit?limit=50", &admin_h, None).await;
        assert_eq!(s, StatusCode::OK, "audit: {audit_body}");
        let items = parse_json(&audit_body)["items"].as_array().unwrap().clone();
        let ops: Vec<&str> = items
            .iter()
            .map(|i| i["operation"].as_str().unwrap())
            .collect();
        assert_eq!(
            ops,
            vec!["delete", "update", "enable", "disable", "create"],
            "{audit_body}"
        );
        for i in &items {
            assert_eq!(i["actor"].as_str(), Some("audit_admin"), "{i}");
            assert_eq!(i["key_id"].as_i64(), Some(id), "{i}");
            assert_eq!(i["key_name"].as_str(), Some("audit-key"), "{i}");
        }
        let create = &items[4];
        assert!(create["old_scope"].is_null(), "{create}");
        assert_eq!(create["new_scope"].as_str(), Some("open:a"), "{create}");
        assert!(create["old_enabled"].is_null(), "{create}");
        assert_eq!(create["new_enabled"].as_bool(), Some(true), "{create}");
        let disable = &items[3];
        assert_eq!(disable["old_scope"].as_str(), Some("open:a"), "{disable}");
        assert_eq!(disable["new_scope"].as_str(), Some("open:a"), "{disable}");
        assert_eq!(disable["old_enabled"].as_bool(), Some(true), "{disable}");
        assert_eq!(disable["new_enabled"].as_bool(), Some(false), "{disable}");
        let update = &items[1];
        assert_eq!(update["old_scope"].as_str(), Some("open:a"), "{update}");
        assert_eq!(
            update["new_scope"].as_str(),
            Some("open:a,open:b"),
            "{update}"
        );
        assert_eq!(update["old_enabled"].as_bool(), Some(true), "{update}");
        assert_eq!(update["new_enabled"].as_bool(), Some(true), "{update}");
        // 第二轮复审：审计必须能还原配额、限速、有效期等所有可改元数据（而不只是 scope/enabled）。
        let old_meta = &update["old_meta"];
        assert_eq!(old_meta["name"].as_str(), Some("audit-key"), "{update}");
        assert_eq!(old_meta["apis"].as_str(), Some("open:a"), "{update}");
        assert_eq!(old_meta["per_minute"].as_i64(), Some(60), "{update}");
        assert_eq!(old_meta["qps"].as_f64(), Some(0.0), "{update}");
        assert_eq!(old_meta["quota_per_day"].as_i64(), Some(0), "{update}");
        assert!(old_meta["expires_at"].is_null(), "{update}");
        let new_meta = &update["new_meta"];
        assert_eq!(new_meta["name"].as_str(), Some("audit-key"), "{update}");
        assert_eq!(new_meta["apis"].as_str(), Some("open:a,open:b"), "{update}");
        assert_eq!(new_meta["per_minute"].as_i64(), Some(120), "{update}");
        assert_eq!(new_meta["qps"].as_f64(), Some(5.5), "{update}");
        assert_eq!(new_meta["quota_per_day"].as_i64(), Some(1000), "{update}");
        assert_eq!(
            new_meta["expires_at"].as_str(),
            Some("2030-01-01T00:00:00Z"),
            "{update}"
        );
        assert_eq!(new_meta["enabled"].as_bool(), Some(true), "{update}");
        assert!(create["old_meta"].is_null(), "{create}");
        assert_eq!(
            create["new_meta"]["per_minute"].as_i64(),
            Some(60),
            "{create}"
        );
        let delete = &items[0];
        assert!(delete["new_meta"].is_null(), "{delete}");
        assert_eq!(
            delete["old_scope"].as_str(),
            Some("open:a,open:b"),
            "{delete}"
        );
        assert!(delete["new_scope"].is_null(), "{delete}");
        assert_eq!(delete["old_enabled"].as_bool(), Some(true), "{delete}");
        assert!(delete["new_enabled"].is_null(), "{delete}");

        // 审计响应与数据库行都不得含明文 key、前缀或哈希。
        assert!(!audit_body.contains(&full), "审计泄漏明文 key");
        assert!(!audit_body.contains(&prefix), "审计泄漏前缀");
        assert!(!audit_body.contains(&hash), "审计泄漏哈希");
        let rows = sqlx::query(
            "SELECT key_name, old_scope, new_scope, actor, operation, old_meta, new_meta \
             FROM api_key_audit ORDER BY id",
        )
        .fetch_all(&st.db)
        .await
        .unwrap();
        assert_eq!(rows.len(), 5);
        for r in &rows {
            let joined = format!(
                "{}|{}|{}|{}|{}|{}|{}",
                r.get::<Option<String>, _>("key_name").unwrap_or_default(),
                r.get::<Option<String>, _>("old_scope").unwrap_or_default(),
                r.get::<Option<String>, _>("new_scope").unwrap_or_default(),
                r.get::<String, _>("actor"),
                r.get::<String, _>("operation"),
                r.get::<Option<String>, _>("old_meta").unwrap_or_default(),
                r.get::<Option<String>, _>("new_meta").unwrap_or_default(),
            );
            assert!(
                !joined.contains(&full) && !joined.contains(&hash),
                "审计行泄漏密钥材料: {joined}"
            );
        }
        // key_id 过滤只返回该 key 的记录；limit 被夹在 1..500。
        let (s, filtered) = http(
            st,
            "GET",
            &format!("/api/keys/audit?key_id={id}&limit=2"),
            &admin_h,
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{filtered}");
        assert_eq!(parse_json(&filtered)["items"].as_array().unwrap().len(), 2);
        // 非法 key_id 不再静默当作「无过滤」返回全部审计，而是明确 400。
        let (s, bad) = http(st, "GET", "/api/keys/audit?key_id=abc", &admin_h, None).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{bad}");
        assert!(bad.contains("key_id"), "{bad}");

        env.cleanup();
    }

    // ———————————————— P1-05 / P1-06 / P2-01 / P2-02 集中整改回归 ————————————————

    /// 插入一条只读连接；只读口令走与生产一致的 `crypto::encrypt` 加密存储。
    async fn insert_ro_conn(
        st: &AppState,
        name: &str,
        kind: &str,
        port: u16,
        ro_user: &str,
        ro_pass: &str,
        data_readonly: bool,
    ) -> i64 {
        let ts = now_iso();
        let ro_enc = crate::crypto::encrypt(ro_pass).unwrap();
        sqlx::query(
            "INSERT INTO conn (name, kind, host, port, username, password, created_at, updated_at, \
             data_readonly, data_ro_username, data_ro_password) \
             VALUES (?, ?, '127.0.0.1', ?, 'main_user', 'main-secret', ?, ?, ?, ?, ?)",
        )
        .bind(name)
        .bind(kind)
        .bind(port as i64)
        .bind(&ts)
        .bind(&ts)
        .bind(if data_readonly { 1i64 } else { 0i64 })
        .bind(ro_user)
        .bind(&ro_enc)
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid()
    }

    /// 插入一条 Data API 定义（参数为空；其余字段显式给，便于测超时/缓存/方法/启用）。
    #[allow(clippy::too_many_arguments)]
    async fn insert_api_ex(
        st: &AppState,
        name: &str,
        sql: &str,
        conn_id: i64,
        timeout_secs: i64,
        cache_secs: i64,
        enabled: bool,
        method: &str,
    ) -> i64 {
        let ts = now_iso();
        sqlx::query(
            "INSERT INTO data_api (name, title, sql, params, method, columns, conn_id, max_rows, \
             timeout_secs, cache_secs, enabled, created_at, updated_at) \
             VALUES (?, ?, ?, '[]', ?, '[]', ?, 100, ?, ?, ?, ?, ?)",
        )
        .bind(name)
        .bind(name)
        .bind(sql)
        .bind(method)
        .bind(conn_id)
        .bind(timeout_secs)
        .bind(cache_secs)
        .bind(if enabled { 1i64 } else { 0i64 })
        .bind(&ts)
        .bind(&ts)
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid()
    }

    async fn audit_rows(st: &AppState) -> Vec<(String, String, i64, String)> {
        sqlx::query(
            "SELECT api, key_name, status, COALESCE(error, '') AS error FROM api_call ORDER BY id",
        )
        .fetch_all(&st.db)
        .await
        .unwrap()
        .iter()
        .map(|r| {
            (
                r.get::<String, _>("api"),
                r.get::<String, _>("key_name"),
                r.get::<i64, _>("status"),
                r.get::<String, _>("error"),
            )
        })
        .collect()
    }

    fn valid_ro_grants() -> Vec<Vec<String>> {
        vec![vec!["GRANT SELECT ON `db`.* TO 'ro_reader'@'%'".to_string()]]
    }

    #[tokio::test]
    async fn p1_06_json_escaped_len_matches_serde_json() {
        let _serial = serial().lock().await;
        for s in [
            "",
            "hello",
            "a\"b",
            "a\\b",
            "line\nbreak",
            "tab\there",
            "ctrl\u{1}",
            "back\u{8}",
            "form\u{c}",
            "中文",
            "emoji😀",
            "\u{7f}",
            "mix \"\\\n\u{1}\u{1f} 中文 😀",
        ] {
            let ser = serde_json::to_string(s).unwrap();
            assert_eq!(
                json_escaped_len(s),
                ser.len() - 2,
                "string={s:?} serde={ser}"
            );
        }
    }

    #[tokio::test]
    async fn p1_06_result_budget_enforces_columns_field_rows_and_response() {
        let _serial = serial().lock().await;
        // 1) 列数上限在构造预算时（任何行读取前）就生效。
        let cols5: Vec<String> = (0..5).map(|i| format!("c{i}")).collect();
        let limits = ResultLimits {
            max_columns: 3,
            max_field_bytes: 8,
            max_response_bytes: 1 << 20,
        };
        let e = ResultBudget::new(limits, 100, &cols5).unwrap_err();
        assert_eq!(e.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(e.message.contains("列数上限"), "{}", e.message);

        // 2) 单字段上限：原始 Bytes 在转成 String 之前就按字节长度拒绝（大 LOB 不复制）。
        let cols = vec!["blob".to_string()];
        let limits = ResultLimits {
            max_columns: 128,
            max_field_bytes: 8,
            max_response_bytes: 1 << 20,
        };
        let mut b = ResultBudget::new(limits, 100, &cols).unwrap();
        let big = mysql_async::Value::Bytes(vec![b'x'; 9]);
        let e = b.accept_row(&cols, 1, |_| Some(&big)).unwrap_err();
        assert_eq!(e.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(
            e.message.contains("单字段上限") && e.message.contains("`blob`"),
            "{}",
            e.message
        );
        assert!(e.message.contains("第 1 行"), "{}", e.message);
        assert_eq!(b.rows, 0);
        // 转换后的文本长度也要检查：9 字节 > 8 被拒，正好 8 字节接受。
        let num = mysql_async::Value::Bytes(b"123456789".to_vec());
        let e = b.accept_row(&cols, 1, |_| Some(&num)).unwrap_err();
        assert!(e.message.contains("单字段上限"), "{}", e.message);
        let okv = mysql_async::Value::Bytes(b"12345678".to_vec());
        let row = b.accept_row(&cols, 1, |_| Some(&okv)).unwrap().unwrap();
        assert_eq!(row, vec!["12345678".to_string()]);
        assert_eq!(b.rows, 1);

        // 3) 行数到达 max_rows 后不再接受（Ok(None)，由调用方标 truncated），且不读取字段。
        let limits1 = ResultLimits {
            max_columns: 128,
            max_field_bytes: 64,
            max_response_bytes: 1 << 20,
        };
        let mut b1 = ResultBudget::new(limits1, 1, &cols).unwrap();
        let v = mysql_async::Value::Bytes(b"ok".to_vec());
        assert!(b1.accept_row(&cols, 1, |_| Some(&v)).unwrap().is_some());
        assert!(b1
            .accept_row(&cols, 2, |_| panic!("超过 max_rows 后不应转换字段"))
            .unwrap()
            .is_none());
        assert_eq!(b1.rows, 1);

        // 4) 总响应预算：envelope + columns 已占 1031 字节；再放一个 70 字节无转义字段
        //    （row_used = 2 + 70 + 2 = 74）→ 1105 > 1100 被拒；空结果本身的 1031 能放下。
        let cols1 = vec!["a".to_string()];
        let too_small = ResultLimits {
            max_columns: 128,
            max_field_bytes: 1024,
            max_response_bytes: 1000,
        };
        let e = ResultBudget::new(too_small, 100, &cols1).unwrap_err();
        assert!(e.message.contains("单次响应上限"), "{}", e.message);
        let limits2 = ResultLimits {
            max_columns: 128,
            max_field_bytes: 1024,
            max_response_bytes: 1100,
        };
        let mut b2 = ResultBudget::new(limits2, 100, &cols1).unwrap();
        let v70 = mysql_async::Value::Bytes(vec![b'a'; 70]);
        let e = b2.accept_row(&cols1, 1, |_| Some(&v70)).unwrap_err();
        assert_eq!(e.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(e.message.contains("单次响应上限"), "{}", e.message);
        assert_eq!(b2.rows, 0, "超预算的行不能计入结果");
        let v20 = mysql_async::Value::Bytes(vec![b'a'; 20]);
        let row2 = b2.accept_row(&cols1, 1, |_| Some(&v20)).unwrap().unwrap();
        assert_eq!(row2, vec!["a".repeat(20)]);
        assert_eq!(b2.rows, 1);
    }

    #[tokio::test]
    async fn p1_06_cache_evicts_lru_unexpired_and_enforces_entry_and_byte_limits() {
        let _serial = serial().lock().await;
        // 1) 条目数上限 + LRU：k1 被访问后，最久未使用的是 k2（未过期），必须淘汰它。
        let policy = CachePolicy {
            max_entries: 3,
            max_total_bytes: 2000,
            max_entry_bytes: 1024,
        };
        let mut c = ResultCache::new(policy);
        let val = |s: &str| json!({"data": [[s]]});
        assert_eq!(
            c.put("k1".into(), Duration::from_secs(60), val("one"), None),
            CachePut::Stored
        );
        assert_eq!(
            c.put("k2".into(), Duration::from_secs(60), val("two"), None),
            CachePut::Stored
        );
        assert_eq!(
            c.put("k3".into(), Duration::from_secs(60), val("three"), None),
            CachePut::Stored
        );
        assert!(c.get("k1").is_some());
        assert_eq!(
            c.put("k4".into(), Duration::from_secs(60), val("four"), None),
            CachePut::Stored
        );
        assert_eq!(c.entries.len(), 3, "不得超过 max_entries");
        assert!(!c.entries.contains_key("k2"), "最久未使用的 k2 应被淘汰");
        assert!(c.entries.contains_key("k1"), "刚被访问的 k1 不应被淘汰");
        assert!(c.entries.contains_key("k3"));
        assert!(c.entries.contains_key("k4"));
        assert_eq!(c.counters.evictions, 1, "应淘汰一个未过期条目");
        assert_eq!(c.counters.expired, 0, "没有条目过期");
        assert_eq!(
            c.total_bytes,
            c.entries.values().map(|e| e.bytes).sum::<usize>(),
            "total_bytes 必须与条目字节之和一致"
        );
        let st = c.stats();
        for key in [
            "entries",
            "bytes",
            "max_entries",
            "max_total_bytes",
            "max_entry_bytes",
            "hits",
            "misses",
            "evictions",
            "oversize_skips",
            "expired",
            "stores",
        ] {
            assert!(st[key].is_number(), "stats.{key} 应是数字: {st}");
        }
        assert_eq!(st["entries"], json!(3));
        assert_eq!(st["evictions"], json!(1));
        assert_eq!(st["hits"], json!(1));
        assert_eq!(st["stores"], json!(4));

        // 2) 总字节上限：即使条目数远未到上限，也要按 LRU 淘汰到放得下，且永不超 max_total_bytes。
        let policy = CachePolicy {
            max_entries: 100,
            max_total_bytes: 900,
            max_entry_bytes: 600,
        };
        let big_val = |tag: &str| json!({"tag": tag, "pad": "x".repeat(300)});
        let mut c = ResultCache::new(policy);
        for k in ["a1", "a2", "a3", "a4", "a5"] {
            let _ = c.put(k.into(), Duration::from_secs(60), big_val(k), None);
            assert!(
                c.total_bytes <= policy.max_total_bytes,
                "写入 {k} 后 total_bytes={} 超上限",
                c.total_bytes
            );
            assert!(c.entries.len() <= policy.max_entries);
            assert_eq!(
                c.total_bytes,
                c.entries.values().map(|e| e.bytes).sum::<usize>()
            );
        }
        assert!(
            c.counters.evictions >= 1,
            "字节上限应触发淘汰: {:?}",
            c.counters
        );
        assert!(
            c.entries.len() <= 3,
            "900 字节预算最多放 3 条 ~312B 条目: {}",
            c.entries.len()
        );
        assert!(c.entries.contains_key("a5"), "最新写入的 a5 应在");
        assert!(!c.entries.contains_key("a1"), "最旧的 a1 应已被淘汰");

        // 3) 单条超 max_entry_bytes：不缓存，只计 oversize_skips，不占条目/字节。
        let policy = CachePolicy {
            max_entries: 10,
            max_total_bytes: 1000,
            max_entry_bytes: 200,
        };
        let mut c = ResultCache::new(policy);
        let huge = json!({"pad": "x".repeat(300)});
        assert_eq!(
            c.put("huge".into(), Duration::from_secs(60), huge, None),
            CachePut::SkippedOversize
        );
        assert!(c.entries.is_empty());
        assert_eq!(c.total_bytes, 0);
        assert_eq!(c.counters.oversize_skips, 1);
        assert_eq!(c.counters.stores, 0);

        // 4) 过期条目在写入前清理，计 expired 而不是 evictions（即使 max_entries=1）。
        let policy = CachePolicy {
            max_entries: 1,
            max_total_bytes: 1000,
            max_entry_bytes: 500,
        };
        let mut c = ResultCache::new(policy);
        assert_eq!(
            c.put("e1".into(), Duration::from_millis(1), val("old"), None),
            CachePut::Stored
        );
        std::thread::sleep(Duration::from_millis(20));
        assert_eq!(
            c.put("e2".into(), Duration::from_secs(60), val("new"), None),
            CachePut::Stored
        );
        assert_eq!(c.entries.len(), 1);
        assert!(c.entries.contains_key("e2"));
        assert_eq!(c.counters.expired, 1, "过期条目应计 expired");
        assert_eq!(c.counters.evictions, 0, "过期清理不是淘汰未过期条目");

        // 5) 写前决策：TTL<=0 不缓存；超单条/超总量判 SkippedOversize；边界值可存。
        let policy = CachePolicy {
            max_entries: 2,
            max_total_bytes: 100,
            max_entry_bytes: 60,
        };
        assert_eq!(cache_decision(0, 10, 10, policy), CacheDecision::Disabled);
        assert_eq!(cache_decision(-5, 10, 10, policy), CacheDecision::Disabled);
        assert_eq!(cache_decision(10, 10, 50, policy), CacheDecision::Store);
        assert_eq!(cache_decision(10, 10, 10, policy), CacheDecision::Store);
        assert_eq!(
            cache_decision(10, 10, 51, policy),
            CacheDecision::SkippedOversize
        );
        assert_eq!(
            cache_decision(10, 90, 11, policy),
            CacheDecision::SkippedOversize
        );
        assert_eq!(
            cache_decision(10, 1, 100, policy),
            CacheDecision::SkippedOversize
        );
    }

    #[tokio::test]
    async fn p1_06_concurrent_cache_writers_never_exceed_limits() {
        let _serial = serial().lock().await;
        let policy = CachePolicy {
            max_entries: 16,
            max_total_bytes: 4096,
            max_entry_bytes: 1024,
        };
        let cache = Arc::new(Mutex::new(ResultCache::new(policy)));
        let mut handles = Vec::new();
        for t in 0..8 {
            let cache = Arc::clone(&cache);
            handles.push(std::thread::spawn(move || {
                for i in 0..100 {
                    let key = format!("t{t}-k{i}");
                    let pad = "x".repeat(40 + (i * 37) % 220);
                    let v = json!({"t": t, "i": i, "pad": pad});
                    let mut c = cache.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = c.put(key.clone(), Duration::from_secs(60), v, None);
                    if i % 7 == 0 {
                        let _ = c.get(&key);
                    }
                    assert!(c.entries.len() <= policy.max_entries);
                    assert!(c.total_bytes <= policy.max_total_bytes);
                    assert_eq!(
                        c.total_bytes,
                        c.entries.values().map(|e| e.bytes).sum::<usize>()
                    );
                }
            }));
        }
        for h in handles {
            h.join().expect("并发写缓存线程不应 panic");
        }
        let c = cache.lock().unwrap_or_else(|e| e.into_inner());
        assert!(c.entries.len() <= policy.max_entries);
        assert!(c.total_bytes <= policy.max_total_bytes);
        assert_eq!(
            c.total_bytes,
            c.entries.values().map(|e| e.bytes).sum::<usize>()
        );
        assert_eq!(c.counters.stores, 800, "所有小值都应被接受（之后被淘汰）");
        assert_eq!(c.counters.oversize_skips, 0);
        assert!(c.counters.evictions >= 800 - policy.max_entries as u64);
    }

    /// P1-05：显式连接的 kind 校验 + 默认连接选择：都只读 `conn` 一次并用同一行构造 ConnCfg。
    #[tokio::test]
    async fn p1_05_connection_snapshot_rejects_hana_and_uses_verified_row_only() {
        let _serial = serial().lock().await;
        test_hooks::reset();
        let env = TestEnv::new(true).await;
        let _ = crate::crypto::init(env.db_path.to_str().unwrap());
        let st = &env.st;

        // 显式连接指向 HANA：明确 400 拒绝，不尝试连库。
        let hana = insert_ro_conn(st, "hana-ro", "hana", 39015, "ro_h", "ro-h-secret", true).await;
        let d_hana = ApiDef {
            conn_id: hana,
            ..cache_test_api()
        };
        let e = resolve_conn_for(st, &d_hana)
            .await
            .expect_err("HANA 必须被拒绝");
        assert_eq!(e.status, StatusCode::BAD_REQUEST, "{}", e.message);
        assert!(
            e.message.contains("不支持 Data API") && e.message.contains("hana"),
            "拒绝原因应说清 kind 不受支持: {}",
            e.message
        );

        // 默认连接选择（conn_id=0）：一条 SQL 排序选出「只读凭据齐全的 Doris」。
        // hana 的 id 更小；若默认选择不过滤 kind 或不优先只读齐全，就会选错。
        let not_ro =
            insert_ro_conn(st, "doris-not-ro", "doris", 19011, "ro_x", "ro-x", false).await;
        let no_creds = insert_ro_conn(st, "doris-no-creds", "doris", 19013, "", "", true).await;
        let doris_ro = insert_ro_conn(
            st,
            "doris-ro",
            "doris",
            19012,
            "ro_reader",
            "ro-secret",
            true,
        )
        .await;
        let d_default = ApiDef {
            conn_id: 0,
            ..cache_test_api()
        };
        let cfg = resolve_conn_for(st, &d_default)
            .await
            .expect("默认应选中只读凭据齐全的 Doris");
        assert_eq!(cfg.id, doris_ro, "默认连接应跳过 HANA 与只读不完整的 Doris");
        assert_eq!(cfg.cfg.kind, "doris");
        assert_eq!(cfg.cfg.host, "127.0.0.1");
        assert_eq!(cfg.cfg.port, 19012, "端口必须来自被验证的同一行快照");
        assert_eq!(
            cfg.cfg.username, "ro_reader",
            "必须使用专属只读账号，而不是主账号"
        );
        assert_eq!(cfg.cfg.password, "ro-secret", "只读口令必须是解密后的明文");
        assert_ne!(cfg.cfg.username, "main_user");
        // 密文只读口令不得被当作明文口令使用。
        assert!(!cfg.cfg.password.contains("enc:v1") && cfg.cfg.password != "ro-x");

        // 显式连接：未勾选只读开关 / 勾了但没配凭据，都必须 fail-closed。
        let d_not_ro = ApiDef {
            conn_id: not_ro,
            ..cache_test_api()
        };
        let e = resolve_conn_for(st, &d_not_ro)
            .await
            .expect_err("data_readonly=0 必须拒绝");
        assert_eq!(e.status, StatusCode::BAD_REQUEST, "{}", e.message);
        assert!(
            e.message.contains("未标记为「Data API 只读连接」"),
            "{}",
            e.message
        );
        assert!(
            !e.message.contains("main-secret"),
            "不得泄漏主账号口令: {}",
            e.message
        );
        let d_no_creds = ApiDef {
            conn_id: no_creds,
            ..cache_test_api()
        };
        let e = resolve_conn_for(st, &d_no_creds)
            .await
            .expect_err("缺只读凭据必须拒绝");
        assert_eq!(e.status, StatusCode::BAD_REQUEST, "{}", e.message);
        assert!(e.message.contains("没有配置专属只读账号"), "{}", e.message);

        // 默认连接没有任何可用 Doris 时：400，不误选 HANA。
        let env2 = TestEnv::new(true).await;
        let _ = crate::crypto::init(env2.db_path.to_str().unwrap());
        let st2 = &env2.st;
        insert_ro_conn(st2, "only-hana", "hana", 39016, "ro_h", "ro-h-secret", true).await;
        let e = resolve_conn_for(
            st2,
            &ApiDef {
                conn_id: 0,
                ..cache_test_api()
            },
        )
        .await
        .expect_err("没有 Doris 连接时必须拒绝");
        assert_eq!(e.status, StatusCode::BAD_REQUEST, "{}", e.message);
        assert!(e.message.contains("没有 Doris 连接"), "{}", e.message);

        test_hooks::reset();
        env.cleanup();
        env2.cleanup();
    }

    /// P1-05 快照语义（HTTP 级）：连接验证通过后管理员改了连接配置，
    /// 本次请求仍用「验证时那一行」构造的 ConnCfg；下一次请求才用新配置。
    #[tokio::test]
    async fn p1_05_request_snapshot_is_stable_and_next_request_uses_new_config() {
        let _serial = serial().lock().await;
        test_hooks::reset();
        let env = TestEnv::new(true).await;
        let _ = crate::crypto::init(env.db_path.to_str().unwrap());
        let st = &env.st;
        let conn_id = insert_ro_conn(
            st,
            "snap-doris",
            "doris",
            19001,
            "ro_reader",
            "ro-secret",
            true,
        )
        .await;
        insert_api_ex(st, "snap_api", "select 1 as x", conn_id, 5, 0, true, "GET").await;
        let (_, key) = insert_api_key(st, "snap-key", "snap_api").await;
        let auth = format!("Bearer {key}");

        test_hooks::set_grants(19001, test_hooks::MockGrants::Rows(valid_ro_grants()));
        test_hooks::set_query(
            19001,
            test_hooks::MockQuery::Rows(vec!["x".into()], vec![vec!["OLD-SNAPSHOT".into()]], false),
        );
        // 验证通过后、执行用户 SQL 前，用另一条 SQLite 连接把连接改成 19002 + 新只读口令。
        let db_path = env.db_path.clone();
        let new_enc = crate::crypto::encrypt("new-secret").unwrap();
        test_hooks::set_after_verify(move || {
            let db_path = db_path.clone();
            let new_enc = new_enc.clone();
            async move {
                let pool = sqlx::SqlitePool::connect_with(
                    sqlx::sqlite::SqliteConnectOptions::new().filename(&db_path),
                )
                .await
                .unwrap();
                sqlx::query(
                    "UPDATE conn SET port = 19002, data_ro_password = ? WHERE name = 'snap-doris'",
                )
                .bind(&new_enc)
                .execute(&pool)
                .await
                .unwrap();
                pool.close().await;
            }
        });

        let (s1, b1) = http(
            st,
            "GET",
            "/open/snap_api",
            &[("authorization", auth.as_str())],
            None,
        )
        .await;
        assert_eq!(s1, StatusCode::OK, "{b1}");
        let j1 = parse_json(&b1);
        assert_eq!(j1["data"][0][0], "OLD-SNAPSHOT", "{b1}");
        assert_eq!(
            test_hooks::targets(),
            vec![19001],
            "本次请求必须用「连接验证时」那份快照（19001），不能验证后再 load_cfg"
        );

        // 第二次请求：新配置（19002 / 新口令）生效。
        test_hooks::set_grants(19002, test_hooks::MockGrants::Rows(valid_ro_grants()));
        test_hooks::set_query(
            19002,
            test_hooks::MockQuery::Rows(vec!["x".into()], vec![vec!["NEW-SNAPSHOT".into()]], false),
        );
        let (s2, b2) = http(
            st,
            "GET",
            "/open/snap_api",
            &[("authorization", auth.as_str())],
            None,
        )
        .await;
        assert_eq!(s2, StatusCode::OK, "{b2}");
        let j2 = parse_json(&b2);
        assert_eq!(j2["data"][0][0], "NEW-SNAPSHOT", "{b2}");
        assert_eq!(
            test_hooks::targets(),
            vec![19001, 19002],
            "下一次请求必须读取并使用新配置"
        );

        test_hooks::reset();
        env.cleanup();
    }

    /// P1-06 + P2-01 观测兼容：`/api/dataapis/calls` 增加 `cache` 统计对象；非管理员仍 403。
    #[tokio::test]
    async fn p1_06_cache_stats_are_exposed_on_admin_calls_endpoint() {
        let _serial = serial().lock().await;
        test_hooks::reset();
        let env = TestEnv::new(true).await;
        let _ = crate::crypto::init(env.db_path.to_str().unwrap());
        let st = &env.st;
        let conn_id = insert_ro_conn(
            st,
            "stat-doris",
            "doris",
            19141,
            "ro_reader",
            "ro-secret",
            true,
        )
        .await;
        insert_api_ex(st, "stat_api", "select 1 as x", conn_id, 5, 60, true, "GET").await;
        let (_, key) = insert_api_key(st, "stat-key", "stat_api").await;
        let auth = format!("Bearer {key}");
        test_hooks::set_grants(19141, test_hooks::MockGrants::Rows(valid_ro_grants()));
        test_hooks::set_query(
            19141,
            test_hooks::MockQuery::Rows(vec!["x".into()], vec![vec!["STAT-OK".into()]], false),
        );
        let before = cache_stats();

        let (s, b) = http(
            st,
            "GET",
            "/open/stat_api",
            &[("authorization", auth.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        let (s, b2) = http(
            st,
            "GET",
            "/open/stat_api",
            &[("authorization", auth.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{b2}");
        assert_eq!(parse_json(&b2)["cache"], "hit", "{b2}");

        let (_, admin_tok) = add_session_user(st, "cache-admin", "admin").await;
        let admin_cookie = cookie(&admin_tok);
        let admin_h = [("cookie", admin_cookie.as_str())];
        let (s, b) = http(st, "GET", "/api/dataapis/calls", &admin_h, None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        let j = parse_json(&b);
        let c = &j["cache"];
        for k in [
            "entries",
            "bytes",
            "max_entries",
            "max_total_bytes",
            "max_entry_bytes",
            "hits",
            "misses",
            "evictions",
            "oversize_skips",
            "expired",
            "stores",
        ] {
            assert!(c[k].is_number(), "calls.cache.{k} 应存在且为数字: {b}");
        }
        assert_eq!(c["max_entries"], json!(cache_policy().max_entries));
        assert_eq!(c["max_entry_bytes"], json!(cache_policy().max_entry_bytes));
        assert_eq!(c["max_total_bytes"], json!(cache_policy().max_total_bytes));
        assert!(c["hits"].as_u64().unwrap() > before["hits"].as_u64().unwrap());
        assert!(c["stores"].as_u64().unwrap() > before["stores"].as_u64().unwrap());
        assert!(c["entries"].as_u64().unwrap() >= 1);

        // 非管理员（viewer）仍然看不到调用审计/缓存观测。
        let (_, viewer_tok) = add_session_user(st, "cache-viewer", "viewer").await;
        let viewer_cookie = cookie(&viewer_tok);
        let viewer_h = [("cookie", viewer_cookie.as_str())];
        let (s, b) = http(st, "GET", "/api/dataapis/calls", &viewer_h, None).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "viewer 不得查看 calls: {b}");

        test_hooks::reset();
        env.cleanup();
    }

    /// P2-01：SHOW GRANTS 与用户 SQL 共用一个 deadline；超时 504，连接/DB 故障 5xx，且 fail-closed。
    #[tokio::test]
    async fn p2_01_grants_and_user_sql_share_deadline_and_failures_are_fail_closed() {
        let _serial = serial().lock().await;
        test_hooks::reset();
        let env = TestEnv::new(true).await;
        let _ = crate::crypto::init(env.db_path.to_str().unwrap());
        let st = &env.st;
        let conn_id = insert_ro_conn(
            st,
            "dl-grants-doris",
            "doris",
            19101,
            "ro_reader",
            "ro-secret",
            true,
        )
        .await;
        insert_api_ex(st, "dl_grants", "select 1 as x", conn_id, 1, 0, true, "GET").await;
        let (_, key) = insert_api_key(st, "dl-key", "dl_grants,dl_query").await;
        let auth = format!("Bearer {key}");

        // 1) SHOW GRANTS 卡住：整体 1s 超时 → 504，且根本不会去执行用户 SQL。
        test_hooks::set_grants(
            19101,
            test_hooks::MockGrants::Sleep(Duration::from_millis(3000)),
        );
        let t = Instant::now();
        let (s, b) = http(
            st,
            "GET",
            "/open/dl_grants",
            &[("authorization", auth.as_str())],
            None,
        )
        .await;
        let elapsed = t.elapsed();
        assert_eq!(s, StatusCode::GATEWAY_TIMEOUT, "{b}");
        assert!(b.contains("SHOW GRANTS") && b.contains("超时"), "{b}");
        assert!(
            elapsed < Duration::from_millis(1600),
            "SHOW GRANTS 阶段必须按 deadline 截断，实际 {elapsed:?}"
        );
        assert!(
            test_hooks::targets().is_empty(),
            "权限校验超时后不得再执行用户 SQL"
        );
        let rows = audit_rows(st).await;
        let last = rows.last().expect("超时也要写审计");
        assert_eq!((last.0.as_str(), last.2), ("dl_grants", 504), "{:?}", last);

        // 2) 统一 deadline：SHOW GRANTS 花 700ms 后，用户 SQL 只剩余 ~300ms —— 不能各拿 1s。
        let conn2 = insert_ro_conn(
            st,
            "dl-shared-doris",
            "doris",
            19102,
            "ro_reader",
            "ro-secret",
            true,
        )
        .await;
        insert_api_ex(st, "dl_query", "select 1 as x", conn2, 1, 0, true, "GET").await;
        test_hooks::set_grants(
            19102,
            test_hooks::MockGrants::Sleep(Duration::from_millis(700)),
        );
        test_hooks::set_query(
            19102,
            test_hooks::MockQuery::Sleep(Duration::from_millis(2000)),
        );
        let t = Instant::now();
        let (s, b) = http(
            st,
            "GET",
            "/open/dl_query",
            &[("authorization", auth.as_str())],
            None,
        )
        .await;
        let elapsed = t.elapsed();
        assert_eq!(s, StatusCode::GATEWAY_TIMEOUT, "{b}");
        assert!(
            b.contains("查询超过 1 秒") && b.contains("已放弃"),
            "用户 SQL 超时必须 504：{b}"
        );
        assert!(
            elapsed < Duration::from_millis(1600),
            "grants(700ms)+query 必须共享同一个 1s deadline，实际 {elapsed:?}"
        );
        assert_eq!(
            test_hooks::targets(),
            vec![19102],
            "SHOW GRANTS 通过后应真的执行用户 SQL"
        );
        let rows = audit_rows(st).await;
        let last = rows.last().expect("超时也要写审计");
        assert_eq!((last.0.as_str(), last.2), ("dl_query", 504), "{:?}", last);

        // 3) 失败 fail-closed：先放一个「若走缓存就会命中」的未过期旧结果哨兵，然后依次制造
        //    SHOW GRANTS 失败（502）、只读账号权限不足（403）、用户 SQL 失败（500）。
        //    三种情况都绝不能返回哨兵。
        let mut d = load_api(
            st,
            sqlx::query_scalar::<_, i64>("SELECT id FROM data_api WHERE name = 'dl_query'")
                .fetch_one(&st.db)
                .await
                .unwrap(),
        )
        .await
        .unwrap();
        d.cache_secs = 60;
        let p: Params = Params::new();
        // 用「验证成功时的 grants 指纹」算旧缓存 key，并写入旧结果；为了让真实请求在验证成功后
        // 命中它，先临时把 api 的 cache_secs 改成 60（与 cache_key 身份一致）。实际 DB 里也改。
        sqlx::query("UPDATE data_api SET cache_secs = 60 WHERE name = 'dl_query'")
            .execute(&st.db)
            .await
            .unwrap();
        let d_db = load_api(st, d.id).await.unwrap();
        let conn = resolve_conn_for(st, &d_db).await.unwrap();
        let grants_fp = grants_outcome("ro_reader", Ok(valid_ro_grants())).unwrap();
        let old_key = cache_key(&d_db, &p, conn.id, &conn.fingerprint, &grants_fp);
        cache_put(
            old_key.clone(),
            Duration::from_secs(3600),
            json!({"ok": true, "cached": false, "rows": 1, "data": [["STALE-LEAK"]]}),
        );
        assert!(cache_get(&old_key).is_some(), "旧缓存哨兵应已写入");

        test_hooks::set_grants(
            19102,
            test_hooks::MockGrants::Fail("connection refused".into()),
        );
        let (s, b) = http(
            st,
            "GET",
            "/open/dl_query",
            &[("authorization", auth.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::BAD_GATEWAY, "{b}");
        assert!(b.contains("SHOW GRANTS") && b.contains("无法确认"), "{b}");
        assert!(
            !b.contains("STALE-LEAK"),
            "SHOW GRANTS 失败必须 fail-closed，不得回退旧缓存：{b}"
        );

        test_hooks::set_grants(
            19102,
            test_hooks::MockGrants::Rows(vec![vec![
                "GRANT ALL PRIVILEGES ON *.* TO 'ro_reader'@'%'".to_string(),
            ]]),
        );
        let (s, b) = http(
            st,
            "GET",
            "/open/dl_query",
            &[("authorization", auth.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{b}");
        assert!(b.contains("权限校验失败"), "{b}");
        assert!(
            !b.contains("STALE-LEAK"),
            "权限不足必须 fail-closed，不得回退旧缓存：{b}"
        );

        // 用户 SQL 只有在缓存未命中时才会执行：先移除哨兵，才能走到「SQL 失败」分支；
        // 哨兵仍在时按 TTL 合法命中缓存属于既有语义，不是失败回退。
        let _ = cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .remove(&old_key);
        test_hooks::set_grants(19102, test_hooks::MockGrants::Rows(valid_ro_grants()));
        test_hooks::set_query(19102, test_hooks::MockQuery::Fail("db down".into()));
        let (s, b) = http(
            st,
            "GET",
            "/open/dl_query",
            &[("authorization", auth.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR, "{b}");
        assert!(b.contains("查询失败"), "{b}");
        assert!(
            !b.contains("STALE-LEAK"),
            "用户 SQL 失败必须 fail-closed，不得回退旧缓存：{b}"
        );

        // 清理哨兵后验证正常路径：首次存入、第二次命中。
        let _ = cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .remove(&old_key);
        test_hooks::set_query(
            19102,
            test_hooks::MockQuery::Rows(vec!["x".into()], vec![vec!["FRESH".into()]], false),
        );
        let (s, b1) = http(
            st,
            "GET",
            "/open/dl_query",
            &[("authorization", auth.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{b1}");
        let j1 = parse_json(&b1);
        assert_eq!(j1["cached"], false, "{b1}");
        assert_eq!(j1["cache"], "stored", "{b1}");
        assert_eq!(j1["data"][0][0], "FRESH", "{b1}");
        let (s, b2) = http(
            st,
            "GET",
            "/open/dl_query",
            &[("authorization", auth.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{b2}");
        let j2 = parse_json(&b2);
        assert_eq!(j2["cached"], true, "{b2}");
        assert_eq!(j2["cache"], "hit", "{b2}");
        assert_eq!(j2["data"][0][0], "FRESH", "{b2}");

        test_hooks::reset();
        env.cleanup();
    }

    /// P2-01：连接解析本身也受 deadline 约束（过期立即 504，带可诊断消息）。
    #[tokio::test]
    async fn p2_01_connection_resolution_uses_the_same_deadline() {
        let _serial = serial().lock().await;
        let env = TestEnv::new(true).await;
        let _ = crate::crypto::init(env.db_path.to_str().unwrap());
        let st = &env.st;
        let conn_id = insert_ro_conn(
            st,
            "dl-resolve-doris",
            "doris",
            19021,
            "ro_reader",
            "ro-secret",
            true,
        )
        .await;
        let d = ApiDef {
            conn_id,
            ..cache_test_api()
        };
        let e = resolve_conn_for_until(st, &d, Some(Deadline::in_duration(Duration::ZERO)))
            .await
            .expect_err("deadline 已过期必须超时");
        assert_eq!(e.status, StatusCode::GATEWAY_TIMEOUT, "{}", e.message);
        assert!(
            e.message.contains("连接解析") && e.message.contains("超时"),
            "{}",
            e.message
        );
        test_hooks::reset();
        env.cleanup();
    }

    /// P1-06：超单条缓存上限的响应照常返回、`cache: "skipped_too_large"`、不占缓存；
    /// 超单次响应预算的响应 413 且从不入缓存。
    #[tokio::test]
    async fn p1_06_oversize_result_is_not_cached_and_reports_status() {
        let _serial = serial().lock().await;
        test_hooks::reset();
        let env = TestEnv::new(true).await;
        let _ = crate::crypto::init(env.db_path.to_str().unwrap());
        let st = &env.st;
        let conn_id = insert_ro_conn(
            st,
            "big-doris",
            "doris",
            19121,
            "ro_reader",
            "ro-secret",
            true,
        )
        .await;
        insert_api_ex(st, "big_api", "select 1 as x", conn_id, 10, 60, true, "GET").await;
        let (_, key) = insert_api_key(st, "big-key", "big_api").await;
        let auth = format!("Bearer {key}");
        test_hooks::set_grants(19121, test_hooks::MockGrants::Rows(valid_ro_grants()));
        let policy = cache_policy();
        let resp_budget = result_limits().max_response_bytes;
        assert!(
            policy.max_entry_bytes < 4_500_000 && resp_budget > 4_500_000,
            "默认预算应满足 4.5MB 场景: entry={} response={}",
            policy.max_entry_bytes,
            resp_budget
        );

        // 5 行 × 900_000 字节 ≈ 4.5MB：超过单条缓存上限 4MiB，但低于单次响应上限 8MiB。
        let big = "x".repeat(900_000);
        let rows: Vec<Vec<String>> = (0..5).map(|_| vec![big.clone()]).collect();
        test_hooks::set_query(
            19121,
            test_hooks::MockQuery::Rows(vec!["x".into()], rows, false),
        );

        let before = cache_stats();
        let before_skip = before["oversize_skips"].as_u64().unwrap();
        let before_entries = before["entries"].as_u64().unwrap();
        for round in 1..=2 {
            let (s, b) = http(
                st,
                "GET",
                "/open/big_api",
                &[("authorization", auth.as_str())],
                None,
            )
            .await;
            assert_eq!(
                s,
                StatusCode::OK,
                "第 {round} 次应照常返回（只是不缓存）: status={s}"
            );
            let j = parse_json(&b);
            assert_eq!(
                j["cached"], false,
                "超单条上限不得缓存，第 {round} 次: {}",
                j["cache"]
            );
            assert_eq!(j["cache"], "skipped_too_large", "cache={}", j["cache"]);
            assert_eq!(j["rows"], 5, "rows");
        }
        let after = cache_stats();
        assert_eq!(
            after["oversize_skips"].as_u64().unwrap(),
            before_skip + 2,
            "两次超限都应计 oversize_skips: {after}"
        );
        assert_eq!(
            after["entries"].as_u64().unwrap(),
            before_entries,
            "超限响应不得占缓存条目: {after}"
        );

        // 9 行 × 1_000_000 字节 = 9MB > 8MiB 单次响应上限 → 413、错误响应很小、不入缓存。
        let huge = "y".repeat(1_000_000);
        let huge_rows: Vec<Vec<String>> = (0..9).map(|_| vec![huge.clone()]).collect();
        test_hooks::set_query(
            19131,
            test_hooks::MockQuery::Rows(vec!["x".into()], huge_rows.clone(), false),
        );
        let conn2 = insert_ro_conn(
            st,
            "huge-doris",
            "doris",
            19131,
            "ro_reader",
            "ro-secret",
            true,
        )
        .await;
        insert_api_ex(st, "huge_api", "select 1 as x", conn2, 10, 600, true, "GET").await;
        let (_, key2) = insert_api_key(st, "huge-key", "huge_api").await;
        let auth2 = format!("Bearer {key2}");
        test_hooks::set_grants(19131, test_hooks::MockGrants::Rows(valid_ro_grants()));
        let before_entries = cache_stats()["entries"].as_u64().unwrap();
        let preview = |s: &str| s.chars().take(160).collect::<String>();
        let (s, b) = http(
            st,
            "GET",
            "/open/huge_api",
            &[("authorization", auth2.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE, "{}", preview(&b));
        assert!(b.contains("单次响应上限"), "{}", preview(&b));
        assert_eq!(
            cache_stats()["entries"].as_u64().unwrap(),
            before_entries,
            "超响应预算不得入缓存"
        );
        // 再请求一次仍是 413（而非命中缓存）；错误响应不得回显大结果。
        let (s, b) = http(
            st,
            "GET",
            "/open/huge_api",
            &[("authorization", auth2.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE, "{}", preview(&b));
        assert!(b.len() < 4096, "错误响应不应回显大结果: len={}", b.len());

        test_hooks::reset();
        env.cleanup();
    }

    /// P2-02：invoke 先校验 API Key（存在/停用/配额/权限）再解析与暴露任何接口信息；
    /// 不存在/停用/越权对外统一 403 同一句话，内部审计保留真实原因，不泄漏 SQL/schema/定义。
    #[tokio::test]
    async fn p2_02_invoke_authenticates_before_revealing_api_and_denials_are_uniform() {
        let _serial = serial().lock().await;
        test_hooks::reset();
        let env = TestEnv::new(true).await;
        let _ = crate::crypto::init(env.db_path.to_str().unwrap());
        let st = &env.st;
        // 故意不配任何可连的源库：只要请求越过了「鉴权 + 接口解析」就会变成 400「没有 Doris 连接」，
        // 断言 401/403/429 即可证明所有拒绝都发生在解析定义/连源库之前。
        let secret_sql = "SELECT 'SQL-SECRET-TOKEN' AS x";
        insert_api_ex(st, "enabled_api", secret_sql, 0, 5, 0, true, "GET").await;
        insert_api_ex(st, "disabled_api", secret_sql, 0, 5, 0, false, "GET").await;
        insert_api_ex(st, "post_only", secret_sql, 0, 5, 0, true, "POST").await;
        insert_api_ex(st, "secret_api", secret_sql, 0, 5, 0, true, "GET").await;

        let (_, scoped_key) = insert_api_key(st, "scoped-key", "enabled_api").await;
        let (_, all_key) = insert_api_key(st, "all-key", "").await;
        let (disabled_key_id, disabled_key) = insert_api_key(st, "disabled-key", "").await;
        sqlx::query("UPDATE api_key SET enabled = 0 WHERE id = ?")
            .bind(disabled_key_id)
            .execute(&st.db)
            .await
            .unwrap();
        let (quota_key_id, quota_key) = insert_api_key(st, "quota-key", "").await;
        sqlx::query("UPDATE api_key SET quota_per_day = 1 WHERE id = ?")
            .bind(quota_key_id)
            .execute(&st.db)
            .await
            .unwrap();
        let bearer = |k: &str| format!("Bearer {k}");
        let no_leak = |body: &str| {
            !body.contains("secret_api")
                && !body.contains("enabled_api")
                && !body.contains("disabled_api")
                && !body.contains("SQL-SECRET-TOKEN")
                && !body.contains("\"sql\"")
                && !body.contains("\"columns\"")
                && !body.contains("只接受")
        };

        // 1) 无 Key / 无效 Key：401；不暴露接口是否存在，也不写 api_call（防匿名刷审计表）。
        let (s, b) = http(st, "GET", "/open/secret_api", &[], None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{b}");
        assert!(no_leak(&b), "401 不得泄漏定义/SQL: {b}");
        let bogus = bearer(&format!("d2x_{}", "0".repeat(48)));
        let (s1, b1) = http(
            st,
            "GET",
            "/open/secret_api",
            &[("authorization", bogus.as_str())],
            None,
        )
        .await;
        let (s2, b2) = http(
            st,
            "GET",
            "/open/no_such_api_zzz",
            &[("authorization", bogus.as_str())],
            None,
        )
        .await;
        assert_eq!(
            (s1, s2),
            (StatusCode::UNAUTHORIZED, StatusCode::UNAUTHORIZED)
        );
        assert_eq!(
            b1, b2,
            "无效 Key 下，存在与不存在的接口必须是完全相同的 401"
        );
        assert!(no_leak(&b1), "{b1}");
        assert!(
            audit_rows(st).await.is_empty(),
            "未通过 Key 校验不应写 api_call"
        );

        // 2) 停用 Key：接口是否存在都同一 403「密钥已停用」，不泄漏定义/方法/SQL。
        let dis = bearer(&disabled_key);
        let (s1, b1) = http(
            st,
            "GET",
            "/open/enabled_api",
            &[("authorization", dis.as_str())],
            None,
        )
        .await;
        let (s2, b2) = http(
            st,
            "GET",
            "/open/no_such_api_zzz",
            &[("authorization", dis.as_str())],
            None,
        )
        .await;
        assert_eq!((s1, s2), (StatusCode::FORBIDDEN, StatusCode::FORBIDDEN));
        assert_eq!(b1, b2, "停用 Key 的 403 口径必须与接口是否存在无关");
        assert!(b1.contains("密钥已停用"), "{b1}");
        assert!(no_leak(&b1), "{b1}");
        assert!(
            audit_rows(st).await.is_empty(),
            "停用 Key 在接口解析前被拒，不写 api_call"
        );

        // 3) 越权 scope：统一 403 口径（与「不存在」完全一致），内部审计保留 [scope]。
        let sc = bearer(&scoped_key);
        let (s, b_scope) = http(
            st,
            "GET",
            "/open/secret_api",
            &[("authorization", sc.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{b_scope}");
        assert_eq!(
            b_scope, "{\"error\":\"接口不存在或无权访问\"}",
            "越权必须用统一口径: {b_scope}"
        );
        let (s, b_nf) = http(
            st,
            "GET",
            "/open/no_such_api_zzz",
            &[("authorization", sc.as_str())],
            None,
        )
        .await;
        assert_eq!(
            (s, b_nf.as_str()),
            (StatusCode::FORBIDDEN, b_scope.as_str())
        );
        let rows = audit_rows(st).await;
        assert!(
            rows.iter()
                .any(|(api, key, status, err)| api == "secret_api"
                    && key == "scoped-key"
                    && *status == 403
                    && err.contains("[scope]")),
            "内部审计应保留越权真实原因: {:?}",
            rows
        );

        // 4) 有全部 scope 的 Key 调不存在接口：同样统一 403（不是 404）；内部审计 [not_found]。
        let ak = bearer(&all_key);
        let before = audit_rows(st).await.len();
        let (s, b) = http(
            st,
            "GET",
            "/open/no_such_api_zzz",
            &[("authorization", ak.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{b}");
        assert_eq!(b, b_scope, "不存在接口对外必须与越权同一口径");
        let rows = audit_rows(st).await;
        assert_eq!(rows.len(), before + 1);
        let last = rows.last().unwrap();
        assert_eq!(
            (last.0.as_str(), last.1.as_str(), last.2),
            ("no_such_api_zzz", "all-key", 403)
        );
        assert!(
            last.3.contains("[not_found]"),
            "内部审计应保留不存在原因: {:?}",
            last
        );
        assert!(no_leak(&b), "{b}");

        // 5) 停用接口：GET / POST 都是统一 403；不得先用 405「只接受 POST」暴露方法/定义。
        let (s_get, b_get) = http(
            st,
            "GET",
            "/open/disabled_api",
            &[("authorization", ak.as_str())],
            None,
        )
        .await;
        let (s_post, b_post) = http(
            st,
            "POST",
            "/open/disabled_api",
            &[("authorization", ak.as_str())],
            Some("{}"),
        )
        .await;
        assert_eq!(s_get, StatusCode::FORBIDDEN, "{b_get}");
        assert_eq!(s_post, StatusCode::FORBIDDEN, "{b_post}");
        assert_eq!(b_get, b_scope, "停用接口对外与不存在/越权同口径：{b_get}");
        assert_eq!(b_post, b_scope, "{b_post}");
        let rows = audit_rows(st).await;
        let d_rows: Vec<_> = rows.iter().filter(|r| r.0 == "disabled_api").collect();
        assert_eq!(d_rows.len(), 2, "GET/POST 各应写一条内部审计");
        assert!(
            d_rows
                .iter()
                .all(|r| r.2 == 403 && r.3.contains("[disabled]")),
            "{:?}",
            d_rows
        );

        // 6) 只有通过认证 + scope + enabled 后，才暴露方法不匹配（保留既有 405 语义）。
        let (s, b) = http(
            st,
            "GET",
            "/open/post_only",
            &[("authorization", ak.as_str())],
            None,
        )
        .await;
        assert_eq!(
            s,
            StatusCode::METHOD_NOT_ALLOWED,
            "已授权接口的方法不匹配仍应 405：{b}"
        );
        assert!(b.contains("只接受 POST"), "{b}");

        // 7) 配额在接口解析前校验：超当日配额 429；用掉配额的那次即使接口不存在也不暴露并照常审计。
        let qk = bearer(&quota_key);
        let before = audit_rows(st).await.len();
        let (s, b) = http(
            st,
            "GET",
            "/open/no_such_api_zzz",
            &[("authorization", qk.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{b}");
        assert_eq!(b, b_scope, "{b}");
        let (s, b) = http(
            st,
            "GET",
            "/open/enabled_api",
            &[("authorization", qk.as_str())],
            None,
        )
        .await;
        assert_eq!(s, StatusCode::TOO_MANY_REQUESTS, "{b}");
        assert!(b.contains("超过当日配额"), "{b}");
        assert!(no_leak(&b), "429 不得泄漏接口信息: {b}");
        let rows = audit_rows(st).await;
        assert_eq!(
            rows.len(),
            before + 1,
            "429 发生在接口解析前，不写 api_call：{:?}",
            &rows[before..]
        );

        test_hooks::reset();
        env.cleanup();
    }
}
