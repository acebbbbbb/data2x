use crate::db::now;
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::meta::{self, ConnCfg};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::Row;

#[derive(Debug, Serialize, Clone)]
pub struct ConnOut {
    pub id: i64,
    pub name: String,
    pub kind: String,
    pub host: String,
    pub port: i64,
    pub database: Option<String>,
    pub username: String,
    pub options: Option<String>,
    pub remark: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
pub struct ConnIn {
    pub name: String,
    pub kind: String,
    pub host: String,
    pub port: u16,
    pub database: Option<String>,
    pub username: String,
    #[serde(default)]
    pub password: Option<String>,
    pub options: Option<String>,
    pub remark: Option<String>,
}

fn row_to_out(r: &sqlx::sqlite::SqliteRow) -> ConnOut {
    ConnOut {
        id: r.get("id"),
        name: r.get("name"),
        kind: r.get("kind"),
        host: r.get("host"),
        port: r.get("port"),
        database: r.get("database"),
        username: r.get("username"),
        options: r.get("options"),
        remark: r.get("remark"),
        created_at: r.get("created_at"),
    }
}

pub async fn load_cfg(db: &sqlx::SqlitePool, id: i64) -> ApiResult<ConnCfg> {
    let r = sqlx::query("SELECT * FROM conn WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .api_err()?
        .ok_or_else(|| ApiError::not_found(format!("连接 {id} 不存在")))?;
    let stored: String = r.get("password");
    Ok(ConnCfg {
        kind: r.get("kind"),
        host: r.get("host"),
        port: r.get::<i64, _>("port") as u16,
        database: r.get("database"),
        username: r.get("username"),
        password: crate::crypto::decrypt(&stored),
        options: r.get("options"),
    })
}

/// 把历史上明文存的密码加密（启动时跑一次）
pub async fn migrate_passwords(db: &sqlx::SqlitePool) -> anyhow::Result<i64> {
    let rows = sqlx::query("SELECT id, password FROM conn")
        .fetch_all(db)
        .await?;
    let mut n = 0;
    for r in rows {
        let id: i64 = r.get("id");
        let pwd: String = r.get("password");
        if pwd.is_empty() || crate::crypto::is_encrypted(&pwd) {
            continue;
        }
        sqlx::query("UPDATE conn SET password = ? WHERE id = ?")
            .bind(crate::crypto::encrypt(&pwd).map_err(|e| anyhow::anyhow!("{e:#}"))?)
            .bind(id)
            .execute(db)
            .await?;
        n += 1;
    }
    Ok(n)
}

async fn list(State(st): State<AppState>) -> ApiResult<Json<Vec<ConnOut>>> {
    let rows = sqlx::query("SELECT * FROM conn ORDER BY id")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    Ok(Json(rows.iter().map(row_to_out).collect()))
}

async fn create(State(st): State<AppState>, Json(inp): Json<ConnIn>) -> ApiResult<Json<ConnOut>> {
    let ts = now();
    let res = sqlx::query(
        "INSERT INTO conn (name, kind, host, port, database, username, password, options, remark, created_at, updated_at) \
         VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&inp.name)
    .bind(&inp.kind)
    .bind(&inp.host)
    .bind(inp.port as i64)
    .bind(&inp.database)
    .bind(&inp.username)
    .bind(crate::crypto::encrypt(&inp.password.clone().unwrap_or_default()).api_err()?)
    .bind(&inp.options)
    .bind(&inp.remark)
    .bind(&ts)
    .bind(&ts)
    .execute(&st.db)
    .await
    .api_err()?;
    let id = res.last_insert_rowid();
    get_one(State(st), Path(id)).await
}

async fn get_one(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<ConnOut>> {
    let r = sqlx::query("SELECT * FROM conn WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .api_err()?
        .ok_or_else(|| ApiError::not_found("连接不存在"))?;
    Ok(Json(row_to_out(&r)))
}

async fn update(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(inp): Json<ConnIn>,
) -> ApiResult<Json<ConnOut>> {
    let ts = now();
    let existing: Option<String> = sqlx::query_scalar("SELECT password FROM conn WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .api_err()?;
    let pwd = match inp.password {
        Some(p) if !p.is_empty() => crate::crypto::encrypt(&p).api_err()?,
        _ => existing.ok_or_else(|| ApiError::not_found("连接不存在"))?,
    };
    sqlx::query(
        "UPDATE conn SET name=?, kind=?, host=?, port=?, database=?, username=?, password=?, options=?, remark=?, updated_at=? WHERE id=?",
    )
    .bind(&inp.name).bind(&inp.kind).bind(&inp.host).bind(inp.port as i64)
    .bind(&inp.database).bind(&inp.username).bind(&pwd).bind(&inp.options).bind(&inp.remark)
    .bind(&ts).bind(id)
    .execute(&st.db).await.api_err()?;
    get_one(State(st), Path(id)).await
}

async fn remove(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<serde_json::Value>> {
    sqlx::query("DELETE FROM conn WHERE id = ?")
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn test(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<meta::TestResult>> {
    let cfg = load_cfg(&st.db, id).await?;
    match meta::test(&cfg).await {
        Ok(r) => Ok(Json(r)),
        Err(e) => {
            let mut msg = format!("{e:#}");
            if cfg.password.is_empty() && (msg.contains("password") || msg.contains("认证")) {
                msg = format!("密码为空或认证失败：{msg}");
            }
            Ok(Json(meta::TestResult {
                ok: false,
                server: String::new(),
                elapsed_ms: 0,
                message: msg,
            }))
        }
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/connections", get(list).post(create))
        .route(
            "/api/connections/{id}",
            get(get_one).put(update).delete(remove),
        )
        .route("/api/connections/{id}/test", post(test))
}
