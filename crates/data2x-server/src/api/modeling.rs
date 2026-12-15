//! dbt 建模台的 HTTP 层。真正的活在 `crate::modeling`。

use crate::api::connections::load_cfg;
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::modeling as m;
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::Row;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/modeling/status", get(status))
        .route("/api/modeling/init", post(init))
        .route("/api/modeling/sources", get(get_sources).put(put_sources))
        .route("/api/modeling/models", get(list_models).post(create_model))
        .route("/api/modeling/scaffold", post(scaffold))
        .route(
            "/api/modeling/models/{name}",
            get(read_model).put(update_model).delete(delete_model),
        )
        .route("/api/modeling/builds", get(list_builds).post(start_build))
        .route("/api/modeling/builds/{id}", get(get_build))
}

async fn status(State(st): State<AppState>) -> Json<m::Status> {
    Json(m::status(&st))
}

#[derive(Deserialize)]
struct InitIn {
    #[serde(default)]
    conn_id: Option<i64>,
    #[serde(default)]
    schema: Option<String>,
}

/// 初始化项目：建目录、写 `dbt_project.yml`、按 Doris 连接写 `profiles.yml`。
async fn init(State(st): State<AppState>, Json(inp): Json<InitIn>) -> ApiResult<Json<m::Status>> {
    // P1-09：只有 all / modeling 角色进程才允许建目录、读取/写 profiles.yml。
    m::require_modeling_role(&st.cfg.role)?;
    let dir = m::ensure_project(&st).api_err()?;
    let id = match inp.conn_id {
        Some(i) => i,
        None => sqlx::query("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
            .fetch_optional(&st.db)
            .await
            .api_err()?
            .ok_or_else(|| ApiError::bad_request("还没有 Doris 连接，先去「连接管理」建一个"))?
            .get::<i64, _>("id"),
    };
    let schema = inp
        .schema
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "d2x_dwd".to_string());
    // P1-09：profiles.yml 只写 dbt 专用/只读账号（DATA2X_DBT_USER/PASSWORD 或 data_readonly=1 的
    // data_ro_*），绝不写同步主账号；缺凭据/写失败返回明确错误，不留半成品。
    let (_, creds, schema) = m::write_profile_for_conn(&st.db, id, &dir, Some(&schema))
        .await
        .map_err(|e| ApiError::bad_request(format!("{e:#}")))?;
    tracing::info!(
        "建模台初始化：doris 连接 #{id}，输出库 {schema}，dbt 账号 `{}`（来源 {}）",
        creds.username,
        creds.source.as_str()
    );
    Ok(Json(m::status(&st)))
}

#[derive(Deserialize)]
struct SourcesIn {
    /// 给哪个同步任务生成 ODS 声明；表清单和库名都从任务里取
    #[serde(default)]
    job_id: Option<i64>,
    /// 也可以直接列（相当于手选表）
    #[serde(default)]
    tables: Vec<String>,
    #[serde(default)]
    database: Option<String>,
    #[serde(default)]
    schema: Option<String>,
    #[serde(default)]
    description: Option<String>,
}

#[derive(Serialize)]
struct SourcesOut {
    path: String,
    exists: bool,
    content: String,
}

async fn get_sources(State(st): State<AppState>) -> ApiResult<Json<SourcesOut>> {
    let dir = m::base_dir(&st);
    let p = dir.join("models").join("sources.yml");
    let content = std::fs::read_to_string(&p).unwrap_or_default();
    Ok(Json(SourcesOut {
        exists: p.exists(),
        path: p.display().to_string(),
        content,
    }))
}

async fn put_sources(
    State(st): State<AppState>,
    Json(inp): Json<SourcesIn>,
) -> ApiResult<Json<SourcesOut>> {
    let dir = m::ensure_project(&st).api_err()?;
    let mut tables = inp.tables;
    let mut db = inp.database.unwrap_or_default();
    let mut desc = inp.description.unwrap_or_default();

    if let Some(jid) = inp.job_id {
        let job = sqlx::query("SELECT name, target_db FROM job WHERE id = ?")
            .bind(jid)
            .fetch_optional(&st.db)
            .await
            .api_err()?
            .ok_or_else(|| ApiError::not_found(format!("任务 {jid} 不存在")))?;
        let name: String = job.get("name");
        let target_db: String = job.get("target_db");
        if db.trim().is_empty() {
            db = target_db;
        }
        if desc.trim().is_empty() {
            desc = format!("由 DATA2X 同步任务 #{jid}「{name}」写入 Doris 的 ODS 表");
        }
        let rows = sqlx::query("SELECT target_table FROM job_table WHERE job_id = ? ORDER BY id")
            .bind(jid)
            .fetch_all(&st.db)
            .await
            .api_err()?;
        for r in rows {
            tables.push(r.get::<String, _>("target_table"));
        }
    }

    if tables.is_empty() {
        return Err(ApiError::bad_request(
            "没有表：给 job_id（用任务里的表）或直接给 tables 清单",
        ));
    }
    if db.trim().is_empty() {
        return Err(ApiError::bad_request(
            "缺 database：Doris 的库名（也可以传 job_id）",
        ));
    }
    let schema = inp
        .schema
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| db.clone());
    if desc.trim().is_empty() {
        desc = format!("Doris {db} 库里的 ODS 表");
    }

    // 多库共存：把 sources.yml 里「别的库」的 source 原样留下来，只替换本库这一个。
    // 否则在建模台上先后生成 SAP 库和 CRM 库的声明，后一次会把前一次覆盖掉，
    // 跨库模型就引用不到另一边的表了。
    let name = m::source_name_of(db.trim());
    let mut srcs = read_sources(&st).unwrap_or_default();
    srcs.retain(|s| s.schema != schema.trim() && s.name != name);
    srcs.push(m::Source {
        name: name.clone(),
        desc: desc.clone(),
        database: db.trim().to_string(),
        schema: schema.trim().to_string(),
        tables: tables.clone(),
    });
    srcs.sort_by(|a, b| a.name.cmp(&b.name));
    let yaml = m::render_sources_multi(&srcs);
    let p = dir.join("models").join("sources.yml");
    std::fs::create_dir_all(dir.join("models")).api_err()?;
    std::fs::write(&p, &yaml).api_err()?;
    tracing::info!(
        "建模台写入 sources.yml：source `{name}` ← {}.{} 共 {} 张表，文件里现在有 {} 个 source",
        db.trim(),
        schema.trim(),
        tables.len(),
        srcs.len()
    );
    Ok(Json(SourcesOut {
        path: p.display().to_string(),
        exists: true,
        content: yaml,
    }))
}

/// 读现有 `sources.yml`，还原成 Source 列表（只认我们自己写的那种格式）。
fn read_sources(st: &AppState) -> anyhow::Result<Vec<m::Source>> {
    let dir = m::base_dir(st);
    let p = dir.join("models").join("sources.yml");
    let text = match std::fs::read_to_string(&p) {
        Ok(t) => t,
        Err(_) => return Ok(Vec::new()),
    };
    let mut out: Vec<m::Source> = Vec::new();
    let mut in_tables = false;
    for line in text.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("- name: ") {
            if line.starts_with("  - ") {
                // source 头
                in_tables = false;
                out.push(m::Source {
                    name: unq(rest),
                    desc: String::new(),
                    database: String::new(),
                    schema: String::new(),
                    tables: Vec::new(),
                });
                continue;
            }
            if in_tables {
                if let Some(cur) = out.last_mut() {
                    cur.tables.push(unq(rest));
                }
                continue;
            }
        }
        if let Some(rest) = t.strip_prefix("description: ") {
            if let Some(cur) = out.last_mut() {
                if cur.desc.is_empty() {
                    cur.desc = unq(rest);
                }
            }
        }
        if let Some(rest) = t.strip_prefix("database: ") {
            if let Some(cur) = out.last_mut() {
                cur.database = unq(rest);
            }
        }
        if let Some(rest) = t.strip_prefix("schema: ") {
            if let Some(cur) = out.last_mut() {
                cur.schema = unq(rest);
            }
        }
        if t == "tables:" {
            in_tables = true;
        }
    }
    out.retain(|s| !s.name.is_empty() && !s.schema.is_empty());
    Ok(out)
}

/// 去掉我们写 YAML 时加的成对单引号，并把内部 `''` 还原成 `'`。
fn unq(s: &str) -> String {
    let s = s.trim();
    if s.len() >= 2 && s.starts_with('\'') && s.ends_with('\'') {
        s[1..s.len() - 1].replace("''", "'")
    } else {
        s.to_string()
    }
}

async fn list_models(State(st): State<AppState>) -> ApiResult<Json<Vec<m::ModelInfo>>> {
    let dir = m::base_dir(&st);
    Ok(Json(m::list_models(&dir).api_err()?))
}

#[derive(Deserialize)]
struct ModelIn {
    name: String,
    #[serde(default)]
    sql: Option<String>,
}

/// 「从 ODS 表生成列骨架」：读一张 Doris 表的列，拼出可直接构建的 dbt 模型。
#[derive(Deserialize)]
struct ScaffoldIn {
    table: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    database: Option<String>,
    #[serde(default)]
    conn_id: Option<i64>,
}

async fn scaffold(
    State(st): State<AppState>,
    Json(inp): Json<ScaffoldIn>,
) -> ApiResult<Json<ModelOut>> {
    let dir = m::ensure_project(&st).api_err()?;
    let id = match inp.conn_id {
        Some(i) => i,
        None => sqlx::query("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
            .fetch_optional(&st.db)
            .await
            .api_err()?
            .ok_or_else(|| ApiError::bad_request("还没有 Doris 连接，先去「连接管理」建一个"))?
            .get::<i64, _>("id"),
    };
    let conn = load_cfg(&st.db, id).await?;
    let db = inp
        .database
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| crate::meta::DEFAULT_DORIS_DB.to_string());
    let table = inp.table.trim().to_string();
    if !m::model_name_ok(&table) {
        return Err(ApiError::bad_request("表名只能是字母、数字、下划线"));
    }
    let cols = crate::meta::columns(&conn, &db, &table).await.api_err()?;
    if cols.is_empty() {
        return Err(ApiError::not_found(format!("Doris 里没有表 {db}.{table}")));
    }
    let name = inp
        .name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("dwd_{}", table.to_lowercase()));
    let sql = m::render_model_src(&name, &table, &m::source_name_of(&db), &cols);
    let p = m::create_model(&dir, &name, Some(&sql))?;
    tracing::info!(
        "建模台从 {db}.{table} 生成模型骨架 {name}（引用 source '{}'）",
        m::source_name_of(&db)
    );
    Ok(Json(ModelOut {
        name,
        sql: std::fs::read_to_string(&p).unwrap_or(sql),
    }))
}

async fn create_model(
    State(st): State<AppState>,
    Json(inp): Json<ModelIn>,
) -> ApiResult<Json<m::ModelInfo>> {
    let dir = m::ensure_project(&st).api_err()?;
    m::create_model(&dir, &inp.name, inp.sql.as_deref())?;
    let sql = m::read_model(&dir, &inp.name)?;
    Ok(Json(m::ModelInfo {
        name: inp.name,
        bytes: sql.len() as u64,
        materialized: String::new(),
        modified: crate::db::now(),
    }))
}

#[derive(Serialize)]
struct ModelOut {
    name: String,
    sql: String,
}

async fn read_model(
    State(st): State<AppState>,
    Path(name): Path<String>,
) -> ApiResult<Json<ModelOut>> {
    let dir = m::base_dir(&st);
    let sql = m::read_model(&dir, &name)?;
    Ok(Json(ModelOut { name, sql }))
}

#[derive(Deserialize)]
struct SqlIn {
    sql: String,
}

async fn update_model(
    State(st): State<AppState>,
    Path(name): Path<String>,
    Json(inp): Json<SqlIn>,
) -> ApiResult<Json<serde_json::Value>> {
    let dir = m::ensure_project(&st).api_err()?;
    let p = m::write_model(&dir, &name, &inp.sql)?;
    Ok(Json(json!({"ok": true, "path": p.display().to_string()})))
}

async fn delete_model(
    State(st): State<AppState>,
    Path(name): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let dir = m::base_dir(&st);
    m::delete_model(&dir, &name)?;
    Ok(Json(json!({"ok": true})))
}

async fn list_builds(State(_st): State<AppState>) -> Json<Vec<m::Build>> {
    Json(m::builds())
}

#[derive(Deserialize)]
struct BuildIn {
    /// run | test | compile | debug
    #[serde(default)]
    cmd: Option<String>,
    #[serde(default)]
    select: String,
}

async fn start_build(
    State(st): State<AppState>,
    Json(inp): Json<BuildIn>,
) -> ApiResult<Json<m::Build>> {
    // P1-09：dbt run 会读取 profiles.yml，非 all / modeling 角色直接 403。
    m::require_modeling_role(&st.cfg.role)?;
    let cmd = inp.cmd.unwrap_or_else(|| "run".to_string());
    let b = m::start_build(&st, cmd.trim(), inp.select.trim())?;
    Ok(Json(b))
}

async fn get_build(State(_st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<m::Build>> {
    m::get_build(id)
        .map(Json)
        .ok_or_else(|| ApiError::not_found(format!("构建 {id} 不存在")))
}
