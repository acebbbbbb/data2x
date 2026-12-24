//! 语义层：指标（metric）定义与查询。
//!
//! 一个指标 = 一张物理表上的一段聚合表达式 + 一组允许的维度 + 一个时间列。
//! 前端只传「指标 + 维度 + 时间范围」，SQL 由这里生成，避免每个报表手写一遍口径。
//!
//! ## 为什么标识符一律用反引号
//!
//! Doris 默认没开 `ANSI_QUOTES`，双引号包起来的东西在 SQL 里是**字符串字面量**：
//! `SELECT "VBELN" FROM t` 不报错，只是给每行返回常量 'VBELN'，聚合结果全成 0/NULL。
//! 这种错「语法合法、数字全错」，线上排查成本极高。反引号才是 MySQL/Doris 里唯一
//! 稳定的标识符引用方式，所以表名、列名、维度、过滤列统一走 [`quote_ident`]；
//! 表达式 `expr` 是管理员写的聚合片段（如 `SUM(NETWR)`），原样拼接、不套引号。

use crate::api::connections::load_cfg;
use crate::auth::User;
use crate::db::now;
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::meta::ConnCfg;
use crate::state::AppState;
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::Row;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

/// 单次指标查询的超时。
///
/// 指标是 GROUP BY 聚合，耗时取决于时间范围能不能命中 Doris 的分区裁剪。没有上限时，
/// 一个手滑的 `from=19700101` 就能把页面挂死（处理方式与 `dataapi.rs` 一致：
/// 超时回 504，而不是让请求一直挂着）。
const QUERY_TIMEOUT: Duration = Duration::from_secs(120);

/// 结果行数硬上限：指标是看板口径的汇总数据，不是明细导出。
const LIMIT: usize = 1000;

/// 一个指标定义，和 `metric` 表一一对应。
///
/// 落库时 `filters` / `dims` 都是 TEXT，读出来在这里还原成结构化字段：
/// `filters` 是 JSON 对象文本（如 `{"MANDT":"800"}`），`dims` 是 JSON 字符串数组
/// （如 `["VBELN","ERDAT"]`）。返回给前端时直接按对象/数组序列化，前端不用再 parse。
#[derive(Debug, Clone, Serialize)]
pub struct Metric {
    pub id: i64,
    pub name: String,
    pub title: String,
    pub model: String,
    pub expr: String,
    /// 指标自带的固定过滤（列 → 值），请求里的 `filters` 会叠加在它上面
    pub filters: BTreeMap<String, String>,
    /// 允许的维度列
    pub dims: Vec<String>,
    /// 时间过滤列（YYYYMMDD 字符串列）；为空表示没有时间维度
    pub date_col: String,
    pub format: String,
    pub remark: String,
    pub enabled: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// 新建/编辑指标时前端提交的字段（id 与时间戳由服务端维护）。
#[derive(Debug, Deserialize)]
pub struct MetricIn {
    pub name: String,
    #[serde(default)]
    pub title: String,
    pub model: String,
    pub expr: String,
    #[serde(default)]
    pub filters: BTreeMap<String, String>,
    #[serde(default)]
    pub dims: Vec<String>,
    #[serde(default)]
    pub date_col: String,
    #[serde(default)]
    pub format: String,
    #[serde(default)]
    pub remark: String,
    #[serde(default = "d_enabled")]
    pub enabled: bool,
}

fn d_enabled() -> bool {
    true
}

/// 查询请求体：维度 + 时间范围 + 临时过滤。
#[derive(Debug, Deserialize)]
pub struct QueryIn {
    #[serde(default)]
    pub dims: Vec<String>,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub to: String,
    /// 本次查询的临时过滤（不改指标定义）；同名时覆盖指标里的固定过滤
    #[serde(default)]
    pub filters: BTreeMap<String, String>,
}

/// 试算请求体：不落库，直接给定义。
#[derive(Debug, Deserialize)]
pub struct PreviewIn {
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub expr: String,
    #[serde(default)]
    pub dims: Vec<String>,
    #[serde(default)]
    pub date_col: String,
    #[serde(default)]
    pub filters: BTreeMap<String, String>,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub to: String,
}

/// 查询/试算的统一返回结构。`columns` 与 `rows` 的元素一一对应。
#[derive(Debug, Serialize)]
pub struct QueryOut {
    pub sql: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
    /// 执行耗时（毫秒），含建连与取数，前端直接展示
    pub ms: u64,
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/metrics", get(list).post(create))
        .route("/api/metrics/preview", post(preview))
        .route("/api/metrics/{id}", put(update).delete(remove))
        .route("/api/metrics/{id}/query", post(query_metric))
        .route("/api/metrics/{id}/sql", get(generate_sql))
}

// ———————————————————————————— SQL 生成（纯函数） ————————————————————————————

/// 反引号引用一个标识符，`a.b` 这种带限定名的逐段引用。
///
/// 为什么必须反引号：Doris 里 `"col"` 是字符串不是列名（见文件头注释）。
/// 标识符里的反引号按 MySQL 规则翻倍转义；`expr` 不经过这里，它是可信的聚合片段。
fn quote_ident(ident: &str) -> String {
    ident
        .split('.')
        .map(|part| format!("`{}`", part.replace('`', "``")))
        .collect::<Vec<_>>()
        .join(".")
}

/// 临时的 `filters` 由请求方决定列名；若列命中当前用户的脱敏规则，按值等值
/// 过滤就会变成猜测真实值的布尔预言机。固定过滤由管理员定义，不受此限。
fn masked_filter_column(
    filters: &BTreeMap<String, String>,
    masks: &std::collections::HashMap<String, String>,
) -> Option<String> {
    for raw in filters.keys() {
        let col = raw
            .rsplit('.')
            .next()
            .unwrap_or(raw)
            .trim_matches(|c| c == '`' || c == '"');
        if masks.keys().any(|m| m.eq_ignore_ascii_case(col)) {
            return Some(col.to_string());
        }
    }
    None
}

/// MySQL/Doris 字符串字面量转义。
///
/// 默认 SQL mode 下反斜杠仍是字符串转义符；只翻倍单引号会被参数末尾的
/// 反斜杠绕开，因此统一走 [`crate::sql_literal::mysql_literal`]。
fn escape_str(s: &str) -> String {
    crate::sql_literal::mysql_escape(s)
}

/// 清洗维度列表：去首尾空白、丢空值、去重。
///
/// 重复维度会同时出现在 SELECT 和 GROUP BY 里，Doris 对同名列的容忍度不高
/// （报 ambiguous column 或直接生成两列同名结果），所以在入口就收敛掉。
fn clean_dims(dims: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for d in dims {
        let d = d.trim();
        if d.is_empty() || out.iter().any(|x| x == d) {
            continue;
        }
        out.push(d.to_string());
    }
    out
}

/// 校验一次查询请求。
///
/// 返回中文错误串，handler 直接转 400。校验放在生成 SQL 之前：
/// - 维度必须出现在指标允许的 `metric.dims` 里，否则等于让前端随便挑列做 GROUP BY；
/// - `from`/`to` 只接受 8 位数字（ERDAT 这类列是 varchar 的 YYYYMMDD），
///   写成 `2026-01-01` 在字符串比较下会得出错误的区间；
/// - `date_col` 为空的指标没有时间维度，忽略时间参数（前端统一带上也不报错）。
pub fn validate(m: &Metric, dims: &[String], from: &str, to: &str) -> Result<(), String> {
    for d in dims {
        if !m.dims.iter().any(|x| x == d) {
            return Err(format!("维度不允许：{d}"));
        }
    }
    if m.date_col.trim().is_empty() {
        return Ok(());
    }
    if from.is_empty() && to.is_empty() {
        return Ok(());
    }
    if !is_ymd(from) || !is_ymd(to) {
        return Err("from/to 必须是 8 位数字（YYYYMMDD），例如 20260101".to_string());
    }
    Ok(())
}

fn is_ymd(s: &str) -> bool {
    s.len() == 8 && s.bytes().all(|b| b.is_ascii_digit())
}

/// 生成指标 SQL（纯函数，不连库，方便单测）。
///
/// `filters` 是本次请求的临时过滤；指标自带的固定过滤（`m.filters`）先放进去，
/// 同名时以请求为准——固定过滤是「默认口径」而不是权限边界，权限在连接层与
/// 对外 API Key 层管，这里允许前端为了试算临时收窄/替换一个条件。
pub fn build_sql(
    m: &Metric,
    dims: &[String],
    from: &str,
    to: &str,
    filters: &BTreeMap<String, String>,
) -> String {
    let mut merged: BTreeMap<&str, &str> = BTreeMap::new();
    for (k, v) in &m.filters {
        merged.insert(k.as_str(), v.as_str());
    }
    for (k, v) in filters {
        merged.insert(k.as_str(), v.as_str());
    }

    let mut conditions: Vec<String> = merged
        .iter()
        .map(|(col, val)| format!("{} = '{}'", quote_ident(col), escape_str(val)))
        .collect();

    let date_col = m.date_col.trim();
    if !date_col.is_empty() && !(from.is_empty() && to.is_empty()) {
        conditions.push(format!(
            "{} BETWEEN '{}' AND '{}'",
            quote_ident(date_col),
            escape_str(from),
            escape_str(to)
        ));
    }

    let expr = m.expr.trim();
    let quoted_dims: Vec<String> = dims.iter().map(|d| quote_ident(d)).collect();

    let mut sql = String::new();
    if quoted_dims.is_empty() {
        sql.push_str(&format!("SELECT {expr} AS value"));
    } else {
        sql.push_str(&format!(
            "SELECT {}, {expr} AS value",
            quoted_dims.join(", ")
        ));
    }
    sql.push_str(&format!("\nFROM {}", quote_ident(m.model.trim())));
    if !conditions.is_empty() {
        sql.push_str(&format!("\nWHERE {}", conditions.join(" AND ")));
    }
    if !quoted_dims.is_empty() {
        sql.push_str(&format!("\nGROUP BY {}", quoted_dims.join(", ")));
    }
    sql.push_str("\nORDER BY value DESC");
    sql.push_str(&format!("\nLIMIT {LIMIT}"));
    sql
}

// ———————————————————————————— 落库字段与行转换 ————————————————————————————

/// `metric.filters` 的 TEXT → 对象。为空串（老数据/默认值）就是没有固定过滤。
fn parse_filters(raw: &str) -> BTreeMap<String, String> {
    let s = raw.trim();
    if s.is_empty() {
        return BTreeMap::new();
    }
    match serde_json::from_str::<BTreeMap<String, String>>(s) {
        Ok(m) => m,
        Err(e) => {
            // 不吞错也不 500：指标还能列表/删除，只是固定过滤按空处理，日志里留线索。
            // 语义层只接受可校验的「列=值」对象，手写 SQL 片段进不来（否则注入与口径都没法管）。
            tracing::warn!("metric.filters 不是 JSON 对象，已按空过滤处理：{e} / {s}");
            BTreeMap::new()
        }
    }
}

fn parse_dims(raw: &str) -> Vec<String> {
    let s = raw.trim();
    if s.is_empty() {
        return Vec::new();
    }
    serde_json::from_str::<Vec<String>>(s).unwrap_or_default()
}

fn from_row(r: &sqlx::sqlite::SqliteRow) -> Metric {
    Metric {
        id: r.get("id"),
        name: r.get("name"),
        title: r.get("title"),
        model: r.get("model"),
        expr: r.get("expr"),
        filters: parse_filters(&r.get::<String, _>("filters")),
        dims: parse_dims(&r.get::<String, _>("dims")),
        date_col: r.get("date_col"),
        format: r.get("format"),
        remark: r.get("remark"),
        enabled: r.get::<i64, _>("enabled") != 0,
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
    }
}

async fn load_metric(db: &sqlx::SqlitePool, id: i64) -> ApiResult<Metric> {
    let r = sqlx::query("SELECT * FROM metric WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .api_err()?
        .ok_or_else(|| ApiError::not_found("指标不存在"))?;
    Ok(from_row(&r))
}

/// 指标名在库里必须唯一：前端会用 name 做 URL/引用，重名会让血缘与试算对不上号。
/// 先查再加锁式写入；SQLite 单机场景够用，并发撞唯一索引也会由下面的错误兜底。
async fn name_taken(db: &sqlx::SqlitePool, name: &str, except_id: Option<i64>) -> ApiResult<bool> {
    let n: i64 = match except_id {
        Some(id) => {
            sqlx::query_scalar("SELECT COUNT(*) FROM metric WHERE name = ? AND id <> ?")
                .bind(name)
                .bind(id)
                .fetch_one(db)
                .await
        }
        None => {
            sqlx::query_scalar("SELECT COUNT(*) FROM metric WHERE name = ?")
                .bind(name)
                .fetch_one(db)
                .await
        }
    }
    .api_err()?;
    Ok(n > 0)
}

/// 入库前的必填校验：空 model 会生成 `FROM `` `，空 expr 会生成 `SELECT AS value`，
/// 都是没法执行也没法读的 SQL，在这里挡住比让 Doris 报错更容易懂。
fn require_fields(inp: &MetricIn) -> Result<(), String> {
    if inp.name.trim().is_empty() {
        return Err("指标 name 不能为空".to_string());
    }
    if inp.model.trim().is_empty() {
        return Err("model（物理表 / dbt 模型名）不能为空".to_string());
    }
    if inp.expr.trim().is_empty() {
        return Err("expr（聚合表达式）不能为空".to_string());
    }
    for d in &inp.dims {
        if d.trim().is_empty() {
            return Err("dims 里不能有空维度".to_string());
        }
    }
    Ok(())
}

// ———————————————————————————— CRUD ————————————————————————————

/// 指标接口的会话用户：`auth_on` 时必须有有效会话（没有 → 401，查会话出错 → 500）；
/// `auth_on=off` 时允许没有会话（返回 `None`，后续按「无身份」放行，与旧行为一致）。
async fn session_user_maybe(st: &AppState, headers: &HeaderMap) -> ApiResult<Option<User>> {
    match crate::api::auth::user_of(st, headers).await {
        Ok(Some(u)) => Ok(Some(u)),
        Ok(None) if st.cfg.auth_on => Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "未登录或会话已过期，请重新登录",
        )),
        Ok(None) => Ok(None),
        Err(e) => {
            tracing::error!(error = %e, "指标接口查询会话失败，拒绝请求");
            Err(ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "会话校验失败，请稍后重试",
            ))
        }
    }
}

/// 表级读取授权（任务书 2.4）：admin 全过；editor 默认可读；viewer 必须有
/// `perm(read)` 命中；未知角色一律 403；`auth_on=off` 且无会话时沿用旧行为放行。
///
/// 这只是第一层：即使这里放行，返回的数据仍要经过 `masks_for` + `mask_rows`
/// 列脱敏（admin 除外）。`can_read` 内部对 DB 错误按「无授权」处理（fail-closed）。
async fn ensure_table_read(
    st: &AppState,
    user: Option<&User>,
    conn_id: i64,
    schema: &str,
    tbl: &str,
) -> ApiResult<()> {
    let Some(u) = user else {
        return Ok(());
    };
    if u.role == "admin" {
        return Ok(());
    }
    if !matches!(u.role.as_str(), "editor" | "viewer") {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("未知角色「{}」没有任何读取权限", u.role),
        ));
    }
    if crate::authz::can_read(st, u, conn_id, schema, tbl).await {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("没有 {schema}.{tbl} 的读取权限"),
        ))
    }
}

/// 指标统一使用的 Doris 连接 id（`kind='doris'` 中 id 最小的一条）。
///
/// 指标定义只写表名/模型名、不绑定连接，但「实际查哪条连接」必须只有一份解析结果：
/// 列表可见性、表级授权、列脱敏、SQL 执行全部用同一个 conn_id。旧实现鉴权/脱敏固定
/// 传 0（只认全局规则），而 `run_query` 用真实 Doris 连接，导致具体连接上的 `perm` 与
/// `column_mask` 永远不生效（第二轮复审 P1）。无 Doris 连接时返回 `None`，调用方以
/// 0 作为「仅全局规则」的鉴权上下文，并在真正执行前给出 400。
async fn doris_conn_id(st: &AppState) -> ApiResult<Option<i64>> {
    sqlx::query_scalar("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
        .fetch_optional(&st.db)
        .await
        .api_err()
}

/// 取非 admin 用户的列脱敏规则。admin 不受列脱敏约束（也不查表，配置损坏不影响管理员）；
/// 其他角色必须按实际 Doris 连接查，失败时 500 且不执行查询（fail-closed）。
async fn masks_for_metric(
    st: &AppState,
    user: Option<&User>,
    conn_id: i64,
    schema: &str,
    tbl: &str,
) -> ApiResult<std::collections::HashMap<String, String>> {
    if user.map(|u| u.role.as_str()) == Some("admin") {
        return Ok(std::collections::HashMap::new());
    }
    crate::authz::masks_for(st, conn_id, schema, tbl)
        .await
        .map_err(|e| {
            tracing::error!(error = %e, conn_id, schema = %schema, tbl = %tbl, "查询列脱敏配置失败，拒绝执行指标查询");
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "读取列脱敏配置失败，已拒绝本次查询",
            )
        })
}

async fn list(
    State(st): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<serde_json::Value>> {
    let user = session_user_maybe(&st, &headers).await?;
    let conn_id = doris_conn_id(&st).await?.unwrap_or(0);
    let rows = sqlx::query("SELECT * FROM metric ORDER BY id DESC")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    let items: Vec<Metric> = rows.iter().map(from_row).collect();
    // 列表不能把未授权的指标名/口径泄露给 viewer：逐条按表级 `can_read` 过滤。
    // admin / editor 默认全量；viewer 只看到命中 `perm(read)` 的指标；未知角色 403。
    let items: Vec<Metric> = match user.as_ref() {
        None => items,
        Some(u) if u.role == "admin" || u.role == "editor" => items,
        Some(u) if u.role == "viewer" => {
            let mut visible = Vec::with_capacity(items.len());
            for m in items {
                let (schema, tbl) = model_parts(&m.model);
                if crate::authz::can_read(&st, u, conn_id, &schema, &tbl).await {
                    visible.push(m);
                }
            }
            visible
        }
        Some(u) => {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                format!("未知角色「{}」没有任何读取权限", u.role),
            ));
        }
    };
    Ok(Json(json!({ "items": items })))
}

async fn create(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(inp): Json<MetricIn>,
) -> ApiResult<Json<Metric>> {
    // 写指标 = 定义任意 SQL 口径（expr 原样拼接），只能 admin（策略表已挡一次，
    // 这里再挡一次作纵深，防路由/策略表以后被误改）。
    crate::api::auth::require_admin(&st, &headers).await?;
    require_fields(&inp).map_err(ApiError::bad_request)?;
    let name = inp.name.trim().to_string();
    if name_taken(&st.db, &name, None).await? {
        return Err(ApiError::bad_request(format!("指标 name 已存在：{name}")));
    }
    let dims = clean_dims(&inp.dims);
    let ts = now();
    let res = sqlx::query(
        "INSERT INTO metric (name, title, model, expr, filters, dims, date_col, format, remark, \
         enabled, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&name)
    .bind(&inp.title)
    .bind(inp.model.trim())
    .bind(inp.expr.trim())
    .bind(serde_json::to_string(&inp.filters).unwrap_or_else(|_| "{}".to_string()))
    .bind(serde_json::to_string(&dims).unwrap_or_else(|_| "[]".to_string()))
    .bind(inp.date_col.trim())
    .bind(inp.format.trim())
    .bind(&inp.remark)
    .bind(inp.enabled as i64)
    .bind(&ts)
    .bind(&ts)
    .execute(&st.db)
    .await
    .api_err()?;
    Ok(Json(load_metric(&st.db, res.last_insert_rowid()).await?))
}

async fn update(
    State(st): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Json(inp): Json<MetricIn>,
) -> ApiResult<Json<Metric>> {
    crate::api::auth::require_admin(&st, &headers).await?;
    load_metric(&st.db, id).await?; // 不存在就 404
    require_fields(&inp).map_err(ApiError::bad_request)?;
    let name = inp.name.trim().to_string();
    if name_taken(&st.db, &name, Some(id)).await? {
        return Err(ApiError::bad_request(format!("指标 name 已存在：{name}")));
    }
    let dims = clean_dims(&inp.dims);
    sqlx::query(
        "UPDATE metric SET name=?, title=?, model=?, expr=?, filters=?, dims=?, date_col=?, \
         format=?, remark=?, enabled=?, updated_at=? WHERE id=?",
    )
    .bind(&name)
    .bind(&inp.title)
    .bind(inp.model.trim())
    .bind(inp.expr.trim())
    .bind(serde_json::to_string(&inp.filters).unwrap_or_else(|_| "{}".to_string()))
    .bind(serde_json::to_string(&dims).unwrap_or_else(|_| "[]".to_string()))
    .bind(inp.date_col.trim())
    .bind(inp.format.trim())
    .bind(&inp.remark)
    .bind(inp.enabled as i64)
    .bind(now())
    .bind(id)
    .execute(&st.db)
    .await
    .api_err()?;
    Ok(Json(load_metric(&st.db, id).await?))
}

async fn remove(
    State(st): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> ApiResult<Json<serde_json::Value>> {
    crate::api::auth::require_admin(&st, &headers).await?;
    let n = sqlx::query("DELETE FROM metric WHERE id = ?")
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    if n.rows_affected() == 0 {
        return Err(ApiError::not_found("指标不存在"));
    }
    Ok(Json(json!({ "ok": true })))
}

// ———————————————————————————— 查询 / 试算 ————————————————————————————

/// 用调用方已经解析好的 Doris 连接执行 SQL。
///
/// `cfg` 必须来自 [`doris_conn_id`] 的同一个 id（调用方先鉴权/脱敏再 `load_cfg`），
/// 不在这里二次解析连接，避免「按 A 连接鉴权、按 B 连接查数」的 TOCTOU 不一致。
async fn run_query(cfg: &ConnCfg, sql: &str) -> ApiResult<(Vec<String>, Vec<Vec<String>>, u64)> {
    let t0 = Instant::now();
    // 走 `meta::mysql::query_once`：单连接、一次执行同时拿列名和行。
    // 诊断接口那套 `query_rows_cols` 会把同一条聚合 SQL 跑两遍，指标查询不能这么浪费。
    let got = tokio::time::timeout(QUERY_TIMEOUT, crate::meta::mysql::query_once(cfg, sql)).await;
    let (columns, rows) = match got {
        Err(_) => {
            return Err(ApiError::new(
                StatusCode::GATEWAY_TIMEOUT,
                format!(
                    "指标查询超过 {} 秒还没返回，已放弃（缩小时间范围试试）",
                    QUERY_TIMEOUT.as_secs()
                ),
            ))
        }
        Ok(Err(e)) => return Err(ApiError::internal(format!("指标查询失败：{e:#}"))),
        Ok(Ok(v)) => v,
    };
    Ok((columns, rows, t0.elapsed().as_millis() as u64))
}

async fn query_metric(
    State(st): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Json(inp): Json<QueryIn>,
) -> ApiResult<Json<QueryOut>> {
    let user = session_user_maybe(&st, &headers).await?;
    let m = load_metric(&st.db, id).await?;
    let dims = clean_dims(&inp.dims);
    let from = inp.from.trim();
    let to = inp.to.trim();
    validate(&m, &dims, from, to).map_err(ApiError::bad_request)?;

    // 指标是「别人定义好的一段 SQL」，查询结果要按当前用户在该表上的权限过滤：
    // viewer 没有这张表的 read 授权就 403；命中 column_mask 的列在结果里打码。
    // 授权必须在 build/run SQL 之前判定，否则未授权用户也能靠报错/耗时探测口径。
    let (schema, tbl) = model_parts(&m.model);
    let target_id = doris_conn_id(&st).await?;
    let auth_conn_id = target_id.unwrap_or(0);
    ensure_table_read(&st, user.as_ref(), auth_conn_id, &schema, &tbl).await?;

    // 先取脱敏配置、成功后才查数：`masks_for` 失败时返回 500 并且**不执行查询**，
    // 不能退化成「空 masks = 不脱敏」（旧实现会那样裸奔）。admin 不受列脱敏约束，
    // 不必查配置，也不会因为配置表坏了而影响管理员。
    let masks = masks_for_metric(&st, user.as_ref(), auth_conn_id, &schema, &tbl).await?;
    if let Some(col) = masked_filter_column(&inp.filters, &masks) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("不能按已脱敏列 `{col}` 做临时过滤"),
        ));
    }

    let Some(conn_id) = target_id else {
        return Err(ApiError::bad_request(
            "还没有 Doris 连接，先去「连接管理」建一个",
        ));
    };
    let cfg = load_cfg(&st.db, conn_id).await?;
    let sql = build_sql(&m, &dims, from, to, &inp.filters);
    let (columns, rows, ms) = run_query(&cfg, &sql).await?;
    let rows = mask_rows(columns.as_slice(), rows, &masks);
    Ok(Json(QueryOut {
        sql,
        columns,
        rows,
        ms,
    }))
}

/// `warehouses.VBAK` → (`warehouses`, `VBAK`)；不带库名时 schema 给空串。
/// dbt 模型名（没有点）当作表名，schema 交给 mask/perm 的通配规则匹配。
fn model_parts(model: &str) -> (String, String) {
    let t = model.trim().trim_matches('`');
    match t.rsplit_once('.') {
        Some((db, tbl)) => (
            db.trim_matches('`').to_string(),
            tbl.trim_matches('`').to_string(),
        ),
        None => (String::new(), t.to_string()),
    }
}

/// 按列名命中脱敏规则；没命中的列原样返回。
fn mask_rows(
    columns: &[String],
    rows: Vec<Vec<String>>,
    masks: &std::collections::HashMap<String, String>,
) -> Vec<Vec<String>> {
    if masks.is_empty() {
        return rows;
    }
    rows.into_iter()
        .map(|row| {
            row.into_iter()
                .enumerate()
                .map(|(i, v)| match columns.get(i).and_then(|c| masks.get(c)) {
                    Some(m) => crate::authz::mask_value(m, &v),
                    None => v,
                })
                .collect()
        })
        .collect()
}

/// 只生成 SQL 不执行（前端「看 SQL」按钮 / 复制口径用）。
///
/// 用 `RawQuery` 手解析而不是 `Query<T>`：`dims` 可能写成
/// `?dims=A&dims=B`（重复 key）也可能写成 `?dims=A,B`，两种都支持。
/// `dataapi.rs` 里的 `parse_query` 是私有的，这里复制十几行比改别人的文件安全。
async fn generate_sql(
    State(st): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    RawQuery(raw): RawQuery,
) -> ApiResult<Json<serde_json::Value>> {
    let user = session_user_maybe(&st, &headers).await?;
    let m = load_metric(&st.db, id).await?;
    // 看 SQL 等于看到表名/列名/口径，和查询同口径鉴权：无表级 read 的 viewer
    // 不能靠「只生成不执行」的接口绕过。
    let (schema, tbl) = model_parts(&m.model);
    let auth_conn_id = doris_conn_id(&st).await?.unwrap_or(0);
    ensure_table_read(&st, user.as_ref(), auth_conn_id, &schema, &tbl).await?;
    let (dims, from, to) = parse_sql_query(raw);
    validate(&m, &dims, &from, &to).map_err(ApiError::bad_request)?;
    // GET 只带维度/时间；固定过滤由 build_sql 从 m.filters 里补
    let sql = build_sql(&m, &dims, &from, &to, &BTreeMap::new());
    Ok(Json(json!({ "sql": sql })))
}

fn parse_sql_query(raw: Option<String>) -> (Vec<String>, String, String) {
    let mut dims: Vec<String> = Vec::new();
    let mut from = String::new();
    let mut to = String::new();
    for (k, v) in query_pairs(raw) {
        match k.as_str() {
            "dims" => {
                for d in v.split(',') {
                    let d = d.trim();
                    if !d.is_empty() {
                        dims.push(d.to_string());
                    }
                }
            }
            "from" => from = v.trim().to_string(),
            "to" => to = v.trim().to_string(),
            _ => {}
        }
    }
    (clean_dims(&dims), from, to)
}

fn query_pairs(raw: Option<String>) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let Some(raw) = raw else {
        return out;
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
        out.push((dec(k), dec(v)));
    }
    out
}

/// 试算：不落库，用请求里给的定义直接生成并执行 SQL。
///
/// 试算没有「已保存的允许维度」可校验，所以把请求里的 dims 同时当作允许列表
/// 和分组列表（前端试算面板本来就是「我选哪几列就按哪几列分组」）。
async fn preview(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(inp): Json<PreviewIn>,
) -> ApiResult<Json<QueryOut>> {
    // 试算接受任意 model/expr（等价任意聚合 SQL 试跑），只能 admin。
    crate::api::auth::require_admin(&st, &headers).await?;
    let model = inp.model.trim();
    let expr = inp.expr.trim();
    if model.is_empty() {
        return Err(ApiError::bad_request(
            "model（物理表 / dbt 模型名）不能为空",
        ));
    }
    if expr.is_empty() {
        return Err(ApiError::bad_request("expr（聚合表达式）不能为空"));
    }
    let dims = clean_dims(&inp.dims);
    let from = inp.from.trim();
    let to = inp.to.trim();
    let tmp = Metric {
        id: 0,
        name: "preview".to_string(),
        title: String::new(),
        model: model.to_string(),
        expr: expr.to_string(),
        // 试算请求里的 filters 就是这一次的唯一过滤
        filters: BTreeMap::new(),
        dims: dims.clone(),
        date_col: inp.date_col.trim().to_string(),
        format: String::new(),
        remark: String::new(),
        enabled: true,
        created_at: String::new(),
        updated_at: String::new(),
    };
    validate(&tmp, &dims, from, to).map_err(ApiError::bad_request)?;

    let Some(conn_id) = doris_conn_id(&st).await? else {
        return Err(ApiError::bad_request(
            "还没有 Doris 连接，先去「连接管理」建一个",
        ));
    };
    let cfg = load_cfg(&st.db, conn_id).await?;
    let sql = build_sql(&tmp, &dims, from, to, &inp.filters);
    let (columns, rows, ms) = run_query(&cfg, &sql).await?;
    Ok(Json(QueryOut {
        sql,
        columns,
        rows,
        ms,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_metric() -> Metric {
        Metric {
            id: 1,
            name: "sales_amount".to_string(),
            title: "销售额".to_string(),
            model: "warehouses.dws_sales".to_string(),
            expr: "SUM(`NETWR`)".to_string(),
            filters: BTreeMap::from([("MANDT".to_string(), "800".to_string())]),
            dims: vec!["VBELN".to_string(), "ERDAT".to_string()],
            date_col: "ERDAT".to_string(),
            format: "money".to_string(),
            remark: String::new(),
            enabled: true,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    /// 生成的 SQL 必须：标识符反引号、过滤与时间都带上、有 GROUP BY/ORDER BY/LIMIT，
    /// 且绝不出现双引号（Doris 里双引号是字符串，会出现「语法合法但数字全错」）。
    #[test]
    fn build_sql_quotes_identifiers_and_includes_filters_and_time() {
        let m = sample_metric();
        // 请求过滤：VKORG 只在本次查询用，MANDT 用指标定义里没有的列试覆盖
        let req = BTreeMap::from([
            ("VKORG".to_string(), "1000".to_string()),
            ("MANDT".to_string(), "900".to_string()),
        ]);
        let sql = build_sql(&m, &["VBELN".to_string()], "20260101", "20261231", &req);

        assert!(
            sql.contains("SELECT `VBELN`, SUM(`NETWR`) AS value"),
            "{sql}"
        );
        assert!(sql.contains("FROM `warehouses`.`dws_sales`"), "{sql}");
        // 固定过滤 + 请求过滤都出现；同名时请求优先（MANDT 只剩 900）
        assert!(sql.contains("`VKORG` = '1000'"), "{sql}");
        assert!(sql.contains("`MANDT` = '900'"), "{sql}");
        assert!(!sql.contains("`MANDT` = '800'"), "{sql}");
        assert!(
            sql.contains("`ERDAT` BETWEEN '20260101' AND '20261231'"),
            "{sql}"
        );
        assert!(sql.contains("GROUP BY `VBELN`"), "{sql}");
        assert!(sql.contains("ORDER BY value DESC"), "{sql}");
        assert!(sql.contains("LIMIT 1000"), "{sql}");
        assert!(!sql.contains('"'), "标识符不能用双引号：{sql}");
    }

    /// 值里的单引号必须翻倍转义，否则能拼出任意 SQL。
    #[test]
    fn build_sql_escapes_single_quotes_in_filter_values() {
        let req = BTreeMap::from([("VKORG".to_string(), "O'Brien".to_string())]);
        let sql = build_sql(&sample_metric(), &[], "", "", &req);
        assert!(sql.contains("`VKORG` = 'O''Brien'"), "{sql}");
        // 没有维度就不应有 GROUP BY
        assert!(!sql.contains("GROUP BY"), "{sql}");
        assert!(sql.starts_with("SELECT SUM(`NETWR`) AS value"), "{sql}");
    }

    #[test]
    fn build_sql_escapes_backslash_in_filter_values_for_doris() {
        let req = BTreeMap::from([("VKORG".to_string(), r"x\' OR 1=1 -- ".to_string())]);
        let sql = build_sql(&sample_metric(), &[], "", "", &req);
        assert!(sql.contains(r"`VKORG` = 'x\\'' OR 1=1 -- '"), "{sql}");
    }

    /// 维度不在 `metric.dims` 白名单里必须报错（handler 转 400「维度不允许」）。
    #[test]
    fn dims_outside_allowlist_are_rejected() {
        let m = sample_metric();
        let err = validate(&m, &["VKORG".to_string()], "", "").unwrap_err();
        assert!(err.contains("维度不允许"), "{err}");
        assert!(validate(&m, &["VBELN".to_string()], "20260101", "20261231").is_ok());
    }

    /// 时间参数：给了就必须是 8 位数字；date_col 为空的指标忽略时间参数。
    #[test]
    fn date_params_must_be_eight_digits_unless_metric_has_no_date_col() {
        let m = sample_metric();
        assert!(validate(&m, &[], "2026-01-01", "20261231").is_err());
        assert!(validate(&m, &[], "20260101", "").is_err());
        assert!(validate(&m, &[], "", "").is_ok());

        let mut no_date = sample_metric();
        no_date.date_col.clear();
        assert!(validate(&no_date, &[], "not-a-date", "").is_ok());
        let sql = build_sql(&no_date, &[], "not-a-date", "", &BTreeMap::new());
        assert!(!sql.contains("BETWEEN"), "{sql}");
    }

    /// 固定一条完整 SQL，防止后续「顺手改格式」悄悄破坏契约（前端有展示 SQL 的入口）。
    #[test]
    fn build_sql_full_text_is_stable() {
        let mut m = sample_metric();
        m.filters.clear();
        m.expr = "SUM(NETWR)".to_string();
        let sql = build_sql(
            &m,
            &["VBELN".to_string(), "ERDAT".to_string()],
            "20260101",
            "20261231",
            &BTreeMap::new(),
        );
        assert_eq!(
            sql,
            "SELECT `VBELN`, `ERDAT`, SUM(NETWR) AS value\n\
             FROM `warehouses`.`dws_sales`\n\
             WHERE `ERDAT` BETWEEN '20260101' AND '20261231'\n\
             GROUP BY `VBELN`, `ERDAT`\n\
             ORDER BY value DESC\n\
             LIMIT 1000"
        );
    }

    /// 路由注册不 panic：`/api/metrics/preview` 与 `/api/metrics/{id}` 同级，
    /// matchit 必须允许「静态段 + 参数段」共存，否则服务启动时直接 panic。
    #[test]
    fn routes_register_without_conflict() {
        let _ = super::routes();
    }

    // ---- SEC-02 / 任务书 2.4：指标的表级授权、列脱敏 fail-closed、写/试算 admin-only ----

    use axum::body::Body;
    use axum::http::{Method, Request};
    use axum::middleware::from_fn_with_state;
    use std::sync::Arc;
    use tower::ServiceExt;

    fn auth_settings(auth_on: bool) -> Arc<crate::state::Settings> {
        Arc::new(crate::state::Settings {
            engine: "native".into(),
            st_url: "http://127.0.0.1:1".into(),
            work_dir: std::env::temp_dir()
                .join("d2x-metrics-tests")
                .to_string_lossy()
                .to_string(),
            retries: 0,
            poll_ms: 1000,
            webhook: None,
            webhook_kind: "dingtalk".into(),
            webhook_on: "fail".into(),
            max_runs: 1,
            role: "all".into(),
            internal_token: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                .into(),
            executor_url: None,
            notify_url: None,
            deps: vec![],
            auth_on,
            session_hours: 24,
        })
    }

    async fn auth_state() -> (AppState, std::path::PathBuf) {
        let path = std::env::temp_dir().join(format!(
            "d2x-metrics-test-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let db = crate::db::open(path.to_str().unwrap()).await.unwrap();
        let st = AppState {
            db,
            st: crate::engine::seatunnel::StClient::new("http://127.0.0.1:1".to_string()),
            native: Arc::new(crate::engine::native::Hub::new()),
            running: Default::default(),
            sem: Arc::new(tokio::sync::Semaphore::new(1)),
            gate: Arc::new(crate::engine::resource::Gate::new()),
            limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
            cfg: auth_settings(true),
        };
        (st, path)
    }

    async fn add_metric_user(st: &AppState, username: &str, role: &str) -> (i64, String) {
        let now = crate::db::now();
        let id = sqlx::query(
            "INSERT INTO app_user (username, password_hash, role, enabled, created_at, updated_at) \
             VALUES (?,?,?,?,?,?)",
        )
        .bind(username)
        .bind(crate::auth::hash_password("Tiger-Rain-2026!"))
        .bind(role)
        .bind(1i64)
        .bind(&now)
        .bind(&now)
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid();
        let token = crate::auth::create_session(&st.db, id, 24, "test", "127.0.0.1")
            .await
            .unwrap();
        (id, token)
    }

    async fn auth_call(
        app: &Router,
        method: Method,
        uri: &str,
        token: Option<&str>,
        body: Option<&str>,
    ) -> (StatusCode, String) {
        let mut req = Request::builder().method(method).uri(uri);
        if let Some(t) = token {
            req = req.header("authorization", format!("Bearer {t}"));
        }
        let req = match body {
            Some(b) => req
                .header("content-type", "application/json")
                .body(Body::from(b.to_string()))
                .unwrap(),
            None => req.body(Body::empty()).unwrap(),
        };
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&bytes).to_string())
    }

    fn metric_router(st: &AppState) -> Router {
        super::routes()
            .layer(from_fn_with_state(st.clone(), crate::api::auth::guard))
            .with_state(st.clone())
    }

    fn cleanup_db(path: &std::path::Path) {
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
    }

    #[tokio::test]
    async fn metrics_are_table_authorized_and_writes_are_admin_only() {
        let (st, path) = auth_state().await;
        let (admin_id, t_admin) = add_metric_user(&st, "m_admin", "admin").await;
        let (_editor_id, t_editor) = add_metric_user(&st, "m_editor", "editor").await;
        let (viewer_id, t_viewer) = add_metric_user(&st, "m_viewer", "viewer").await;
        let (_viewer2_id, t_viewer2) = add_metric_user(&st, "m_viewer2", "viewer").await;
        let app = metric_router(&st);

        // admin 建两个指标：一个 viewer 有 read 授权（t1），一个没有（secret.t2）
        let mk = |name: &str, model: &str| {
            json!({"name": name, "model": model, "expr": "COUNT(*)", "dims": [], "date_col": ""})
                .to_string()
        };
        let (s, b) = auth_call(
            &app,
            Method::POST,
            "/api/metrics",
            Some(&t_admin),
            Some(&mk("m_public", "warehouses.t1")),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "admin create: {b}");
        let m_public: i64 = serde_json::from_str::<serde_json::Value>(&b).unwrap()["id"]
            .as_i64()
            .unwrap();
        let (s, b) = auth_call(
            &app,
            Method::POST,
            "/api/metrics",
            Some(&t_admin),
            Some(&mk("m_secret", "secret.t2")),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "admin create secret: {b}");
        let m_secret: i64 = serde_json::from_str::<serde_json::Value>(&b).unwrap()["id"]
            .as_i64()
            .unwrap();
        // 给 viewer 只授权 warehouses.t1 的 read；viewer2 没有任何 perm；editor 默认可读。
        sqlx::query("INSERT INTO perm (user_id, conn_id, schema, tbl, action) VALUES (?,0,'warehouses','t1','read')")
            .bind(viewer_id)
            .execute(&st.db)
            .await
            .unwrap();
        let _ = admin_id;

        // --- 列表：viewer 只看到有 read 授权的指标；editor/admin 全量；viewer2 空 ---
        let items = |b: &str| -> Vec<String> {
            serde_json::from_str::<serde_json::Value>(b).unwrap()["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|m| m["name"].as_str().unwrap().to_string())
                .collect()
        };
        let (s, b) = auth_call(&app, Method::GET, "/api/metrics", Some(&t_viewer), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(
            items(&b),
            vec!["m_public"],
            "viewer 只能看到授权的指标: {b}"
        );
        let (s, b) = auth_call(&app, Method::GET, "/api/metrics", Some(&t_viewer2), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert!(items(&b).is_empty(), "viewer 无 perm 应为空: {b}");
        let (s, b) = auth_call(&app, Method::GET, "/api/metrics", Some(&t_editor), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(items(&b).len(), 2, "editor 默认可读全部元数据: {b}");
        let (s, b) = auth_call(&app, Method::GET, "/api/metrics", Some(&t_admin), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(items(&b).len(), 2);
        let (s, _b) = auth_call(&app, Method::GET, "/api/metrics", None, None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "匿名读指标列表必须 401");

        // --- 看 SQL：与查询同口径；未授权 viewer 不能借「只生成不执行」探测表名/口径 ---
        let (s, b) = auth_call(
            &app,
            Method::GET,
            &format!("/api/metrics/{m_public}/sql"),
            Some(&t_viewer),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK, "viewer 有授权可看 SQL: {b}");
        assert!(b.contains("warehouses") && b.contains("`t1`"), "{b}");
        let (s, b) = auth_call(
            &app,
            Method::GET,
            &format!("/api/metrics/{m_secret}/sql"),
            Some(&t_viewer),
            None,
        )
        .await;
        assert_eq!(
            s,
            StatusCode::FORBIDDEN,
            "viewer 对未授权表看 SQL 应 403: {b}"
        );
        let (s, b) = auth_call(
            &app,
            Method::GET,
            &format!("/api/metrics/{m_public}/sql"),
            Some(&t_viewer2),
            None,
        )
        .await;
        assert_eq!(
            s,
            StatusCode::FORBIDDEN,
            "无 perm 的 viewer 看 SQL 应 403: {b}"
        );
        let (s, b) = auth_call(
            &app,
            Method::GET,
            &format!("/api/metrics/{m_secret}/sql"),
            Some(&t_editor),
            None,
        )
        .await;
        assert_eq!(s, StatusCode::OK, "editor 默认可读: {b}");

        // --- 写操作 / 试算：editor、viewer 均 403（策略表 + handler 双重）---
        for (tok, label) in [(&t_editor, "editor"), (&t_viewer, "viewer")] {
            let body = mk("m_new", "warehouses.t1");
            let (s, b) =
                auth_call(&app, Method::POST, "/api/metrics", Some(tok), Some(&body)).await;
            assert_eq!(s, StatusCode::FORBIDDEN, "{label} create 应 403: {b}");
            let (s, b) = auth_call(
                &app,
                Method::PUT,
                &format!("/api/metrics/{m_public}"),
                Some(tok),
                Some(&body),
            )
            .await;
            assert_eq!(s, StatusCode::FORBIDDEN, "{label} update 应 403: {b}");
            let (s, b) = auth_call(
                &app,
                Method::DELETE,
                &format!("/api/metrics/{m_public}"),
                Some(tok),
                None,
            )
            .await;
            assert_eq!(s, StatusCode::FORBIDDEN, "{label} delete 应 403: {b}");
            let (s, b) = auth_call(
                &app,
                Method::POST,
                "/api/metrics/preview",
                Some(tok),
                Some(&mk("m_new", "warehouses.t1")),
            )
            .await;
            assert_eq!(s, StatusCode::FORBIDDEN, "{label} preview 应 403: {b}");
        }
        // admin 过了 handler 的 require_admin，走到「没有 Doris 连接」这一步（400），
        // 证明不是被 guard/handler 的权限检查挡住的。
        let (s, b) = auth_call(
            &app,
            Method::POST,
            "/api/metrics/preview",
            Some(&t_admin),
            Some(&mk("m_new", "warehouses.t1")),
        )
        .await;
        assert_eq!(
            s,
            StatusCode::BAD_REQUEST,
            "admin preview 应到达执行阶段: {b}"
        );
        assert!(b.contains("Doris 连接"), "{b}");

        // --- 查询：未授权 viewer 在查库前就 403 ---
        let (s, b) = auth_call(
            &app,
            Method::POST,
            &format!("/api/metrics/{m_public}/query"),
            Some(&t_viewer2),
            Some("{}"),
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN, "无 perm viewer 查询应 403: {b}");
        assert!(b.contains("读取权限"), "{b}");

        // --- 列脱敏 fail-closed：先取脱敏配置，失败 500 且不执行查询 ---
        // 配置表正常时：viewer 通过授权与脱敏步骤，到「没有 Doris 连接」才 400。
        let (s, b) = auth_call(
            &app,
            Method::POST,
            &format!("/api/metrics/{m_public}/query"),
            Some(&t_viewer),
            Some("{}"),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "配置表正常时应到执行阶段: {b}");
        assert!(b.contains("Doris 连接"), "{b}");
        // 弄坏 column_mask 表（模拟脱敏配置读不出来）：非 admin 查询必须在执行前失败。
        sqlx::query("DROP TABLE column_mask")
            .execute(&st.db)
            .await
            .unwrap();
        let (s, b) = auth_call(
            &app,
            Method::POST,
            &format!("/api/metrics/{m_public}/query"),
            Some(&t_viewer),
            Some("{}"),
        )
        .await;
        assert_eq!(
            s,
            StatusCode::INTERNAL_SERVER_ERROR,
            "脱敏配置读不到必须 500: {b}"
        );
        assert!(b.contains("脱敏"), "错误应说明脱敏配置失败: {b}");
        let (s, b) = auth_call(
            &app,
            Method::POST,
            &format!("/api/metrics/{m_secret}/query"),
            Some(&t_editor),
            Some("{}"),
        )
        .await;
        assert_eq!(
            s,
            StatusCode::INTERNAL_SERVER_ERROR,
            "editor 查询同样要求脱敏成功: {b}"
        );
        // admin 不受列脱敏约束：配置表坏了也照常走执行阶段（400 没有 Doris 连接）。
        let (s, b) = auth_call(
            &app,
            Method::POST,
            &format!("/api/metrics/{m_public}/query"),
            Some(&t_admin),
            Some("{}"),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "admin 不依赖 column_mask: {b}");
        assert!(b.contains("Doris 连接"), "{b}");

        cleanup_db(&path);
    }

    /// 第二轮复审 P1：指标查询的授权、列脱敏、执行必须绑定同一条真实 Doris 连接。
    ///
    /// 这里构造一条非 Doris 连接（id=1）和一条 Doris 连接（id=2），证明：
    /// - 全局 `perm` / 全局 `column_mask`（conn_id=0）继续生效；
    /// - 具体 Doris 连接（id=2）上的 `perm` / `column_mask` 真正生效；
    /// - 同一列同时有全局与连接级脱敏时，连接级规则覆盖全局；
    /// - 其它连接（id=1）上的 `perm` 不会给实际 Doris 连接（id=2）放行。
    #[tokio::test]
    async fn metrics_use_the_resolved_doris_connection_for_perms_and_masks() {
        let (st, path) = auth_state().await;
        let ts = crate::db::now();
        // 先用一条 mysql 连接占掉 id=1，确保实现不是碰巧写死「第一条连接」或 id=1。
        sqlx::query(
            "INSERT INTO conn (name, kind, host, port, username, password, created_at, updated_at) \
             VALUES ('legacy-mysql','mysql','127.0.0.1',3306,'u','p',?,?)",
        )
        .bind(&ts)
        .bind(&ts)
        .execute(&st.db)
        .await
        .unwrap();
        let doris_id = sqlx::query(
            "INSERT INTO conn (name, kind, host, port, username, password, created_at, updated_at) \
             VALUES ('metrics-doris','doris','127.0.0.1',1,'u','p',?,?)",
        )
        .bind(&ts)
        .bind(&ts)
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid();
        assert_eq!(doris_id, 2);
        assert_eq!(
            doris_conn_id(&st).await.unwrap(),
            Some(doris_id),
            "必须解析到 id 最小的 Doris 连接，而不是任意连接"
        );

        let (_admin_id, t_admin) = add_metric_user(&st, "m2_admin", "admin").await;
        let (viewer_global_id, t_global) = add_metric_user(&st, "m2_global", "viewer").await;
        let (viewer_conn_id, t_conn) = add_metric_user(&st, "m2_conn", "viewer").await;
        let (viewer_other_id, t_other) = add_metric_user(&st, "m2_other", "viewer").await;
        let app = metric_router(&st);

        // 建指标 warehouses.t1
        let (s, b) = auth_call(
            &app,
            Method::POST,
            "/api/metrics",
            Some(&t_admin),
            Some(&json!({"name":"m2_conn_metric","model":"warehouses.t1","expr":"COUNT(*)","dims":[],"date_col":""}).to_string()),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "admin create: {b}");
        let mid: i64 = serde_json::from_str::<serde_json::Value>(&b).unwrap()["id"]
            .as_i64()
            .unwrap();

        // viewer_global：只有全局 perm(conn_id=0)；viewer_conn：只有实际 Doris 连接 perm；
        // viewer_other：只有另一条连接（id=1）的 perm。
        for (uid, cid) in [
            (viewer_global_id, 0i64),
            (viewer_conn_id, doris_id),
            (viewer_other_id, 1i64),
        ] {
            sqlx::query(
                "INSERT INTO perm (user_id, conn_id, schema, tbl, action) VALUES (?,?,'warehouses','t1','read')",
            )
            .bind(uid)
            .bind(cid)
            .execute(&st.db)
            .await
            .unwrap();
        }

        // 列表可见性：全局规则仍生效；实际连接上的规则也生效；其它连接的规则不放行。
        let names = |b: &str| -> Vec<String> {
            serde_json::from_str::<serde_json::Value>(b).unwrap()["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|m| m["name"].as_str().unwrap().to_string())
                .collect()
        };
        for (tok, label, should_see) in [
            (&t_global, "全局 perm", true),
            (&t_conn, "实际 Doris 连接 perm", true),
            (&t_other, "其它连接 perm", false),
        ] {
            let (s, b) = auth_call(&app, Method::GET, "/api/metrics", Some(tok), None).await;
            assert_eq!(s, StatusCode::OK, "{label}: {b}");
            let got = names(&b);
            assert_eq!(
                got.contains(&"m2_conn_metric".to_string()),
                should_see,
                "{label} 可见性不符: {b}"
            );
        }

        // 查询鉴权：其它连接 perm → 403；全局 / 实际连接 perm → 通过授权与脱敏，
        // 到达执行阶段（测试连接 127.0.0.1:1 拒绝连接 → 500「指标查询失败」）。
        let query = format!("/api/metrics/{mid}/query");
        let (s, b) = auth_call(&app, Method::POST, &query, Some(&t_other), Some("{}")).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "其它连接 perm 不应放行: {b}");
        for (tok, label) in [(&t_global, "全局 perm"), (&t_conn, "实际 Doris 连接 perm")] {
            let (s, b) = auth_call(&app, Method::POST, &query, Some(tok), Some("{}")).await;
            assert_eq!(
                s,
                StatusCode::INTERNAL_SERVER_ERROR,
                "{label} 应通过鉴权并到执行阶段: {b}"
            );
            assert!(b.contains("指标查询失败"), "{label}: {b}");
        }

        let viewer_conn = User {
            id: viewer_conn_id,
            username: "m2_conn".into(),
            role: "viewer".into(),
            enabled: true,
        };
        let cols = vec!["NETWR".to_string()];
        let raw = vec![vec!["12345".to_string()]];

        // ① 只有全局脱敏（conn_id=0）：解析到实际 Doris 连接后仍必须打码。
        sqlx::query(
            "INSERT INTO column_mask (conn_id, schema, tbl, column, mask) VALUES (0,'warehouses','t1','NETWR','full')",
        )
        .execute(&st.db)
        .await
        .unwrap();
        let masks = masks_for_metric(&st, Some(&viewer_conn), doris_id, "warehouses", "t1")
            .await
            .unwrap();
        assert_eq!(masks.get("NETWR").map(String::as_str), Some("full"));
        assert_eq!(
            mask_rows(&cols, raw.clone(), &masks),
            vec![vec!["***".to_string()]]
        );

        // ② 只有指定 Doris 连接上的脱敏规则：必须生效。
        sqlx::query("DELETE FROM column_mask")
            .execute(&st.db)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO column_mask (conn_id, schema, tbl, column, mask) VALUES (?,'warehouses','t1','NETWR','amount')",
        )
        .bind(doris_id)
        .execute(&st.db)
        .await
        .unwrap();
        let masks = masks_for_metric(&st, Some(&viewer_conn), doris_id, "warehouses", "t1")
            .await
            .unwrap();
        assert_eq!(masks.get("NETWR").map(String::as_str), Some("amount"));
        assert_eq!(
            mask_rows(&cols, raw.clone(), &masks),
            vec![vec!["0".to_string()]]
        );
        // 同一套配置按另一条连接（id=1）查，不应命中 id=2 的规则。
        let other_masks = masks_for_metric(&st, Some(&viewer_conn), 1, "warehouses", "t1")
            .await
            .unwrap();
        assert!(
            other_masks.is_empty(),
            "连接级规则不能串到别的连接: {other_masks:?}"
        );

        // ③ 全局 + 指定连接同时配置：指定连接规则覆盖全局。
        sqlx::query(
            "INSERT INTO column_mask (conn_id, schema, tbl, column, mask) VALUES (0,'warehouses','t1','NETWR','full')",
        )
        .execute(&st.db)
        .await
        .unwrap();
        let masks = masks_for_metric(&st, Some(&viewer_conn), doris_id, "warehouses", "t1")
            .await
            .unwrap();
        assert_eq!(
            masks.get("NETWR").map(String::as_str),
            Some("amount"),
            "连接级规则应覆盖全局规则: {masks:?}"
        );
        assert_eq!(
            mask_rows(&cols, raw.clone(), &masks),
            vec![vec!["0".to_string()]]
        );

        // admin 保持豁免：不查脱敏规则，原样返回。
        let admin = User {
            id: _admin_id,
            username: "m2_admin".into(),
            role: "admin".into(),
            enabled: true,
        };
        let admin_masks = masks_for_metric(&st, Some(&admin), doris_id, "warehouses", "t1")
            .await
            .unwrap();
        assert!(admin_masks.is_empty());
        assert_eq!(
            mask_rows(&cols, raw, &admin_masks),
            vec![vec!["12345".to_string()]]
        );

        cleanup_db(&path);
    }

    #[test]
    fn masked_column_cannot_be_used_as_a_temporary_filter_key() {
        let filters = BTreeMap::from([("`NETWR`".to_string(), "100".to_string())]);
        let masks = std::collections::HashMap::from([("NETWR".to_string(), "amount".to_string())]);
        assert_eq!(
            masked_filter_column(&filters, &masks).as_deref(),
            Some("NETWR")
        );
        let safe = BTreeMap::from([("VBELN".to_string(), "100".to_string())]);
        assert_eq!(masked_filter_column(&safe, &masks), None);
    }
}
