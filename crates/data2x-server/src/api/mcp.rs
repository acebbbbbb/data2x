//! MCP（Model Context Protocol）接入：把 DATA2X 的能力包成 AI 可调用的工具。
//!
//! 传输用 Streamable HTTP：单个端点 POST /mcp，请求/响应都是 JSON-RPC 2.0，
//! 不需要额外进程、不需要 SSE 会话（服务端无状态，任何客户端都能直连）。
//!
//! 鉴权复用 api_key 表（Authorization: Bearer <key> 或 X-API-Key: <key>），
//! 权限范围沿用 apis 字段（Key 只能由管理员在 `/api/keys` 签发/修改，非 admin 一律 403；
//! `mcp:write` / `*` 属高权限 scope，只有管理员能签发）：
//!
//! ```text
//!   - 空串        → 只读工具
//!   - mcp         → 只读工具
//!   - mcp:write   → 读写工具（建/改/删任务、跑任务、启停）
//!   - *           → 读写工具
//! ```
//!
//! 注意：空串对 `/open` 是「全部接口允许」，比 MCP 的只读语义更大，同属敏感 scope；
//! `*` 只在 MCP 表示全权，在 `/open` 里不是通配符。每次 tools/call 都落一行 mcp_audit，
//! 写操作额外标记 write=1。

use crate::api::dataapi::{verify_key, KeyCtx};
use crate::api::jobs::{self, ColumnMapIn, EnabledIn, JobIn};
use crate::api::runs;
use crate::error::ApiError;
use crate::state::AppState;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use sqlx::Row;
use std::time::Instant;

pub const PROTOCOL_VERSION: &str = "2025-06-18";

pub fn routes() -> Router<AppState> {
    Router::new().route("/mcp", post(rpc).get(get_mcp))
}

/// 不带会话的 SSE 流，按规范可以回 405（客户端据此回退成 POST-only）。
async fn get_mcp() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST")],
        "这个 MCP 端点只接受 POST（Streamable HTTP，无 SSE 会话）",
    )
        .into_response()
}

async fn rpc(State(st): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    // 认证：auth 关掉的本地部署先放行（和 /api 的守卫口径一致）
    let key = if st.cfg.auth_on {
        match verify_key(&st, &headers).await {
            Ok(k) => Some(k),
            Err(e) => return (e.status, Json(json!({ "error": e.message }))).into_response(),
        }
    } else {
        None
    };

    let req: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => {
            return rpc_json(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32700, "message": format!("请求体不是合法 JSON：{e}") }
            }))
        }
    };
    // 批量请求（2025-03-26 之前的客户端可能发数组）
    if let Some(arr) = req.as_array() {
        let mut out = Vec::new();
        for one in arr {
            out.push(handle_one(&st, &key, one).await);
        }
        return rpc_json(Value::Array(out));
    }
    let one = handle_one(&st, &key, &req).await;
    if one.is_null() {
        // 通知（notification）没有 id，规范要求 202 + 空 body
        return StatusCode::ACCEPTED.into_response();
    }
    rpc_json(one)
}

fn rpc_json(v: Value) -> Response {
    let text = serde_json::to_string(&v).unwrap_or_else(|_| "{}".into());
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        text,
    )
        .into_response()
}

/// 处理单条 JSON-RPC。通知类返回 Value::Null（调用方转 202）。
async fn handle_one(st: &AppState, key: &Option<KeyCtx>, req: &Value) -> Value {
    let id = req.get("id").cloned();
    let Some(id) = id else {
        return Value::Null;
    };
    let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("");
    match method {
        "initialize" => {
            let asked = req
                .pointer("/params/protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or(PROTOCOL_VERSION);
            // 回客户端要求的版本（认识的三代都给），不认识就报我们最新的
            let ver = match asked {
                "2024-11-05" | "2025-03-26" | "2025-06-18" => asked,
                _ => PROTOCOL_VERSION,
            };
            ok(
                id,
                json!({
                    "protocolVersion": ver,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": {
                        "name": "data2x",
                        "title": "DATA2X 数据同步平台",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": instructions()
                }),
            )
        }
        "ping" => ok(id, json!({})),
        "tools/list" => ok(id, json!({ "tools": tool_defs() })),
        "tools/call" => {
            let params = req.get("params").cloned().unwrap_or_else(|| json!({}));
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let t0 = Instant::now();
            let (result, err) = match dispatch(st, key, name, &args).await {
                Ok(v) => (Ok(v), None),
                Err(e) => (Err(e.clone()), Some(e)),
            };
            audit(
                st,
                key,
                name,
                is_write_tool(name),
                &args,
                err.is_none(),
                err.as_deref(),
                t0.elapsed().as_millis() as i64,
            )
            .await;
            match result {
                Ok(v) => ok(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": serde_json::to_string_pretty(&v).unwrap_or_default() }],
                        "isError": false
                    }),
                ),
                Err(e) => ok(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": e }],
                        "isError": true
                    }),
                ),
            }
        }
        _ => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("不支持的方法：{method}") }
        }),
    }
}

fn ok(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn instructions() -> &'static str {
    "DATA2X 是 SAP HANA / MySQL → Doris 的同步平台。常用顺序：\n\
     1) d2x_list_connections 看有哪些源/目标连接（目标必须是 doris）；\n\
     2) d2x_list_schemas / d2x_list_tables / d2x_list_columns 摸清源表结构；\n\
     3) d2x_column_map 看每列『源类型 → Doris 类型』，确认映射是否符合预期；\n\
     4) d2x_ddl_preview 预览建表语句，再 d2x_create_job 建任务（tables 里每张表一条）；\n\
     5) d2x_run_job 触发一次，d2x_list_runs / d2x_get_run 看结果。\n\
     写操作（建/改/删任务、跑任务、启停）需要密钥带 mcp:write 范围；只读密钥调用会报错。\n\
     create_table=true 表示目标表不存在时按源表结构自动建表；false 表示写入 Doris 已有表，此时 columns 的 dst 要写目标表真实列名。"
}

fn is_write_tool(name: &str) -> bool {
    matches!(
        name,
        "d2x_run_job"
            | "d2x_set_job_enabled"
            | "d2x_create_job"
            | "d2x_update_job"
            | "d2x_delete_job"
    )
}

/// 密钥范围判定：空串=只读；mcp=只读；mcp:write / * =读写。
fn scope_ok(apis: &str, write: bool) -> bool {
    let list: Vec<&str> = apis
        .split(',')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if list.is_empty() {
        return !write;
    }
    list.iter().any(|s| *s == "*" || *s == "mcp:write")
        || (!write && list.iter().any(|s| *s == "mcp" || *s == "mcp:read"))
}

#[allow(clippy::too_many_arguments)]
async fn audit(
    st: &AppState,
    key: &Option<KeyCtx>,
    tool: &str,
    write: bool,
    args: &Value,
    ok: bool,
    err: Option<&str>,
    ms: i64,
) {
    let args = serde_json::to_string(args).unwrap_or_default();
    let args: String = args.chars().take(4000).collect();
    let (kid, kname) = key
        .as_ref()
        .map(|k| (k.id, k.name.clone()))
        .unwrap_or((0, String::new()));
    let _ = sqlx::query(
        "INSERT INTO mcp_audit (at, key_id, key_name, tool, write, ok, ms, args, error) \
         VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .bind(crate::db::now())
    .bind(kid)
    .bind(&kname)
    .bind(tool)
    .bind(write as i64)
    .bind(ok as i64)
    .bind(ms)
    .bind(&args)
    .bind(err)
    .execute(&st.db)
    .await;
}

// ───────────────────────── 参数小工具 ─────────────────────────

fn need_i64(a: &Value, k: &str) -> Result<i64, String> {
    a.get(k)
        .and_then(|v| v.as_i64())
        .ok_or_else(|| format!("缺少参数 {k}（整数）"))
}

fn opt_str(a: &Value, k: &str) -> Option<String> {
    a.get(k).and_then(|v| v.as_str()).map(|s| s.to_string())
}

fn need_str(a: &Value, k: &str) -> Result<String, String> {
    opt_str(a, k).ok_or_else(|| format!("缺少参数 {k}（字符串）"))
}

fn api_msg(e: ApiError) -> String {
    e.message
}

// ───────────────────────── 工具分发 ─────────────────────────

async fn dispatch(
    st: &AppState,
    key: &Option<KeyCtx>,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    let write = is_write_tool(name);
    if let Some(k) = key {
        if !scope_ok(&k.apis, write) {
            return Err(if write {
                "这把密钥只有读权限：写操作（建/改/删任务、跑任务、启停）需要 apis 里加 mcp:write 或 *".into()
            } else {
                "这把密钥没有 MCP 的读权限：apis 里加 mcp 或 *（或留空）".into()
            });
        }
    }
    match name {
        "d2x_overview" => overview(st).await,
        "d2x_list_connections" => list_connections(st).await,
        "d2x_list_schemas" => list_schemas(st, args).await,
        "d2x_list_tables" => list_tables(st, args).await,
        "d2x_list_columns" => list_columns(st, args).await,
        "d2x_column_map" => column_map(st, args).await,
        "d2x_ddl_preview" => ddl_preview(st, args).await,
        "d2x_list_jobs" => list_jobs(st, args).await,
        "d2x_get_job" => get_job(st, args).await,
        "d2x_job_ddl" => job_ddl(st, args).await,
        "d2x_list_runs" => list_runs(st, args).await,
        "d2x_get_run" => get_run(st, args).await,
        "d2x_run_job" => run_job(st, args).await,
        "d2x_set_job_enabled" => set_job_enabled(st, args).await,
        "d2x_create_job" => create_job(st, args).await,
        "d2x_update_job" => update_job(st, args).await,
        "d2x_delete_job" => delete_job(st, args).await,
        other => Err(format!("未知工具：{other}。先调 tools/list 看可用工具。")),
    }
}

async fn overview(st: &AppState) -> Result<Value, String> {
    let r = sqlx::query(
        "SELECT (SELECT COUNT(*) FROM conn) AS conns, \
                (SELECT COUNT(*) FROM job) AS jobs, \
                (SELECT COUNT(*) FROM job WHERE enabled=1) AS jobs_on, \
                (SELECT COUNT(*) FROM run) AS runs, \
                (SELECT COUNT(*) FROM run WHERE status='RUNNING') AS running",
    )
    .fetch_one(&st.db)
    .await
    .map_err(|e| format!("查概览失败：{e}"))?;
    let recent = sqlx::query(
        "SELECT id, job_id, status, started_at, COALESCE(message,'') AS message \
         FROM run WHERE status <> 'SUCCEEDED' ORDER BY id DESC LIMIT 5",
    )
    .fetch_all(&st.db)
    .await
    .unwrap_or_default();
    Ok(json!({
        "connections": r.get::<i64, _>("conns"),
        "jobs": r.get::<i64, _>("jobs"),
        "jobs_enabled": r.get::<i64, _>("jobs_on"),
        "runs_total": r.get::<i64, _>("runs"),
        "runs_running": r.get::<i64, _>("running"),
        "recent_failed_runs": recent.iter().map(|x| json!({
            "run_id": x.get::<i64, _>("id"),
            "job_id": x.get::<i64, _>("job_id"),
            "status": x.get::<String, _>("status"),
            "started_at": x.get::<String, _>("started_at"),
            "message": x.get::<String, _>("message"),
        })).collect::<Vec<_>>(),
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

async fn list_connections(st: &AppState) -> Result<Value, String> {
    let rows = sqlx::query(
        "SELECT id, name, kind, host, port, database, username, COALESCE(remark,'') AS remark \
         FROM conn ORDER BY id",
    )
    .fetch_all(&st.db)
    .await
    .map_err(|e| format!("查连接失败：{e}"))?;
    Ok(json!({
        "connections": rows.iter().map(|r| json!({
            "id": r.get::<i64, _>("id"),
            "name": r.get::<String, _>("name"),
            "kind": r.get::<String, _>("kind"),
            "host": r.get::<String, _>("host"),
            "port": r.get::<i64, _>("port"),
            "database": r.get::<Option<String>, _>("database"),
            "username": r.get::<String, _>("username"),
            "remark": r.get::<String, _>("remark"),
        })).collect::<Vec<_>>()
    }))
}

async fn list_schemas(st: &AppState, args: &Value) -> Result<Value, String> {
    let id = need_i64(args, "connection_id")?;
    let cfg = crate::api::connections::load_cfg(&st.db, id)
        .await
        .map_err(api_msg)?;
    let list = crate::meta::schemas(&cfg)
        .await
        .map_err(|e| format!("读 {id} 号连接的 schema 失败：{e:#}"))?;
    Ok(json!({ "connection_id": id, "kind": cfg.kind, "schemas": list }))
}

async fn list_tables(st: &AppState, args: &Value) -> Result<Value, String> {
    let id = need_i64(args, "connection_id")?;
    let schema = need_str(args, "schema")?;
    let q = opt_str(args, "q");
    let limit = args
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(200)
        .clamp(1, 2000);
    let cfg = crate::api::connections::load_cfg(&st.db, id)
        .await
        .map_err(api_msg)?;
    let (rows, total) = crate::meta::tables(&cfg, &schema, q.as_deref(), limit, 0)
        .await
        .map_err(|e| format!("读 {schema} 表清单失败：{e:#}"))?;
    Ok(json!({
        "connection_id": id,
        "schema": schema,
        "total": total,
        "tables": rows.iter().map(|t| json!({
            "name": t.name,
            "kind": t.kind,
            "rows": t.rows,
            "comment": t.comment,
        })).collect::<Vec<_>>()
    }))
}

async fn list_columns(st: &AppState, args: &Value) -> Result<Value, String> {
    let id = need_i64(args, "connection_id")?;
    let schema = need_str(args, "schema")?;
    let table = need_str(args, "table")?;
    let cfg = crate::api::connections::load_cfg(&st.db, id)
        .await
        .map_err(api_msg)?;
    let cols = crate::meta::columns(&cfg, &schema, &table)
        .await
        .map_err(|e| format!("读 {schema}.{table} 字段失败：{e:#}"))?;
    Ok(json!({
        "connection_id": id,
        "schema": schema,
        "table": table,
        "columns": cols.iter().map(|c| json!({
            "name": c.name,
            "data_type": c.data_type,
            "nullable": c.nullable,
            "length": c.length,
            "scale": c.scale,
            "key": c.key,
            "comment": c.comment,
        })).collect::<Vec<_>>()
    }))
}

fn map_in(args: &Value) -> Result<ColumnMapIn, String> {
    Ok(ColumnMapIn {
        // 与其它工具保持一致用 connection_id；旧名 source_connection_id 仍接受，避免客户端按 REST 字段名猜。
        source_conn_id: need_i64(args, "connection_id")
            .or_else(|_| need_i64(args, "source_connection_id"))?,
        source_schema: need_str(args, "source_schema")?,
        source_table: need_str(args, "source_table")?,
    })
}

async fn column_map(st: &AppState, args: &Value) -> Result<Value, String> {
    let inp = map_in(args)?;
    let out = jobs::column_map(State(st.clone()), Json(inp))
        .await
        .map_err(api_msg)?
        .0;
    serde_json::to_value(out).map_err(|e| format!("序列化失败：{e}"))
}

fn job_in(args: &Value) -> Result<JobIn, String> {
    let v = args
        .get("job")
        .cloned()
        .ok_or_else(|| "缺少 job 参数（一个同步任务对象，见 tools/list 的 schema）".to_string())?;
    serde_json::from_value::<JobIn>(v).map_err(|e| format!("job 结构不合法：{e}"))
}

async fn ddl_preview(st: &AppState, args: &Value) -> Result<Value, String> {
    let inp = job_in(args)?;
    let out = jobs::ddl_preview(State(st.clone()), Json(inp))
        .await
        .map_err(api_msg)?
        .0;
    serde_json::to_value(out).map_err(|e| format!("序列化失败：{e}"))
}

async fn list_jobs(st: &AppState, args: &Value) -> Result<Value, String> {
    let limit = args
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(100)
        .clamp(1, 1000) as usize;
    let only_on = args.get("enabled").and_then(|v| v.as_bool());
    let all = jobs::list(State(st.clone())).await.map_err(api_msg)?.0;
    let rows: Vec<Value> = all
        .iter()
        .filter(|j| only_on.map(|b| j.enabled == b).unwrap_or(true))
        .take(limit)
        .map(|j| {
            json!({
                "id": j.id,
                "name": j.name,
                "enabled": j.enabled,
                "cron": j.cron,
                "source_conn_id": j.source_conn_id,
                "target_conn_id": j.target_conn_id,
                "target_db": j.target_db,
                "tables": j.tables.len(),
                "parent_id": j.parent_id,
                "created_at": j.created_at,
            })
        })
        .collect();
    Ok(json!({ "count": rows.len(), "jobs": rows }))
}

async fn get_job(st: &AppState, args: &Value) -> Result<Value, String> {
    let id = need_i64(args, "job_id")?;
    let out = jobs::get_one(State(st.clone()), Path(id))
        .await
        .map_err(api_msg)?
        .0;
    serde_json::to_value(out).map_err(|e| format!("序列化失败：{e}"))
}

async fn job_ddl(st: &AppState, args: &Value) -> Result<Value, String> {
    let id = need_i64(args, "job_id")?;
    let out = jobs::ddl_for_job(State(st.clone()), Path(id))
        .await
        .map_err(api_msg)?
        .0;
    serde_json::to_value(out).map_err(|e| format!("序列化失败：{e}"))
}

async fn list_runs(st: &AppState, args: &Value) -> Result<Value, String> {
    let limit = args
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(20)
        .clamp(1, 500) as usize;
    let job_id = args.get("job_id").and_then(|v| v.as_i64());
    let status = opt_str(args, "status");
    // 先取 500 条再按条件过滤：run 表行数不大，够用且不用为筛选再造一套 SQL
    let all = runs::list(
        State(st.clone()),
        axum::extract::Query(runs::ListQuery { limit: 500 }),
    )
    .await
    .map_err(api_msg)?
    .0;
    let rows: Vec<Value> = all
        .into_iter()
        .filter(|r| job_id.map(|j| r.job_id == j).unwrap_or(true))
        .filter(|r| {
            status
                .as_deref()
                .map(|s| r.status.eq_ignore_ascii_case(s))
                .unwrap_or(true)
        })
        .take(limit)
        .map(|r| {
            json!({
                "run_id": r.id,
                "job_id": r.job_id,
                "job_name": r.job_name,
                "trigger": r.trigger,
                "status": r.status,
                "total_tables": r.total_tables,
                "ok_tables": r.ok_tables,
                "failed_tables": r.failed_tables,
                "started_at": r.started_at,
                "finished_at": r.finished_at,
                "message": r.message,
            })
        })
        .collect();
    Ok(json!({ "count": rows.len(), "runs": rows }))
}

async fn get_run(st: &AppState, args: &Value) -> Result<Value, String> {
    let id = need_i64(args, "run_id")?;
    let out = runs::detail(State(st.clone()), Path(id))
        .await
        .map_err(api_msg)?
        .0;
    Ok(out)
}

async fn run_job(st: &AppState, args: &Value) -> Result<Value, String> {
    let id = need_i64(args, "job_id")?;
    let out = jobs::run_now(State(st.clone()), Path(id), Bytes::new())
        .await
        .map_err(api_msg)?
        .0;
    Ok(out)
}

async fn set_job_enabled(st: &AppState, args: &Value) -> Result<Value, String> {
    let id = need_i64(args, "job_id")?;
    let enabled = args
        .get("enabled")
        .and_then(|v| v.as_bool())
        .ok_or_else(|| "缺少参数 enabled（true/false）".to_string())?;
    let out = jobs::set_enabled(State(st.clone()), Path(id), Json(EnabledIn { enabled }))
        .await
        .map_err(api_msg)?
        .0;
    Ok(out)
}

async fn create_job(st: &AppState, args: &Value) -> Result<Value, String> {
    let inp = job_in(args)?;
    let out = jobs::create(State(st.clone()), Json(inp))
        .await
        .map_err(api_msg)?
        .0;
    serde_json::to_value(out).map_err(|e| format!("序列化失败：{e}"))
}

async fn update_job(st: &AppState, args: &Value) -> Result<Value, String> {
    let id = need_i64(args, "job_id")?;
    let inp = job_in(args)?;
    let out = jobs::update(State(st.clone()), Path(id), Json(inp))
        .await
        .map_err(api_msg)?
        .0;
    serde_json::to_value(out).map_err(|e| format!("序列化失败：{e}"))
}

async fn delete_job(st: &AppState, args: &Value) -> Result<Value, String> {
    let id = need_i64(args, "job_id")?;
    let _ = jobs::remove(State(st.clone()), Path(id))
        .await
        .map_err(api_msg)?;
    Ok(json!({ "ok": true, "deleted_job_id": id }))
}

// ───────────────────────── 工具清单（schema） ─────────────────────────

fn tool_defs() -> Vec<Value> {
    vec![
        json!({
            "name": "d2x_overview",
            "description": "平台总览：连接数、任务数、启用数、运行数、正在跑的数量，以及最近 5 次非成功的运行。排查『现在什么状态』先调它。",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "d2x_list_connections",
            "description": "列出所有数据库连接（id / 名称 / 类型 hana|mysql|doris / 主机端口 / 默认库）。源可以是 hana 或 mysql，目标必须是 doris。口令不会返回。",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "d2x_list_schemas",
            "description": "列出一个连接下的 schema/库清单。",
            "inputSchema": {
                "type": "object",
                "properties": { "connection_id": { "type": "integer", "description": "连接 id（见 d2x_list_connections）" } },
                "required": ["connection_id"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_list_tables",
            "description": "列出一个 schema 下的表（可带表名关键字 q 过滤）。返回 total 表示匹配总数。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "integer" },
                    "schema": { "type": "string" },
                    "q": { "type": "string", "description": "表名关键字，不区分大小写，可省略" },
                    "limit": { "type": "integer", "default": 200, "minimum": 1, "maximum": 2000 }
                },
                "required": ["connection_id", "schema"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_list_columns",
            "description": "列出一张表的字段（名称、源类型、可空、长度、精度、是否主键、注释）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "integer" },
                    "schema": { "type": "string" },
                    "table": { "type": "string" }
                },
                "required": ["connection_id", "schema", "table"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_column_map",
            "description": "看一张源表每列的『源类型 → Doris 类型』映射和主键。HANA 与 MySQL 走不同规则（MySQL 的 unsigned 会升档、tinyint(1) 变 boolean、text/blob 系列变 text、json 变 json）。建任务前先用它确认映射。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "connection_id": { "type": "integer", "description": "源连接 id（见 d2x_list_connections）" },
                    "source_connection_id": { "type": "integer", "description": "connection_id 的别名，二选一" },
                    "source_schema": { "type": "string" },
                    "source_table": { "type": "string" }
                },
                "required": ["source_schema", "source_table"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_ddl_preview",
            "description": "给一个还没保存的任务生成 Doris 建表语句（不会执行）。返回每张目标表的 DDL 和说明（key 模型、分布键、默认值等），建任务前用它检查。",
            "inputSchema": {
                "type": "object",
                "properties": { "job": job_schema() },
                "required": ["job"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_list_jobs",
            "description": "列出同步任务（默认前 100 个，倒序）。返回 id / 名称 / 是否启用 / cron / 源目标连接 / 目标库 / 表数量 / 父任务。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": { "type": "integer", "default": 100, "minimum": 1, "maximum": 1000 },
                    "enabled": { "type": "boolean", "description": "只列启用的（true）或只列停用的（false），省略=全部" }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_get_job",
            "description": "读一个任务的完整定义：包括每张表的源 schema/表、目标表、字段映射、过滤条件、切片、是否自动建表、派生列。",
            "inputSchema": {
                "type": "object",
                "properties": { "job_id": { "type": "integer" } },
                "required": ["job_id"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_job_ddl",
            "description": "给已保存的任务生成 Doris 建表语句（对应界面上的『建表语句』按钮）。",
            "inputSchema": {
                "type": "object",
                "properties": { "job_id": { "type": "integer" } },
                "required": ["job_id"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_list_runs",
            "description": "列运行记录（倒序），可按 job_id、status（RUNNING/SUCCEEDED/FAILED/PARTIAL 等）过滤。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": { "type": "integer", "default": 20, "minimum": 1, "maximum": 500 },
                    "job_id": { "type": "integer" },
                    "status": { "type": "string" }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_get_run",
            "description": "读一次运行的详情：整体状态、每张表的状态/写入行数/源目标行数/报错、事件时间线。",
            "inputSchema": {
                "type": "object",
                "properties": { "run_id": { "type": "integer" } },
                "required": ["run_id"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_run_job",
            "description": "【写】立即触发一个任务跑一轮（异步，立刻返回 run_id；用 d2x_get_run 查结果）。总任务会连带跑所有子任务。",
            "inputSchema": {
                "type": "object",
                "properties": { "job_id": { "type": "integer" } },
                "required": ["job_id"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_set_job_enabled",
            "description": "【写】启用/停用一个任务（连带子任务）。停用只是不再按 cron 调度，手动 d2x_run_job 仍可跑。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "job_id": { "type": "integer" },
                    "enabled": { "type": "boolean" }
                },
                "required": ["job_id", "enabled"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_create_job",
            "description": "【写】新建同步任务。tables 里每张表一条；create_table=true 时目标表不存在会自动按源结构建表（字段可用 columns 只选一部分），false 时写 Doris 已有表（columns 的 dst 要写目标表真实列名，all_columns=true 表示同名全同步）。建之前建议先 d2x_column_map / d2x_ddl_preview 核对。",
            "inputSchema": {
                "type": "object",
                "properties": { "job": job_schema() },
                "required": ["job"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_update_job",
            "description": "【写】整体覆盖一个任务的配置（和新建同构，未传的字段按默认值处理，表清单会被整体替换）。只想启停请用 d2x_set_job_enabled。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "job_id": { "type": "integer" },
                    "job": job_schema()
                },
                "required": ["job_id", "job"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "d2x_delete_job",
            "description": "【写】删除任务（总任务被删只解散子任务，不连带删除）。删除不可恢复。",
            "inputSchema": {
                "type": "object",
                "properties": { "job_id": { "type": "integer" } },
                "required": ["job_id"],
                "additionalProperties": false
            }
        }),
    ]
}

fn job_schema() -> Value {
    json!({
        "type": "object",
        "description": "同步任务定义",
        "required": ["name", "source_conn_id", "target_conn_id", "target_db", "tables"],
        "properties": {
            "name": { "type": "string", "description": "任务名，全局唯一" },
            "source_conn_id": { "type": "integer", "description": "源连接 id（hana 或 mysql）" },
            "target_conn_id": { "type": "integer", "description": "目标连接 id，必须是 doris" },
            "target_db": { "type": "string", "description": "Doris 库名；留空则用目标连接的默认库" },
            "cron": { "type": ["string", "null"], "description": "5 段 cron（分 时 日 月 周）；enabled=false 时可空" },
            "enabled": { "type": "boolean", "default": false },
            "parallelism": { "type": "integer", "default": 4, "description": "并行度" },
            "verify_rows": { "type": "boolean", "default": false, "description": "跑完比对源/目标行数" },
            "truncate_before": { "type": "boolean", "default": false, "description": "写入前先 TRUNCATE 目标表（全量覆盖）" },
            "notify": { "type": ["string", "null"], "enum": ["fail", "all", "none", null] },
            "sla_minutes": { "type": "integer", "default": 0 },
            "alert_after_fails": { "type": "integer", "default": 3 },
            "tables": { "type": "array", "minItems": 1, "items": job_table_schema() }
        },
        "additionalProperties": false
    })
}

fn job_table_schema() -> Value {
    json!({
        "type": "object",
        "description": "一张要同步的表",
        "required": ["source_schema", "source_table", "target_table"],
        "properties": {
            "source_schema": { "type": "string" },
            "source_table": { "type": "string" },
            "target_table": { "type": "string", "description": "Doris 表名（自动建表时按这个名字建；写已有表时必须是已存在的表）" },
            "create_table": { "type": "boolean", "default": true, "description": "true=目标表不存在时自动建表；false=只写已有 Doris 表" },
            "all_columns": { "type": "boolean", "default": true, "description": "true=同步全部同名列；false=只同步 columns 里列出的" },
            "columns": {
                "type": "array",
                "description": "字段映射；all_columns=false 时必填。dst 是目标列名（写已有表时要和目标表列名一致，通常同名）",
                "items": {
                    "type": "object",
                    "required": ["src", "dst"],
                    "properties": {
                        "src": { "type": "string", "description": "源列名" },
                        "dst": { "type": "string", "description": "目标列名" },
                        "data_type": { "type": ["string", "null"], "description": "源类型，仅展示用，可省略" }
                    },
                    "additionalProperties": false
                }
            },
            "where_condition": { "type": ["string", "null"], "description": "增量过滤（HANA/MySQL 语法），支持 :since / :yesterday 之类的参数占位" },
            "load_mode": { "type": "string", "enum": ["full", "slice"], "default": "full", "description": "slice=按列切片（目前只对 HANA 源生效）" },
            "slice_column": { "type": ["string", "null"] },
            "slice_days": { "type": "integer", "default": 2 },
            "delete_before": { "type": ["boolean", "null"], "description": "true=写入前按同一个 WHERE 删目标表旧行" },
            "link_table": { "type": ["string", "null"], "description": "关联同步：跟着哪张表的增量走" },
            "link_col": { "type": ["string", "null"] },
            "link_self": { "type": ["string", "null"] },
            "extra_cols": {
                "type": "array",
                "description": "派生列：目标表多出来的列，值由源端表达式算出来",
                "items": {
                    "type": "object",
                    "required": ["name", "expr"],
                    "properties": {
                        "name": { "type": "string" },
                        "expr": { "type": "string", "description": "源端 SQL 表达式，如 SUBSTR(ERDAT,1,4)" }
                    },
                    "additionalProperties": false
                }
            }
        },
        "additionalProperties": false
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_list_is_unique_and_complete() {
        let defs = tool_defs();
        assert!(defs.len() >= 15, "工具太少：{}", defs.len());
        let mut names: Vec<&str> = defs.iter().map(|d| d["name"].as_str().unwrap()).collect();
        let n = names.len();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), n, "工具名重复");
        for must in [
            "d2x_list_connections",
            "d2x_column_map",
            "d2x_create_job",
            "d2x_run_job",
        ] {
            assert!(names.contains(&must), "缺少工具 {must}");
        }
        for d in defs {
            assert_eq!(
                d["inputSchema"]["type"], "object",
                "{} 的 inputSchema 不是 object",
                d["name"]
            );
            assert_eq!(
                d["inputSchema"]["additionalProperties"], false,
                "{} 未封闭参数",
                d["name"]
            );
        }
    }

    #[test]
    fn key_scope_read_and_write() {
        assert!(scope_ok("", false), "空 apis 应可读");
        assert!(!scope_ok("", true), "空 apis 不该能写");
        assert!(scope_ok("mcp", false));
        assert!(!scope_ok("mcp", true));
        assert!(scope_ok("mcp:write", false));
        assert!(scope_ok("mcp:write", true));
        assert!(scope_ok("*", true));
        assert!(!scope_ok("open:query", true), "只有 open:query 不该能写");
        assert!(
            scope_ok("open:query, mcp", false),
            "逗号列表里带 mcp 应可读"
        );
    }

    #[test]
    fn scope_ok_edge_cases_stay_read_only() {
        // 空串 / 纯空白 / 纯逗号 = 只读（空串不是“全权”）。
        for s in ["", "   ", ", ,"] {
            assert!(scope_ok(s, false), "{s:?} 应可读");
            assert!(!scope_ok(s, true), "{s:?} 不该能写");
        }
        // 逗号列表 + 空白：`mcp:read` 只读，`mcp:write` / `*` 读写。
        assert!(scope_ok(" mcp:read , open:query ", false));
        assert!(!scope_ok(" mcp:read , open:query ", true));
        assert!(scope_ok(" open:query , mcp:write ", true));
        assert!(scope_ok("mcp:read,*", true));
        // 大小写敏感：MCP:WRITE 不授予写权限（签发闸门另行按大小写不敏感识别并只允许 admin）。
        assert!(!scope_ok("MCP:WRITE", true));
        // 只有精确 token 才算，不能前缀/子串误判。
        assert!(!scope_ok("mcp:write2", true));
        assert!(!scope_ok("open:mcp:write", true));
        assert!(scope_ok("mcp:write", false) && scope_ok("mcp:write", true));
    }

    #[test]
    fn write_tools_match_dispatch() {
        for t in [
            "d2x_create_job",
            "d2x_update_job",
            "d2x_delete_job",
            "d2x_run_job",
            "d2x_set_job_enabled",
        ] {
            assert!(is_write_tool(t), "{t} 应算写操作");
        }
        for t in [
            "d2x_list_jobs",
            "d2x_get_job",
            "d2x_column_map",
            "d2x_overview",
            "d2x_job_ddl",
        ] {
            assert!(!is_write_tool(t), "{t} 不该算写操作");
        }
    }

    #[test]
    fn job_schema_shape() {
        let s = job_schema();
        let req: Vec<&str> = s["required"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert!(req.contains(&"tables"), "job 必须要求 tables");
        assert!(job_table_schema()["properties"]["create_table"].is_object());
        assert!(job_table_schema()["properties"]["columns"].is_object());
    }

    #[test]
    fn need_i64_reports_missing_key() {
        let e = need_i64(&json!({}), "job_id").unwrap_err();
        assert!(e.contains("job_id"), "报错要带参数名：{e}");
        assert_eq!(need_i64(&json!({"job_id": 7}), "job_id").unwrap(), 7);
    }

    #[test]
    fn map_in_accepts_both_conn_id_names() {
        let a = map_in(&json!({"connection_id": 7, "source_schema": "S", "source_table": "T"}))
            .unwrap();
        assert_eq!(a.source_conn_id, 7);
        let b =
            map_in(&json!({"source_connection_id": 8, "source_schema": "S", "source_table": "T"}))
                .unwrap();
        assert_eq!(b.source_conn_id, 8);
        let e = map_in(&json!({"source_schema": "S", "source_table": "T"})).unwrap_err();
        assert!(e.contains("connection_id"), "报错要提示 connection_id：{e}");
    }
}
