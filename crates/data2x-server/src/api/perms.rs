//! 表级授权 + 列级脱敏的 HTTP 面。
//!
//! 契约：
//! - `GET /api/perms?user_id=` → 某个用户的授权列表（仅 admin）
//! - `PUT /api/perms/{user_id}` → 全量替换该用户的授权（仅 admin）
//! - `GET /api/perms/me` → 当前登录用户的生效权限（所有角色都能看自己）
//!
//! 设计取舍：
//! 1. PUT 用「全量替换」而不是逐条增删：权限页天然是「勾选一张表 / 取消一张表」
//!    的集合编辑器，前端每次提交完整集合比维护增删接口简单，也不会出现前端状态
//!    和库里状态对不上。事务里先 DELETE 再 INSERT，中途失败整体回滚，不会出现
//!    「删光了但没插进去」的裸奔窗口。
//! 2. `column_mask` 的 DDL 没有 user_id——列脱敏是全局策略（admin 不受约束），
//!    所以 PUT 里的 masks 替换的是**全局**脱敏表，不是该用户的私有配置。
//!    前端每次 PUT 必须带全量 masks，否则会把别处配好的脱敏一起清掉。
//! 3. admin 不允许被配置表权限：admin 本来就绕过 perm，写进去只会造成
//!    「看起来被限制了」的误解，直接 400「管理员不受表权限约束」。

use crate::api::auth::user_of;
use crate::auth::User;
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// 允许的授权动作；与 `perm.action` 的取值一致。
const ACTIONS: [&str; 2] = ["read", "write"];

/// 允许的脱敏方式；与 `mask_value` 支持的实现一致。
const MASK_KINDS: [&str; 5] = ["full", "phone", "id", "amount", "hash"];

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/perms", get(list_perms))
        .route("/api/perms/me", get(my_perms))
        .route("/api/perms/{user_id}", put(replace_perms))
}

/// 一条表级授权（同时也是响应形状）。
#[derive(Debug, Serialize)]
struct TableGrant {
    conn_id: i64,
    schema: String,
    tbl: String,
    action: String,
}

/// 一条列级脱敏配置（同时也是响应形状）。
#[derive(Debug, Serialize)]
struct MaskGrant {
    conn_id: i64,
    schema: String,
    tbl: String,
    column: String,
    mask: String,
}

#[derive(Debug, Deserialize)]
struct PermBody {
    /// 缺省字段按空数组处理，等价于「清空这一类授权」——前端每次必须提交全量。
    #[serde(default)]
    tables: Vec<TableIn>,
    #[serde(default)]
    masks: Vec<MaskIn>,
}

#[derive(Debug, Deserialize)]
struct TableIn {
    /// 0 = 所有连接（与 DDL 默认值一致，省略也按 0 处理）
    #[serde(default)]
    conn_id: i64,
    #[serde(default)]
    schema: String,
    #[serde(default)]
    tbl: String,
    #[serde(default)]
    action: String,
}

#[derive(Debug, Deserialize)]
struct MaskIn {
    #[serde(default)]
    conn_id: i64,
    #[serde(default)]
    schema: String,
    #[serde(default)]
    tbl: String,
    #[serde(default)]
    column: String,
    #[serde(default)]
    mask: String,
}

#[derive(Debug, Deserialize)]
struct PermQuery {
    user_id: Option<i64>,
}

/// 取当前登录用户；没登录返回 401（守卫之外再兜一层，防止路由被单独挂载）。
/// 会话查询本身失败（DB 错）按 fail-closed 返回 500，不能当作「未登录」以外的
/// 正常情况继续执行；角色检查仍由 `need_admin` / 集中策略表负责。
async fn current(st: &AppState, h: &HeaderMap) -> ApiResult<User> {
    match user_of(st, h).await {
        Ok(Some(u)) => Ok(u),
        Ok(None) => Err(ApiError::new(StatusCode::UNAUTHORIZED, "未登录")),
        Err(e) => {
            tracing::error!(error = %e, "权限接口查询会话失败，拒绝请求");
            Err(ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "会话校验失败，请稍后重试",
            ))
        }
    }
}

fn need_admin(u: &User) -> ApiResult<()> {
    if u.role == "admin" {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "只有管理员能管理表权限",
        ))
    }
}

/// 校验目标用户存在并返回其角色。不存在给 404，而不是静默返回空列表——
/// 前端把 user_id 拼错时应该立刻发现，而不是以为「这个用户没有授权」。
async fn target_role(st: &AppState, user_id: i64) -> ApiResult<String> {
    let row: Option<(String,)> = sqlx::query_as("SELECT role FROM app_user WHERE id = ?")
        .bind(user_id)
        .fetch_optional(&st.db)
        .await
        .api_err()?;
    row.map(|(role,)| role)
        .ok_or_else(|| ApiError::not_found(format!("用户 {user_id} 不存在")))
}

async fn tables_of(st: &AppState, user_id: i64) -> ApiResult<Vec<TableGrant>> {
    let rows: Vec<(i64, String, String, String)> = sqlx::query_as(
        "SELECT conn_id, schema, tbl, action FROM perm WHERE user_id = ? \
         ORDER BY conn_id, schema, tbl, action",
    )
    .bind(user_id)
    .fetch_all(&st.db)
    .await
    .api_err()?;
    Ok(rows
        .into_iter()
        .map(|(conn_id, schema, tbl, action)| TableGrant {
            conn_id,
            schema,
            tbl,
            action,
        })
        .collect())
}

async fn masks_all(st: &AppState) -> ApiResult<Vec<MaskGrant>> {
    let rows: Vec<(i64, String, String, String, String)> = sqlx::query_as(
        "SELECT conn_id, schema, tbl, column, mask FROM column_mask \
         ORDER BY conn_id, schema, tbl, column",
    )
    .fetch_all(&st.db)
    .await
    .api_err()?;
    Ok(rows
        .into_iter()
        .map(|(conn_id, schema, tbl, column, mask)| MaskGrant {
            conn_id,
            schema,
            tbl,
            column,
            mask,
        })
        .collect())
}

/// `GET /api/perms?user_id=`：某个用户被显式授权了什么（仅 admin 可看别人的）。
async fn list_perms(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PermQuery>,
) -> ApiResult<Json<Value>> {
    let me = current(&st, &headers).await?;
    need_admin(&me)?;
    let Some(user_id) = q.user_id else {
        return Err(ApiError::bad_request("缺少 user_id"));
    };
    target_role(&st, user_id).await?;
    let tables = tables_of(&st, user_id).await?;
    let masks = masks_all(&st).await?;
    Ok(Json(json!({
        "user_id": user_id,
        "tables": tables,
        "masks": masks,
    })))
}

/// 入参校验：非法值在写库前就挡掉，避免事务里做到一半才失败。
fn norm_table(t: TableIn) -> ApiResult<TableGrant> {
    if t.conn_id < 0 {
        return Err(ApiError::bad_request(
            "conn_id 不能为负数（0 表示所有连接）",
        ));
    }
    let schema = t.schema.trim().to_string();
    let tbl = t.tbl.trim().to_string();
    if schema.is_empty() || tbl.is_empty() {
        return Err(ApiError::bad_request(
            "tables 里的 schema / tbl 不能为空（匹配所有库表请写 \"*\"）",
        ));
    }
    let action = t.action.trim().to_ascii_lowercase();
    if !ACTIONS.contains(&action.as_str()) {
        return Err(ApiError::bad_request(format!(
            "action 只能是 read 或 write，收到 \"{action}\""
        )));
    }
    Ok(TableGrant {
        conn_id: t.conn_id,
        schema,
        tbl,
        action,
    })
}

fn norm_mask(m: MaskIn) -> ApiResult<MaskGrant> {
    if m.conn_id < 0 {
        return Err(ApiError::bad_request(
            "masks 里的 conn_id 不能为负数（0 表示所有连接）",
        ));
    }
    let schema = m.schema.trim().to_string();
    let tbl = m.tbl.trim().to_string();
    let column = m.column.trim().to_string();
    if schema.is_empty() || tbl.is_empty() || column.is_empty() {
        return Err(ApiError::bad_request(
            "masks 里的 schema / tbl / column 都不能为空（脱敏必须精确到列，不支持通配）",
        ));
    }
    let mask = m.mask.trim().to_ascii_lowercase();
    if !MASK_KINDS.contains(&mask.as_str()) {
        return Err(ApiError::bad_request(format!(
            "mask 只能是 {} 之一，收到 \"{mask}\"",
            MASK_KINDS.join("/")
        )));
    }
    Ok(MaskGrant {
        conn_id: m.conn_id,
        schema,
        tbl,
        column,
        mask,
    })
}

/// `PUT /api/perms/{user_id}`：全量替换该用户的 `perm`，并全量替换全局 `column_mask`。
async fn replace_perms(
    State(st): State<AppState>,
    headers: HeaderMap,
    Path(user_id): Path<i64>,
    Json(body): Json<PermBody>,
) -> ApiResult<Json<Value>> {
    let me = current(&st, &headers).await?;
    need_admin(&me)?;

    let role = target_role(&st, user_id).await?;
    if role == "admin" {
        // admin 绕过所有表权限，写进去没有意义，还会让页面误以为他被限制住了
        return Err(ApiError::bad_request("管理员不受表权限约束"));
    }

    // 先全量校验，再开事务：只要有一条非法就整体 400，库里保持原样
    let tables: Vec<TableGrant> = body
        .tables
        .into_iter()
        .map(norm_table)
        .collect::<ApiResult<_>>()?;
    let masks: Vec<MaskGrant> = body
        .masks
        .into_iter()
        .map(norm_mask)
        .collect::<ApiResult<_>>()?;

    let mut tx = st.db.begin().await.api_err()?;
    sqlx::query("DELETE FROM perm WHERE user_id = ?")
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .api_err()?;
    for t in &tables {
        // OR REPLACE：前端重复提交同一条授权时后写覆盖，不因主键冲突 500
        sqlx::query(
            "INSERT OR REPLACE INTO perm (user_id, conn_id, schema, tbl, action) \
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(user_id)
        .bind(t.conn_id)
        .bind(&t.schema)
        .bind(&t.tbl)
        .bind(&t.action)
        .execute(&mut *tx)
        .await
        .api_err()?;
    }
    // 列脱敏没有 user_id（DDL 定死），所以这里清的是全局配置——见模块注释第 2 条
    sqlx::query("DELETE FROM column_mask")
        .execute(&mut *tx)
        .await
        .api_err()?;
    for m in &masks {
        sqlx::query(
            "INSERT OR REPLACE INTO column_mask (conn_id, schema, tbl, column, mask) \
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(m.conn_id)
        .bind(&m.schema)
        .bind(&m.tbl)
        .bind(&m.column)
        .bind(&m.mask)
        .execute(&mut *tx)
        .await
        .api_err()?;
    }
    tx.commit().await.api_err()?;

    Ok(Json(json!({
        "ok": true,
        "user_id": user_id,
        "tables": tables.len(),
        "masks": masks.len(),
    })))
}

/// `GET /api/perms/me`：当前登录用户的生效权限。
///
/// `all=true` 表示「默认全库可读」（admin/editor），此时 `tables` 里的 read 授权
/// 是冗余的，但 editor 的 write 授权、以及 masks 仍然有意义。admin 同样列出 masks，
/// 只是为了页面能显示全局脱敏配置——执行时 admin 不受它约束。
async fn my_perms(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = current(&st, &headers).await?;
    let tables = tables_of(&st, me.id).await?;
    let masks = masks_all(&st).await?;
    let all = me.role == "admin" || me.role == "editor";
    Ok(Json(json!({
        "role": me.role,
        "tables": tables,
        "masks": masks,
        "all": all,
    })))
}
