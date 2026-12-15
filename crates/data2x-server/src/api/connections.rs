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
    /// SEC-04：Doris Stream Load 传输安全字段（非 Doris 连接也返回默认值）。
    pub doris_scheme: String,
    pub doris_tls_verify: bool,
    pub doris_be_hosts: Option<String>,
    pub doris_ca_pem: Option<String>,
    /// DATA-02：勾选后才允许被 Data API 使用；Data API 实际使用下面的专属只读账号，
    /// 同步任务仍使用 `username/password`。
    pub data_readonly: bool,
    pub data_ro_username: Option<String>,
    /// 只读账号口令是否已保存（口令不回显）。
    pub has_data_ro_password: bool,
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
    /// SEC-04。`None`（旧客户端不传）= 保持现有（新建时取安全默认：https / 校验开 / 无允许列表）；
    /// `Some("")` 表示清空（scheme 与校验开关不接受空值）。
    #[serde(default)]
    pub doris_scheme: Option<String>,
    #[serde(default)]
    pub doris_tls_verify: Option<bool>,
    #[serde(default)]
    pub doris_be_hosts: Option<String>,
    #[serde(default)]
    pub doris_ca_pem: Option<String>,
    /// DATA-02。`None`（旧客户端不传）= 保持现有；新建时默认 false（未声明只读）。
    #[serde(default)]
    pub data_readonly: Option<bool>,
    /// DATA-02 第二轮：Data API 专用只读账号。`None` = 保持现有；`Some("")` = 清空。
    #[serde(default)]
    pub data_ro_username: Option<String>,
    /// 只读账号口令。`None` = 保持现有；`Some("")` = 清空；`Some(非空)` = 更新（加密存储）。
    #[serde(default)]
    pub data_ro_password: Option<String>,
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
        doris_scheme: r
            .get::<Option<String>, _>("doris_scheme")
            .unwrap_or_else(|| "https".into()),
        doris_tls_verify: r
            .get::<Option<i64>, _>("doris_tls_verify")
            .map(|v| v != 0)
            .unwrap_or(true),
        doris_be_hosts: r.get("doris_be_hosts"),
        doris_ca_pem: r.get("doris_ca_pem"),
        data_readonly: r
            .get::<Option<i64>, _>("data_readonly")
            .map(|v| v != 0)
            .unwrap_or(false),
        data_ro_username: r.get("data_ro_username"),
        has_data_ro_password: r
            .get::<Option<String>, _>("data_ro_password")
            .map(|s| !s.is_empty())
            .unwrap_or(false),
    }
}

fn norm_ro_username(v: Option<&str>) -> Option<String> {
    v.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn enc_ro_password(v: Option<&str>) -> ApiResult<Option<String>> {
    match v {
        Some(p) if !p.is_empty() => Ok(Some(crate::crypto::encrypt(p).api_err()?)),
        _ => Ok(None),
    }
}

/// 规范化并校验 Doris Stream Load 协议。空/未知值一律拒绝，安全默认是 https。
fn norm_scheme(v: Option<&str>) -> ApiResult<String> {
    match v {
        None => Ok("https".into()),
        Some(s) => match s.trim().to_ascii_lowercase().as_str() {
            "https" => Ok("https".into()),
            "http" => Ok("http".into()),
            "" => Err(ApiError::bad_request(
                "Doris Stream Load 协议不能为空（https 或 http）",
            )),
            _ => Err(ApiError::bad_request(
                "Doris Stream Load 协议只支持 https 或 http",
            )),
        },
    }
}

/// 允许的 BE 主机列表：空白/空串视为未配置（清空）。
fn norm_be_hosts(v: &str) -> Option<String> {
    let t = v.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

/// 自定义 CA PEM：空串视为清空；非空必须能解析出至少一张证书。
fn norm_ca_pem(v: &str) -> ApiResult<Option<String>> {
    let t = v.trim();
    if t.is_empty() {
        return Ok(None);
    }
    crate::engine::doris::validate_ca_pem(t)
        .map_err(|e| ApiError::bad_request(format!("自定义 CA 证书无效：{e}")))?;
    Ok(Some(t.to_string()))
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
        doris_scheme: r.get("doris_scheme"),
        doris_tls_verify: r.get::<Option<i64>, _>("doris_tls_verify").map(|v| v != 0),
        doris_be_hosts: r.get("doris_be_hosts"),
        doris_ca_pem: r.get("doris_ca_pem"),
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
    let scheme = norm_scheme(inp.doris_scheme.as_deref())?;
    let verify = inp.doris_tls_verify.unwrap_or(true);
    let be_hosts = inp.doris_be_hosts.as_deref().and_then(norm_be_hosts);
    let ca_pem = match inp.doris_ca_pem.as_deref() {
        Some(s) => norm_ca_pem(s)?,
        None => None,
    };
    let ro_username = norm_ro_username(inp.data_ro_username.as_deref());
    let ro_password = enc_ro_password(inp.data_ro_password.as_deref())?;
    let res = sqlx::query(
        "INSERT INTO conn (name, kind, host, port, database, username, password, options, remark, \
         doris_scheme, doris_tls_verify, doris_be_hosts, doris_ca_pem, data_readonly, \
         data_ro_username, data_ro_password, created_at, updated_at) \
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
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
    .bind(&scheme)
    .bind(if verify { 1i64 } else { 0i64 })
    .bind(&be_hosts)
    .bind(&ca_pem)
    .bind(if inp.data_readonly.unwrap_or(false) {
        1i64
    } else {
        0i64
    })
    .bind(&ro_username)
    .bind(&ro_password)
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
    let existing = sqlx::query(
        "SELECT password, doris_scheme, doris_tls_verify, doris_be_hosts, doris_ca_pem, data_readonly, \
         data_ro_username, data_ro_password FROM conn WHERE id = ?",
    )
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .api_err()?
        .ok_or_else(|| ApiError::not_found("连接不存在"))?;
    let stored_pwd: String = existing.get("password");
    let pwd = match inp.password {
        Some(p) if !p.is_empty() => crate::crypto::encrypt(&p).api_err()?,
        _ => stored_pwd,
    };
    // 新字段缺省（旧客户端不传）= 保持现有值，不会被旧表单覆盖回默认。
    let scheme = match inp.doris_scheme.as_deref() {
        Some(s) => norm_scheme(Some(s))?,
        None => norm_scheme(existing.get::<Option<String>, _>("doris_scheme").as_deref())?,
    };
    let verify = match inp.doris_tls_verify {
        Some(v) => v,
        None => existing
            .get::<Option<i64>, _>("doris_tls_verify")
            .map(|v| v != 0)
            .unwrap_or(true),
    };
    let be_hosts = match inp.doris_be_hosts.as_deref() {
        Some(s) => norm_be_hosts(s),
        None => existing.get("doris_be_hosts"),
    };
    let ca_pem = match inp.doris_ca_pem.as_deref() {
        Some(s) => norm_ca_pem(s)?,
        None => existing.get("doris_ca_pem"),
    };
    let data_readonly = match inp.data_readonly {
        Some(v) => v,
        None => existing
            .get::<Option<i64>, _>("data_readonly")
            .map(|v| v != 0)
            .unwrap_or(false),
    };
    let ro_username = match inp.data_ro_username.as_deref() {
        Some(s) => norm_ro_username(Some(s)),
        None => existing.get::<Option<String>, _>("data_ro_username"),
    };
    let ro_password = match inp.data_ro_password.as_deref() {
        Some("") => None,
        Some(p) => Some(crate::crypto::encrypt(p).api_err()?),
        None => existing.get::<Option<String>, _>("data_ro_password"),
    };
    sqlx::query(
        "UPDATE conn SET name=?, kind=?, host=?, port=?, database=?, username=?, password=?, options=?, remark=?, \
         doris_scheme=?, doris_tls_verify=?, doris_be_hosts=?, doris_ca_pem=?, data_readonly=?, \
         data_ro_username=?, data_ro_password=?, updated_at=? WHERE id=?",
    )
    .bind(&inp.name).bind(&inp.kind).bind(&inp.host).bind(inp.port as i64)
    .bind(&inp.database).bind(&inp.username).bind(&pwd).bind(&inp.options).bind(&inp.remark)
    .bind(&scheme).bind(if verify { 1i64 } else { 0i64 }).bind(&be_hosts).bind(&ca_pem)
    .bind(if data_readonly { 1i64 } else { 0i64 })
    .bind(&ro_username).bind(&ro_password)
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
            // P2-06：失败时也回传当前生效的 TLS 状态（模式/是否校验证书/是否降级），
            // 配置本身非法（如无效 CA）时解析不出状态，为 None，原因已在 message 中。
            let tls =
                meta::tls::info_for(meta::tls_kind_of(&cfg), &cfg.host, cfg.options.as_deref());
            Ok(Json(meta::TestResult {
                ok: false,
                server: String::new(),
                elapsed_ms: 0,
                message: msg,
                tls,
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
