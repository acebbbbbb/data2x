//! 质量门禁的 HTTP 面：检查项 CRUD、单条立刻执行、结果查询、汇总。
//!
//! 契约（见 docs/CHANGES_V080.md）：
//! - `GET/POST /api/quality/checks`、`PUT/DELETE /api/quality/checks/{id}`
//! - `POST /api/quality/checks/{id}/run` → 立刻跑一条（不属于任何运行，job_id/run_id=0）
//! - `GET /api/quality/results?limit=100&check_id=` → 原始结果
//! - `GET /api/quality/summary` → 每个检查的最近一次结果
//!
//! 设计取舍：
//! 1. 定义的合法性（kind、params、severity）在入口就挡掉，返回 400。库里的历史定义
//!    万一是坏的，执行时只会记一条失败结果，不会让整个 API 500。
//! 2. 真正跑 SQL 的逻辑全在 `engine::quality`，这里只做参数解析与落库，
//!    这样「断言语义」只有一处实现，改门禁规则不用两处同步。
//! 3. summary 不做花哨 SQL：每条 check 单独取 `ORDER BY id DESC LIMIT 1`。
//!    检查项通常几十条，循环查询比一段没人敢改的窗口函数/相关子查询更好维护。

use crate::engine::quality::{self, CheckRow};
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::{
    extract::{Path, Query, State},
    routing::{get, post, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::Row;

/// 门禁相关路由。`api/mod.rs` 已经把这个 Router merge 进控制面，不要重复挂。
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/quality/checks", get(list_checks).post(create_check))
        .route(
            "/api/quality/checks/{id}",
            put(update_check).delete(delete_check),
        )
        .route("/api/quality/checks/{id}/run", post(run_check))
        .route("/api/quality/results", get(list_results))
        .route("/api/quality/summary", get(summary))
}

/// 检查项对外形状。`params` 原样透传 JSON 字符串（前端自己 parse，后端不解释）。
#[derive(Debug, Serialize)]
struct CheckOut {
    id: i64,
    name: String,
    kind: String,
    table_name: String,
    column_name: String,
    params: String,
    severity: String,
    enabled: bool,
    /// 定时执行的间隔（分钟）；0 = 只在任务跑完后执行
    interval_mins: i64,
    last_run_ts: i64,
    created_at: String,
    updated_at: String,
}

impl CheckOut {
    fn from_row(r: &sqlx::sqlite::SqliteRow) -> Self {
        Self {
            id: r.get("id"),
            name: r.get("name"),
            kind: r.get("kind"),
            table_name: r.get("table_name"),
            column_name: r.get("column_name"),
            params: r.get("params"),
            severity: r.get("severity"),
            enabled: r.get::<i64, _>("enabled") != 0,
            interval_mins: r.get("interval_mins"),
            last_run_ts: r.get("last_run_ts"),
            created_at: r.get("created_at"),
            updated_at: r.get("updated_at"),
        }
    }
}

/// 新增 / 修改的入参。`params` 既接受 JSON 文本（契约里就是 TEXT），也接受直接传对象，
/// 免得前端为了拼字符串再做一次 stringify；两种都会归一成同样的 JSON 文本存库。
#[derive(Debug, Deserialize)]
struct CheckBody {
    name: String,
    kind: String,
    table_name: String,
    #[serde(default)]
    column_name: String,
    #[serde(default)]
    params: Option<Value>,
    #[serde(default)]
    severity: Option<String>,
    /// 修改时省略表示「保持原值」，新增时省略表示启用
    #[serde(default)]
    enabled: Option<bool>,
    /// 定时执行的间隔（分钟）：0 或省略 = 只在任务跑完后执行
    #[serde(default)]
    interval_mins: Option<i64>,
}

/// 归一化后的定义（已校验，可直接写库）。
struct Definition {
    name: String,
    kind: String,
    table_name: String,
    column_name: String,
    params: String,
    severity: String,
    enabled: Option<bool>,
    interval_mins: i64,
}

impl CheckBody {
    /// 校验并归一：非法 kind / params 解析失败 / 空名字都返回 400。
    fn into_definition(self) -> ApiResult<Definition> {
        let name = self.name.trim().to_string();
        if name.is_empty() {
            return Err(ApiError::bad_request("检查名不能为空"));
        }
        let table_name = self.table_name.trim().to_string();
        if table_name.is_empty() {
            return Err(ApiError::bad_request(
                "目标表不能为空（可写 table 或 db.table）",
            ));
        }
        // kind 统一成小写再存，执行时就不会出现 ROW_COUNT 这种「看起来对但匹配不上」的值
        let kind = quality::normalize_kind(&self.kind)
            .map_err(|e| ApiError::bad_request(format!("{e:#}")))?
            .to_string();
        let column_name = self.column_name.trim().to_string();
        let params = normalize_params(self.params)?;
        // 用引擎的校验做二次把关：缺 column / 缺 values / 缺 max_lag_days 都在这里 400，
        // 而不是等真跑的时候才变成一条失败结果。
        quality::validate_definition(&kind, &column_name, &params)
            .map_err(|e| ApiError::bad_request(format!("{e:#}")))?;
        let severity = self
            .severity
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "warn".to_string());
        if severity != "warn" && severity != "error" {
            return Err(ApiError::bad_request(
                "severity 只能是 warn 或 error（warn 只记结果，error 会把运行标红）",
            ));
        }
        let interval_mins = self.interval_mins.unwrap_or(0);
        if !(0..=10080).contains(&interval_mins) {
            return Err(ApiError::bad_request(
                "interval_mins 必须在 0..=10080 之间（0 表示不定时；10080 = 7 天）",
            ));
        }
        if interval_mins > 0 && interval_mins < 5 {
            return Err(ApiError::bad_request(
                "interval_mins 最小 5 分钟：断言要查 Doris，太密会把库打满",
            ));
        }
        Ok(Definition {
            name,
            kind,
            table_name,
            column_name,
            params,
            severity,
            enabled: self.enabled,
            interval_mins,
        })
    }
}

/// params 归一成 JSON 文本：缺省 `{}`，字符串必须是合法 JSON，对象/数组直接序列化。
fn normalize_params(v: Option<Value>) -> ApiResult<String> {
    match v {
        None | Some(Value::Null) => Ok("{}".to_string()),
        Some(Value::String(s)) => {
            let s = s.trim().to_string();
            if s.is_empty() {
                return Ok("{}".to_string());
            }
            serde_json::from_str::<Value>(&s)
                .map_err(|e| ApiError::bad_request(format!("params 不是合法 JSON：{e}")))?;
            Ok(s)
        }
        // 前端直接丢对象过来也接受，省一层手工 stringify
        Some(v @ Value::Object(_)) | Some(v @ Value::Array(_)) => Ok(v.to_string()),
        Some(other) => Err(ApiError::bad_request(format!(
            "params 必须是 JSON 对象/数组或其文本，收到 {other}"
        ))),
    }
}

const CHECK_COLS: &str =
    "id, name, kind, table_name, column_name, params, severity, enabled, interval_mins, last_run_ts, created_at, updated_at";

// ---------------------------------------------------------------------------
// 检查项 CRUD
// ---------------------------------------------------------------------------

async fn list_checks(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query(&format!(
        "SELECT {CHECK_COLS} FROM quality_check ORDER BY id"
    ))
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let items: Vec<CheckOut> = rows.iter().map(CheckOut::from_row).collect();
    Ok(Json(json!({ "items": items })))
}

async fn create_check(
    State(st): State<AppState>,
    Json(body): Json<CheckBody>,
) -> ApiResult<Json<Value>> {
    let d = body.into_definition()?;
    let res = sqlx::query(
        "INSERT INTO quality_check (name, kind, table_name, column_name, params, severity, enabled, interval_mins, created_at, updated_at) \
         VALUES (?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&d.name)
    .bind(&d.kind)
    .bind(&d.table_name)
    .bind(&d.column_name)
    .bind(&d.params)
    .bind(&d.severity)
    .bind(d.enabled.unwrap_or(true) as i64)
    .bind(d.interval_mins)
    .bind(crate::db::now())
    .bind(crate::db::now())
    .execute(&st.db)
    .await
    .api_err()?;
    let id = res.last_insert_rowid();
    Ok(Json(
        json!({ "ok": true, "id": id, "item": fetch_check(&st, id).await? }),
    ))
}

async fn update_check(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(body): Json<CheckBody>,
) -> ApiResult<Json<Value>> {
    let old = fetch_check(&st, id).await?;
    let d = body.into_definition()?;
    // enabled 省略时保留原值：PUT 的语义是「整体替换」，但前端编辑表单不一定带开关
    let enabled = d.enabled.unwrap_or(old.enabled);
    sqlx::query(
        "UPDATE quality_check SET name=?, kind=?, table_name=?, column_name=?, params=?, severity=?, enabled=?, interval_mins=?, updated_at=? WHERE id=?",
    )
    .bind(&d.name)
    .bind(&d.kind)
    .bind(&d.table_name)
    .bind(&d.column_name)
    .bind(&d.params)
    .bind(&d.severity)
    .bind(enabled as i64)
    .bind(d.interval_mins)
    .bind(crate::db::now())
    .bind(id)
    .execute(&st.db)
    .await
    .api_err()?;
    Ok(Json(
        json!({ "ok": true, "item": fetch_check(&st, id).await? }),
    ))
}

async fn delete_check(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<Value>> {
    // quality_result 有 ON DELETE CASCADE，删检查项会连带清掉它的历史结果
    let res = sqlx::query("DELETE FROM quality_check WHERE id = ?")
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    if res.rows_affected() == 0 {
        return Err(ApiError::not_found(format!("检查 {id} 不存在")));
    }
    Ok(Json(json!({ "ok": true })))
}

async fn fetch_check(st: &AppState, id: i64) -> ApiResult<CheckOut> {
    let r = sqlx::query(&format!(
        "SELECT {CHECK_COLS} FROM quality_check WHERE id = ?"
    ))
    .bind(id)
    .fetch_optional(&st.db)
    .await
    .api_err()?
    .ok_or_else(|| ApiError::not_found(format!("检查 {id} 不存在")))?;
    Ok(CheckOut::from_row(&r))
}

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

/// 立刻执行一条检查。job_id/run_id 传 0：手动跑不是某次同步的一部分，
/// 结果照样落库（方便在结果页看到「我刚才试的那一下」），但不写 run_event、不动 run。
async fn run_check(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<Value>> {
    // 先确认存在，才能把「不存在」和「Doris 连不上」区分成 404 / 400
    let check = fetch_check(&st, id).await?;
    let o = quality::run_one(&st, check.id, 0, 0)
        .await
        .map_err(|e| ApiError::bad_request(format!("{e:#}")))?;
    Ok(Json(json!({
        "ok": o.ok,
        "value": o.value,
        "expect": o.expect,
        "message": o.message,
    })))
}

// ---------------------------------------------------------------------------
// 结果
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct ResultQuery {
    /// 用 String 接再手工解析：前端把「未选择」渲染成 `check_id=`（空串）时，
    /// 直接 `Option<i64>` 会 400，而空串语义上就是「不筛」。
    limit: Option<String>,
    check_id: Option<String>,
}

async fn list_results(
    State(st): State<AppState>,
    Query(q): Query<ResultQuery>,
) -> ApiResult<Json<Value>> {
    // limit 上限 1000：结果表会越攒越多，给个硬上限免得一次拉爆浏览器
    let limit = match q.limit.as_deref().map(str::trim) {
        None | Some("") => 100,
        Some(s) => s
            .parse::<i64>()
            .map_err(|_| ApiError::bad_request(format!("limit 不是整数：{s}")))?
            .clamp(1, 1000),
    };
    let check_id = match q.check_id.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(s) => Some(
            s.parse::<i64>()
                .map_err(|_| ApiError::bad_request(format!("check_id 不是整数：{s}")))?,
        ),
    };
    let rows = match check_id {
        Some(cid) => {
            sqlx::query(
                "SELECT id, check_id, job_id, run_id, at, ok, value, expect, message \
                 FROM quality_result WHERE check_id = ? ORDER BY id DESC LIMIT ?",
            )
            .bind(cid)
            .bind(limit)
            .fetch_all(&st.db)
            .await
        }
        None => {
            sqlx::query(
                "SELECT id, check_id, job_id, run_id, at, ok, value, expect, message \
                 FROM quality_result ORDER BY id DESC LIMIT ?",
            )
            .bind(limit)
            .fetch_all(&st.db)
            .await
        }
    }
    .api_err()?;
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<i64, _>("id"),
                "check_id": r.get::<i64, _>("check_id"),
                "job_id": r.get::<i64, _>("job_id"),
                "run_id": r.get::<i64, _>("run_id"),
                "at": r.get::<String, _>("at"),
                "ok": r.get::<i64, _>("ok") != 0,
                "value": r.get::<String, _>("value"),
                "expect": r.get::<String, _>("expect"),
                "message": r.get::<String, _>("message"),
            })
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

/// 每条检查的最近一次结果。没有结果时返回 null，前端显示「未执行」。
async fn summary(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let checks = sqlx::query(&format!(
        "SELECT {CHECK_COLS} FROM quality_check ORDER BY id"
    ))
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let mut items = Vec::with_capacity(checks.len());
    for r in &checks {
        let c = CheckOut::from_row(r);
        // 单条取最近结果：走主键倒序，结果表再大也只是索引上一次 seek
        let last = sqlx::query(
            "SELECT at, ok, value, expect, message FROM quality_result \
             WHERE check_id = ? ORDER BY id DESC LIMIT 1",
        )
        .bind(c.id)
        .fetch_optional(&st.db)
        .await
        .api_err()?;
        let (last_ok, last_at, last_value, last_message, last_expect) = match &last {
            Some(r) => (
                Some(r.get::<i64, _>("ok") != 0),
                Some(r.get::<String, _>("at")),
                Some(r.get::<String, _>("value")),
                Some(r.get::<String, _>("message")),
                Some(r.get::<String, _>("expect")),
            ),
            None => (None, None, None, None, None),
        };
        items.push(json!({
            "check_id": c.id,
            "name": c.name,
            "kind": c.kind,
            "table_name": c.table_name,
            "column_name": c.column_name,
            "severity": c.severity,
            "enabled": c.enabled,
            "last_ok": last_ok,
            "last_at": last_at,
            "last_value": last_value,
            "last_expect": last_expect,
            "last_message": last_message,
        }));
    }
    Ok(Json(json!({ "items": items })))
}

// ---------------------------------------------------------------------------
// 让 CheckRow 的构造在本模块可见（engine 里的执行路径复用同样的列）
// ---------------------------------------------------------------------------

#[allow(dead_code)]
fn check_row_of(r: &sqlx::sqlite::SqliteRow) -> CheckRow {
    CheckRow::from_row(r)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn params_normalization() {
        // 缺省 / 空串 → {}
        assert_eq!(normalize_params(None).unwrap(), "{}");
        assert_eq!(normalize_params(Some(Value::Null)).unwrap(), "{}");
        assert_eq!(
            normalize_params(Some(Value::String("  ".into()))).unwrap(),
            "{}"
        );
        // 合法 JSON 文本原样保留（去掉首尾空白）
        assert_eq!(
            normalize_params(Some(Value::String(r#" {"min":1} "#.into()))).unwrap(),
            r#"{"min":1}"#
        );
        // 非法 JSON 文本 → 400（这是契约里明确要求的入口校验）
        assert!(normalize_params(Some(Value::String("{oops".into()))).is_err());
        // 直接给对象也接受，序列化后存
        let v = serde_json::from_str::<Value>(r#"{"max":2}"#).unwrap();
        assert_eq!(normalize_params(Some(v)).unwrap(), r#"{"max":2}"#);
        // 数字/布尔不是 params 的合理形态
        assert!(normalize_params(Some(json!(1))).is_err());
    }

    #[test]
    fn body_validation_rejects_bad_kind_and_missing_params() {
        let mk = |kind: &str, params: Option<Value>, severity: Option<&str>| CheckBody {
            name: "n".into(),
            kind: kind.into(),
            table_name: "t".into(),
            column_name: "c".into(),
            params,
            severity: severity.map(str::to_string),
            enabled: None,
            interval_mins: None,
        };
        // 合法：row_count，params 给对象
        assert!(mk("row_count", Some(json!({"min": 0})), None)
            .into_definition()
            .is_ok());
        // 非法 kind → 400
        assert!(mk("no_such_kind", None, None).into_definition().is_err());
        // freshness 缺 max_lag_days → 400
        assert!(mk("freshness", None, None).into_definition().is_err());
        // severity 只允许 warn/error
        assert!(mk("row_count", None, Some("fatal"))
            .into_definition()
            .is_err());
        // 空名字 → 400
        let mut b = mk("row_count", None, None);
        b.name = "   ".into();
        assert!(b.into_definition().is_err());
        // 大写 kind 会被归一成小写
        let d = mk("ROW_COUNT", None, None).into_definition().unwrap();
        assert_eq!(d.kind, "row_count");
        assert_eq!(d.severity, "warn");
    }

    /// 控制面路由装配时，路径重复/非法会直接 panic（axum 的 merge 冲突检测）。
    /// 这个测试保证 quality 的五条路由和既有路由不撞车——挂在 `api/mod.rs` 里出错的话，
    /// 是整个服务起不来，不是某个接口 404。
    #[test]
    fn routes_mount_without_conflict() {
        let _ = crate::api::routes_control();
    }
}
