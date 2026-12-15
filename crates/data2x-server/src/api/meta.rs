use crate::api::connections::load_cfg;
use crate::error::{ApiResult, ErrExt};
use crate::meta::{self, ColumnInfo, TableInfo};
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

async fn schemas(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<Vec<String>>> {
    let cfg = load_cfg(&st.db, id).await?;
    Ok(Json(meta::schemas(&cfg).await.api_err()?))
}

#[derive(Deserialize)]
pub struct TableQuery {
    /// 表名包含匹配
    pub q: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

#[derive(Serialize)]
pub struct TablePage {
    pub total: i64,
    pub items: Vec<TableInfo>,
}

/// 大系统一个 schema 能有 15 万张表（SAP 就是），必须分页 + 搜索
async fn tables(
    State(st): State<AppState>,
    Path((id, schema)): Path<(i64, String)>,
    Query(q): Query<TableQuery>,
) -> ApiResult<Json<TablePage>> {
    let cfg = load_cfg(&st.db, id).await?;
    let limit = q.limit.unwrap_or(200).clamp(1, 1000);
    let offset = q.offset.unwrap_or(0).max(0);
    let (items, total) = meta::tables(&cfg, &schema, q.q.as_deref(), limit, offset)
        .await
        .api_err()?;
    Ok(Json(TablePage { total, items }))
}

async fn columns(
    State(st): State<AppState>,
    Path((id, schema, table)): Path<(i64, String, String)>,
) -> ApiResult<Json<Vec<ColumnInfo>>> {
    let t0 = std::time::Instant::now();
    let cfg = load_cfg(&st.db, id).await?;
    let t1 = std::time::Instant::now();
    let cols = meta::columns(&cfg, &schema, &table).await.api_err()?;
    if std::env::var_os("DATA2X_META_DEBUG").is_some() {
        eprintln!(
            "[api] columns {}.{}: load_cfg {}ms, meta {}ms, 共 {}ms",
            schema,
            table,
            (t1 - t0).as_millis(),
            (t1.elapsed()).as_millis(),
            t0.elapsed().as_millis()
        );
    }
    Ok(Json(cols))
}

#[derive(Deserialize)]
pub struct ObjectQuery {
    pub schema: String,
    /// view（默认）/ procedure
    pub kind: Option<String>,
    pub q: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

/// HANA 的视图 / 存储过程列表
async fn objects(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Query(q): Query<ObjectQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    let cfg = load_cfg(&st.db, id).await?;
    let limit = q.limit.unwrap_or(200).clamp(1, 1000);
    let offset = q.offset.unwrap_or(0).max(0);
    let kind = q.kind.as_deref().unwrap_or("view");
    let (items, total) = meta::objects(&cfg, &q.schema, kind, q.q.as_deref(), limit, offset)
        .await
        .api_err()?;
    Ok(Json(serde_json::json!({ "total": total, "items": items })))
}

#[derive(Deserialize)]
pub struct DepQuery {
    pub schema: String,
    pub name: String,
}

/// 视图 / 存储过程用到的基础表
async fn object_deps(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Query(q): Query<DepQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    let cfg = load_cfg(&st.db, id).await?;
    let (items, unresolved) = meta::object_deps(&cfg, &q.schema, &q.name)
        .await
        .api_err()?;
    Ok(Json(
        serde_json::json!({ "items": items, "unresolved": unresolved }),
    ))
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/connections/{id}/schemas", get(schemas))
        .route("/api/connections/{id}/schemas/{schema}/tables", get(tables))
        .route(
            "/api/connections/{id}/schemas/{schema}/tables/{table}/columns",
            get(columns),
        )
        .route("/api/connections/{id}/objects", get(objects))
        .route("/api/connections/{id}/objects/deps", get(object_deps))
}
