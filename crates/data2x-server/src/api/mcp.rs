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
//!
//! ## 滥用边界（P2-05）
//!
//! JSON-RPC 批量数组不再「入口只 verify_key 一次、其余条白嫖」：入口校验计第 1 次，
//! 批量里**每一条**子请求都在自己的任务里再过一次 `verify_key`（同一把密钥、同一张
//! api_key 行），所以每一条都消耗 per-minute / QPS / 当日配额，任何一条被限流/停用/
//! 过期都只让他自己失败（JSON-RPC error，带 HTTP 状态与 Retry-After 提示），不影响
//! 其他条。批量的硬上限（全部可用 env 调整，非法值被夹到安全区间）：
//!
//! - `DATA2X_MCP_MAX_BATCH`：单批最多条数，默认 32（1..=1000）；
//! - `DATA2X_MCP_MAX_BODY_BYTES`：请求体字节上限，默认 1 MiB（64 B..=16 MiB），
//!   既在路由层用 `DefaultBodyLimit` 拦截，也在 handler 里再判一次（直接调用也不绕过）；
//! - `DATA2X_MCP_BATCH_CONCURRENCY`：单批同时执行的任务数，默认 4（1..=32）；
//! - `DATA2X_MCP_BATCH_TIMEOUT_MS`：单批总执行时间上限，默认 30000 ms（50..=600000），
//!   到点后未完成的条目统一中止并各自返回 JSON-RPC error（code -32000, data.timed_out）。
//!
//! 被拒绝/超时的 tools/call 同样落 mcp_audit（ok=0、error=原因）；读取与写入工具走同一
//! 条校验路径，写工具额外按 `is_write_tool` 标 write=1。

use crate::api::jobs::{self, ColumnMapIn, EnabledIn, JobIn};
use crate::api::key_auth::{verify_key, KeyCtx};
use crate::api::runs;
use crate::error::ApiError;
use crate::state::AppState;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use sqlx::Row;
use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

pub const PROTOCOL_VERSION: &str = "2025-06-18";

pub fn routes() -> Router<AppState> {
    // 请求体硬上限在路由层就生效（畸形/超大 body 不会先被完整读进内存再校验）；
    // rpc_with 里还会按同一上限再判一次，保证直接调用也不绕过。
    let limits = McpLimits::from_env();
    Router::new()
        .route("/mcp", post(rpc).get(get_mcp))
        .layer(DefaultBodyLimit::max(limits.max_body_bytes))
}

// ───────────────────────── P2-05：MCP 滥用边界 ─────────────────────────

/// MCP 批量的硬上限。默认值可用 env 覆盖（启动/每次请求读取均可，非法值被夹取）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct McpLimits {
    /// 单批最多条数（`DATA2X_MCP_MAX_BATCH`，默认 32）。
    pub max_batch_items: usize,
    /// 请求体最大字节数（`DATA2X_MCP_MAX_BODY_BYTES`，默认 1 MiB）。
    pub max_body_bytes: usize,
    /// 单批并发执行数（`DATA2X_MCP_BATCH_CONCURRENCY`，默认 4）。
    pub batch_concurrency: usize,
    /// 单批总执行时间上限（`DATA2X_MCP_BATCH_TIMEOUT_MS`，默认 30 s）。
    pub batch_timeout_ms: u64,
}

impl Default for McpLimits {
    fn default() -> Self {
        McpLimits {
            max_batch_items: 32,
            max_body_bytes: 1024 * 1024,
            batch_concurrency: 4,
            batch_timeout_ms: 30_000,
        }
    }
}

fn env_clamped(raw: Option<&str>, default: u64, min: u64, max: u64) -> u64 {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(default)
        .clamp(min, max)
}

impl McpLimits {
    /// 纯函数：从四个原始字符串构造并夹取（`None`/空/非法 → 默认值）。
    pub fn from_values(
        max_batch_items: Option<&str>,
        max_body_bytes: Option<&str>,
        batch_concurrency: Option<&str>,
        batch_timeout_ms: Option<&str>,
    ) -> Self {
        let d = McpLimits::default();
        McpLimits {
            max_batch_items: env_clamped(max_batch_items, d.max_batch_items as u64, 1, 1000)
                as usize,
            max_body_bytes: env_clamped(
                max_body_bytes,
                d.max_body_bytes as u64,
                64,
                16 * 1024 * 1024,
            ) as usize,
            batch_concurrency: env_clamped(batch_concurrency, d.batch_concurrency as u64, 1, 32)
                as usize,
            batch_timeout_ms: env_clamped(batch_timeout_ms, d.batch_timeout_ms, 50, 600_000),
        }
    }

    /// 便于单测注入 env 查询函数。
    pub fn from_lookup<F: Fn(&str) -> Option<String>>(lookup: F) -> Self {
        let a = lookup("DATA2X_MCP_MAX_BATCH");
        let b = lookup("DATA2X_MCP_MAX_BODY_BYTES");
        let c = lookup("DATA2X_MCP_BATCH_CONCURRENCY");
        let t = lookup("DATA2X_MCP_BATCH_TIMEOUT_MS");
        McpLimits::from_values(a.as_deref(), b.as_deref(), c.as_deref(), t.as_deref())
    }

    pub fn from_env() -> Self {
        McpLimits::from_lookup(|k| std::env::var(k).ok())
    }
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
    let limits = McpLimits::from_env();
    rpc_with(st, headers, &body, limits).await
}

/// `rpc` 的可注入上限实现（测试直接调用；路由层的 body 上限在 `routes()` 里另设）。
async fn rpc_with(st: AppState, headers: HeaderMap, body: &[u8], limits: McpLimits) -> Response {
    // P2-05：请求体字节上限（路由层 DefaultBodyLimit 之外再判一次，防止绕过路由直接调用）。
    if body.len() > limits.max_body_bytes {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({
                "error": format!(
                    "请求体过大：{} 字节，超过 MCP 上限 {} 字节（DATA2X_MCP_MAX_BODY_BYTES）",
                    body.len(),
                    limits.max_body_bytes
                )
            })),
        )
            .into_response();
    }
    // 认证：auth 关掉的本地部署先放行（和 /api 的守卫口径一致）
    let key = if st.cfg.auth_on {
        match verify_key(&st, &headers).await {
            Ok(k) => Some(k),
            Err(e) => return (e.status, Json(json!({ "error": e.message }))).into_response(),
        }
    } else {
        None
    };

    let req: Value = match serde_json::from_slice(body) {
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
        return rpc_batch(&st, key, arr, &headers, limits).await;
    }
    let one = handle_one(&st, &key, &req).await;
    if one.is_null() {
        // 通知（notification）没有 id，规范要求 202 + 空 body
        return StatusCode::ACCEPTED.into_response();
    }
    rpc_json(one)
}

fn clone_key(k: &KeyCtx) -> KeyCtx {
    KeyCtx {
        id: k.id,
        name: k.name.clone(),
        apis: k.apis.clone(),
    }
}

/// 单条 tools/call 请求的身份信息（审计/超时回包用）。
fn audit_for_item(
    st: &AppState,
    key: &Option<KeyCtx>,
    item: &Value,
) -> Option<(String, bool, Value)> {
    if item.get("method").and_then(|m| m.as_str()) != Some("tools/call") {
        return None;
    }
    let params = item.get("params").cloned().unwrap_or_else(|| json!({}));
    let name = params
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let _ = (st, key);
    Some((name.clone(), is_write_tool(&name), args))
}

/// 记录一条被拒绝/超时的 tools/call（ok=false）。非 tools/call 不落审计（与成功路径一致）。
async fn audit_item_failure(
    st: &AppState,
    key: &Option<KeyCtx>,
    item: &Value,
    error: &str,
    ms: i64,
) {
    if let Some((name, write, args)) = audit_for_item(st, key, item) {
        audit(st, key, &name, write, &args, false, Some(error), ms).await;
    }
}

/// 在 `concurrency` 与总时长 `timeout_ms` 限制下跑完一批子请求，结果按原下标回填。
/// 超时仍未完成的槽位在返回的 `timed_out` 里标 true（调用方负责把它们换成错误响应）。
async fn run_bounded_batch<F, Fut>(
    items: &[Value],
    concurrency: usize,
    timeout_ms: u64,
    run: F,
) -> (Vec<Value>, Vec<bool>)
where
    F: Fn(usize, Value) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Value> + Send + 'static,
{
    let n = items.len();
    let mut out: Vec<Value> = vec![Value::Null; n];
    let mut done = vec![false; n];
    if n == 0 {
        return (out, done);
    }
    let concurrency = concurrency.max(1);
    let run = Arc::new(run);
    let sem = Arc::new(Semaphore::new(concurrency));
    let mut set: JoinSet<(usize, Value)> = JoinSet::new();
    let mut pending: HashMap<tokio::task::Id, usize> = HashMap::new();
    let mut next_idx = 0usize;
    let deadline =
        tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms.max(1));

    let spawn = |set: &mut JoinSet<(usize, Value)>,
                 pending: &mut HashMap<tokio::task::Id, usize>,
                 idx: usize| {
        let sem = sem.clone();
        let run = run.clone();
        let item = items[idx].clone();
        let handle = set.spawn(async move {
            // 信号量在任务内部获取：无论谁先被调度，同时在执行的都不超过 concurrency。
            let _permit = sem.acquire_owned().await.ok();
            let v = run(idx, item).await;
            (idx, v)
        });
        pending.insert(handle.id(), idx);
    };
    while next_idx < n && set.len() < concurrency {
        spawn(&mut set, &mut pending, next_idx);
        next_idx += 1;
    }
    loop {
        if set.is_empty() {
            break;
        }
        match tokio::time::timeout_at(deadline, set.join_next()).await {
            Ok(Some(Ok((i, v)))) => {
                out[i] = v;
                done[i] = true;
                if next_idx < n {
                    spawn(&mut set, &mut pending, next_idx);
                    next_idx += 1;
                }
            }
            Ok(Some(Err(join_err))) => {
                // 子任务 panic：只让那一条变成错误，其他条继续。
                if let Some(i) = pending.remove(&join_err.id()) {
                    out[i] = json!({
                        "jsonrpc": "2.0",
                        "id": items[i].get("id").cloned().unwrap_or(Value::Null),
                        "error": { "code": -32603, "message": "批量中的该条执行异常终止" }
                    });
                    done[i] = true;
                }
                if next_idx < n {
                    spawn(&mut set, &mut pending, next_idx);
                    next_idx += 1;
                }
            }
            Ok(None) => break,
            Err(_) => {
                // 总执行时间到：中止所有在飞任务并等它们收尾，再统一标超时。
                set.abort_all();
                while set.join_next().await.is_some() {}
                break;
            }
        }
    }
    let timed_out: Vec<bool> = done.iter().map(|d| !*d).collect();
    (out, timed_out)
}

/// 批量请求：条数硬上限 + 每一条独立计费/限流 + 有界并发 + 总时长上限。
async fn rpc_batch(
    st: &AppState,
    initial_key: Option<KeyCtx>,
    arr: &[Value],
    headers: &HeaderMap,
    limits: McpLimits,
) -> Response {
    // P2-05：单批条数硬上限——在逐条执行之前就拒绝，超大批量不会消耗任何一条配额。
    if arr.len() > limits.max_batch_items {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": {
                    "code": -32600,
                    "message": format!(
                        "批量请求过大：{} 条，超过单批上限 {} 条（DATA2X_MCP_MAX_BATCH）",
                        arr.len(),
                        limits.max_batch_items
                    )
                }
            })),
        )
            .into_response();
    }
    let first: Arc<Option<KeyCtx>> = Arc::new(initial_key.as_ref().map(clone_key));
    let run_st = st.clone();
    let run_headers = headers.clone();
    let uid = run_st.cfg.auth_on;
    let run = move |i: usize, one: Value| {
        let st3 = run_st.clone();
        let h3 = run_headers.clone();
        let first3 = first.clone();
        async move {
            if i == 0 {
                // 第 1 条：入口的 verify_key 已计费，这里不重复扣。
                let key: Option<KeyCtx> = first3.as_ref().as_ref().map(clone_key);
                handle_one(&st3, &key, &one).await
            } else if !uid {
                // 认证关闭的本地开发形态（启动闸门已限定 dev+loopback）：兼容旧行为。
                handle_one(&st3, &None, &one).await
            } else {
                // 其余每一条都在自己的任务里重新 verify_key：同一把钥匙、同一行配额，
                // 每条都消耗 per-minute / QPS / 当日配额，并重新检查停用/过期/范围。
                match verify_key(&st3, &h3).await {
                    Ok(k) => handle_one(&st3, &Some(k), &one).await,
                    Err(e) => {
                        let msg = e.message.clone();
                        let owner: Option<KeyCtx> = first3.as_ref().as_ref().map(clone_key);
                        audit_item_failure(&st3, &owner, &one, &msg, 0).await;
                        json!({
                            "jsonrpc": "2.0",
                            "id": one.get("id").cloned().unwrap_or(Value::Null),
                            "error": {
                                "code": -32000,
                                "message": msg,
                                "data": {
                                    "status": e.status.as_u16(),
                                    "retry_after_ms": e.retry_after_ms
                                }
                            }
                        })
                    }
                }
            }
        }
    };
    let (mut out, timed_out) =
        run_bounded_batch(arr, limits.batch_concurrency, limits.batch_timeout_ms, run).await;
    for (i, to) in timed_out.iter().enumerate() {
        if !*to {
            continue;
        }
        let msg = format!(
            "批量请求总执行时间超过上限 {} ms，本条未完成（DATA2X_MCP_BATCH_TIMEOUT_MS）",
            limits.batch_timeout_ms
        );
        out[i] = timeout_item_value(&arr[i], limits.batch_timeout_ms);
        audit_item_failure(
            st,
            &initial_key,
            &arr[i],
            &msg,
            limits.batch_timeout_ms as i64,
        )
        .await;
    }
    rpc_json(Value::Array(out))
}

/// 超时条目的 JSON-RPC error 形状（保留原 id；data 里带 504/timed_out 便于客户端区分）。
fn timeout_item_value(item: &Value, timeout_ms: u64) -> Value {
    let id = item.get("id").cloned().unwrap_or(Value::Null);
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": -32000,
            "message": format!(
                "批量请求总执行时间超过上限 {} ms，本条未完成（DATA2X_MCP_BATCH_TIMEOUT_MS）",
                timeout_ms
            ),
            "data": { "status": 504, "timed_out": true }
        }
    })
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

    // ───────────────────────── P2-05：MCP 滥用边界测试 ─────────────────────────

    use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
    use tower::ServiceExt;

    static NEXT_KEY_ID: AtomicI64 = AtomicI64::new(90001);

    fn next_key_id() -> i64 {
        NEXT_KEY_ID.fetch_add(1, Ordering::SeqCst)
    }

    fn test_settings() -> crate::state::Settings {
        crate::state::Settings {
            engine: "native".into(),
            st_url: "http://127.0.0.1:1".into(),
            work_dir: std::env::temp_dir()
                .join("d2x-mcp-tests")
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
            auth_on: true,
            session_hours: 24,
        }
    }

    async fn test_state(tag: &str) -> (AppState, std::path::PathBuf) {
        let path = std::env::temp_dir().join(format!(
            "d2x-mcp-{tag}-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let db = crate::db::open(path.to_str().unwrap()).await.unwrap();
        let cfg = Arc::new(test_settings());
        let st = AppState {
            db,
            st: crate::engine::seatunnel::StClient::new(cfg.st_url.clone()),
            native: Arc::new(crate::engine::native::Hub::new()),
            running: Default::default(),
            sem: Arc::new(tokio::sync::Semaphore::new(1)),
            gate: Arc::new(crate::engine::resource::Gate::new()),
            limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
            cfg,
        };
        (st, path)
    }

    fn cleanup(path: &std::path::Path) {
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
    }

    /// 直接插一把测试密钥（唯一 id，避免命中进程级 per-minute / 令牌桶静态表）。
    async fn add_key(
        st: &AppState,
        apis: &str,
        per_minute: i64,
        qps: f64,
        quota_per_day: i64,
        enabled: bool,
    ) -> (i64, String) {
        let id = next_key_id();
        let prefix = format!("{:08x}", id as u32);
        // 高熵唯一 token：d2x_ + 8 hex 前缀 + 56 hex 主体（共 64 hex），sha256(整串) 存库。
        let token = format!("d2x_{prefix}{:056x}", id as u128);
        let hash = crate::auth::sha256_hex(&token);
        sqlx::query(
            "INSERT INTO api_key (id,name,prefix,hash,apis,per_minute,qps,quota_per_day,enabled,created_at) \
             VALUES (?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(id)
        .bind(format!("k{id}"))
        .bind(&prefix)
        .bind(&hash)
        .bind(apis)
        .bind(per_minute)
        .bind(qps)
        .bind(quota_per_day)
        .bind(if enabled { 1i64 } else { 0i64 })
        .bind(crate::db::now())
        .execute(&st.db)
        .await
        .expect("插入测试 api_key");
        (id, token)
    }

    fn auth_headers(token: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            axum::http::header::AUTHORIZATION,
            format!("Bearer {token}").parse().unwrap(),
        );
        h
    }

    fn init_item(id: i64) -> Value {
        json!({
            "jsonrpc": "2.0", "id": id, "method": "initialize",
            "params": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "t", "version": "1" }
            }
        })
    }

    fn call_item(id: i64, tool: &str, args: Value) -> Value {
        json!({
            "jsonrpc": "2.0", "id": id, "method": "tools/call",
            "params": { "name": tool, "arguments": args }
        })
    }

    async fn mcp_call(
        st: &AppState,
        headers: HeaderMap,
        body: Value,
        limits: McpLimits,
    ) -> (StatusCode, Value) {
        let raw = body.to_string();
        let resp = rpc_with(st.clone(), headers, raw.as_bytes(), limits).await;
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 22)
            .await
            .expect("读取 MCP 响应体");
        let v: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, v)
    }

    #[test]
    fn mcp_limits_defaults_and_clamping() {
        let d = McpLimits::from_lookup(|_| None);
        assert_eq!(d, McpLimits::default());
        assert_eq!(d.max_batch_items, 32);
        assert_eq!(d.max_body_bytes, 1024 * 1024);
        assert_eq!(d.batch_concurrency, 4);
        assert_eq!(d.batch_timeout_ms, 30_000);

        // 过小/过大/非法全部被夹到安全区间或回退默认。
        let x = McpLimits::from_lookup(|k| {
            Some(
                match k {
                    "DATA2X_MCP_MAX_BATCH" => "0",
                    "DATA2X_MCP_MAX_BODY_BYTES" => "999999999999",
                    "DATA2X_MCP_BATCH_CONCURRENCY" => "999",
                    "DATA2X_MCP_BATCH_TIMEOUT_MS" => "abc",
                    _ => "",
                }
                .to_string(),
            )
        });
        assert_eq!(x.max_batch_items, 1);
        assert_eq!(x.max_body_bytes, 16 * 1024 * 1024);
        assert_eq!(x.batch_concurrency, 32);
        assert_eq!(x.batch_timeout_ms, 30_000);

        let y = McpLimits::from_lookup(|k| {
            Some(
                match k {
                    "DATA2X_MCP_MAX_BATCH" => "2",
                    "DATA2X_MCP_MAX_BODY_BYTES" => "10",
                    "DATA2X_MCP_BATCH_CONCURRENCY" => "0",
                    "DATA2X_MCP_BATCH_TIMEOUT_MS" => "5",
                    _ => "",
                }
                .to_string(),
            )
        });
        assert_eq!(
            (
                y.max_batch_items,
                y.max_body_bytes,
                y.batch_concurrency,
                y.batch_timeout_ms
            ),
            (2, 64, 1, 50)
        );
    }

    #[tokio::test]
    async fn bounded_batch_respects_concurrency_and_order() {
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let a2 = active.clone();
        let m2 = max_active.clone();
        let items: Vec<Value> = (0..6).map(|i| json!({ "i": i })).collect();
        let run = move |i: usize, item: Value| {
            let a = a2.clone();
            let m = m2.clone();
            async move {
                let cur = a.fetch_add(1, Ordering::SeqCst) + 1;
                m.fetch_max(cur, Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                a.fetch_sub(1, Ordering::SeqCst);
                json!({ "idx": i, "orig": item["i"] })
            }
        };
        let (out, timed_out) = run_bounded_batch(&items, 2, 5_000, run).await;
        assert!(timed_out.iter().all(|t| !*t), "不应有超时：{timed_out:?}");
        for i in 0..6 {
            assert_eq!(out[i]["idx"], i as i64, "结果必须按原下标回填：{out:?}");
            assert_eq!(out[i]["orig"], i as i64);
        }
        assert_eq!(
            max_active.load(Ordering::SeqCst),
            2,
            "同时在飞的子任务应恰为并发上限 2"
        );
        assert_eq!(active.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn bounded_batch_times_out_and_aborts_in_flight() {
        let items: Vec<Value> = (0..3).map(|i| json!({ "i": i })).collect();
        let run = move |i: usize, _item: Value| async move {
            if i == 0 {
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            }
            json!({ "done": i })
        };
        let t0 = std::time::Instant::now();
        let (out, timed_out) = run_bounded_batch(&items, 1, 60, run).await;
        assert!(
            t0.elapsed() < std::time::Duration::from_millis(1500),
            "总时长上限应生效，实际 {:?}",
            t0.elapsed()
        );
        assert_eq!(timed_out, vec![true, true, true]);
        assert!(out.iter().all(|v| v.is_null()), "未完成槽位不应有成功值");
    }

    #[test]
    fn timeout_item_keeps_id_and_flags_504() {
        let v = timeout_item_value(
            &json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call" }),
            1234,
        );
        assert_eq!(v["jsonrpc"], "2.0");
        assert_eq!(v["id"], 7);
        assert_eq!(v["error"]["code"], -32000);
        assert_eq!(v["error"]["data"]["status"], 504);
        assert_eq!(v["error"]["data"]["timed_out"], true);
        assert!(v["error"]["message"].as_str().unwrap().contains("1234"));
    }

    #[tokio::test]
    async fn batch_over_item_limit_is_rejected_before_any_work() {
        let (st, path) = test_state("batch-limit").await;
        let (_kid, token) = add_key(&st, "*", 100, 0.0, 0, true).await;
        let headers = auth_headers(&token);
        let limits = McpLimits {
            max_batch_items: 2,
            ..Default::default()
        };
        let (status, v) = mcp_call(
            &st,
            headers.clone(),
            json!([init_item(1), init_item(2), init_item(3)]),
            limits,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
        let msg = v["error"]["message"].as_str().unwrap_or("");
        assert!(msg.contains("超过单批上限 2 条"), "{msg}");
        assert!(msg.contains("DATA2X_MCP_MAX_BATCH"), "{msg}");
        // 整批在逐条执行前就被拒绝：没有任何工具被调用、没有审计行。
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM mcp_audit")
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!(n, 0, "超限批量不应执行任何子请求");

        // 恰好等于上限的批量正常执行。
        let (status2, v2) =
            mcp_call(&st, headers, json!([init_item(1), init_item(2)]), limits).await;
        assert_eq!(status2, StatusCode::OK, "{v2}");
        let arr = v2.as_array().expect("批量响应应为数组");
        assert_eq!(arr.len(), 2);
        assert!(
            arr[0]["result"].is_object() && arr[1]["result"].is_object(),
            "{v2}"
        );
        cleanup(&path);
    }

    #[tokio::test]
    async fn disabled_or_missing_key_is_rejected() {
        let (st, path) = test_state("disabled-key").await;
        let limits = McpLimits::default();
        // 匿名
        let (status, v) = mcp_call(&st, HeaderMap::new(), json!(init_item(1)), limits).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
        // 停用的密钥
        let (_kid, token) = add_key(&st, "*", 100, 0.0, 0, false).await;
        let (status2, v2) =
            mcp_call(&st, auth_headers(&token), json!([init_item(1)]), limits).await;
        assert_eq!(status2, StatusCode::FORBIDDEN, "{v2}");
        assert!(
            v2["error"].as_str().unwrap_or("").contains("已停用"),
            "{v2}"
        );
        cleanup(&path);
    }

    #[tokio::test]
    async fn batch_every_item_counts_toward_per_minute_quota() {
        let (st, path) = test_state("batch-rpm").await;
        let (kid, token) = add_key(&st, "*", 2, 0.0, 0, true).await;
        let headers = auth_headers(&token);
        let limits = McpLimits {
            batch_concurrency: 1,
            ..Default::default()
        };
        let body = json!([
            call_item(1, "d2x_overview", json!({})),
            call_item(2, "d2x_overview", json!({})),
            call_item(3, "d2x_overview", json!({})),
        ]);
        let (status, v) = mcp_call(&st, headers, body, limits).await;
        assert_eq!(status, StatusCode::OK, "{v}");
        let arr = v.as_array().expect("批量响应应为数组");
        assert_eq!(arr.len(), 3);
        assert!(arr[0]["result"].is_object(), "第 1 条应成功：{}", arr[0]);
        assert!(arr[1]["result"].is_object(), "第 2 条应成功：{}", arr[1]);
        let msg = arr[2]["error"]["message"].as_str().unwrap_or("");
        assert!(
            msg.contains("每分钟"),
            "第 3 条应被每分钟配额拒绝：{}",
            arr[2]
        );
        assert_eq!(arr[2]["error"]["code"], -32000);
        assert_eq!(arr[2]["error"]["data"]["status"], 429);
        let id3 = arr[2]["id"].as_i64();
        assert_eq!(id3, Some(3), "被拒条目要保留自己的 id");

        // 读工具调用也全部落审计：2 条成功 + 1 条被拒。
        let rows = sqlx::query("SELECT key_id, tool, write, ok, error FROM mcp_audit ORDER BY id")
            .fetch_all(&st.db)
            .await
            .unwrap();
        assert_eq!(rows.len(), 3, "被拒绝的第 3 条也要审计");
        for (i, r) in rows.iter().enumerate() {
            assert_eq!(r.get::<i64, _>("key_id"), kid);
            assert_eq!(r.get::<String, _>("tool"), "d2x_overview");
            assert_eq!(r.get::<i64, _>("write"), 0);
            assert_eq!(r.get::<i64, _>("ok"), if i < 2 { 1 } else { 0 });
        }
        let e = rows[2]
            .get::<Option<String>, _>("error")
            .unwrap_or_default();
        assert!(e.contains("每分钟"), "审计 error 应记原因：{e}");
        cleanup(&path);
    }

    #[tokio::test]
    async fn batch_every_item_counts_toward_daily_quota() {
        let (st, path) = test_state("batch-daily").await;
        let (kid, token) = add_key(&st, "*", 100, 0.0, 2, true).await;
        let headers = auth_headers(&token);
        let limits = McpLimits {
            batch_concurrency: 1,
            ..Default::default()
        };
        let body = json!([
            call_item(1, "d2x_overview", json!({})),
            call_item(2, "d2x_overview", json!({})),
            call_item(3, "d2x_overview", json!({})),
        ]);
        let (status, v) = mcp_call(&st, headers, body, limits).await;
        assert_eq!(status, StatusCode::OK, "{v}");
        let arr = v.as_array().expect("批量响应应为数组");
        assert!(arr[0]["result"].is_object(), "{}", arr[0]);
        assert!(arr[1]["result"].is_object(), "{}", arr[1]);
        let msg = arr[2]["error"]["message"].as_str().unwrap_or("");
        assert!(
            msg.contains("当日配额"),
            "第 3 条应被当日配额拒绝：{}",
            arr[2]
        );
        assert_eq!(arr[2]["error"]["data"]["status"], 429);
        // 每条都真的写了配额表（超限的第 3 条也计数，和 /api 口径一致）。
        let used: i64 = sqlx::query_scalar("SELECT used FROM api_quota WHERE key_id=?")
            .bind(kid)
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!(used, 3, "批量 3 条都应在 api_quota 里计数");
        cleanup(&path);
    }

    #[tokio::test]
    async fn batch_every_item_consumes_qps_token() {
        let (st, path) = test_state("batch-qps").await;
        // qps=1 → 突发容量 2：入口 1 个 + 第 2 条 1 个，第 3 条必须被拒。
        let (_kid, token) = add_key(&st, "*", 100, 1.0, 0, true).await;
        let headers = auth_headers(&token);
        let limits = McpLimits {
            batch_concurrency: 1,
            ..Default::default()
        };
        let body = json!([
            call_item(1, "d2x_overview", json!({})),
            call_item(2, "d2x_overview", json!({})),
            call_item(3, "d2x_overview", json!({})),
        ]);
        let (status, v) = mcp_call(&st, headers, body, limits).await;
        assert_eq!(status, StatusCode::OK, "{v}");
        let arr = v.as_array().expect("批量响应应为数组");
        assert!(arr[0]["result"].is_object(), "{}", arr[0]);
        assert!(arr[1]["result"].is_object(), "{}", arr[1]);
        let msg = arr[2]["error"]["message"].as_str().unwrap_or("");
        assert!(msg.contains("每秒"), "第 3 条应被 QPS 限流拒绝：{}", arr[2]);
        assert_eq!(arr[2]["error"]["data"]["status"], 429);
        assert!(
            arr[2]["error"]["data"]["retry_after_ms"].is_number(),
            "QPS 拒绝应带 retry_after_ms：{}",
            arr[2]
        );
        cleanup(&path);
    }

    #[tokio::test]
    async fn read_and_write_tools_are_both_audited_with_write_flag() {
        let (st, path) = test_state("audit-rw").await;
        let (kid, token) = add_key(&st, "*", 100, 0.0, 0, true).await;
        let headers = auth_headers(&token);
        let limits = McpLimits {
            batch_concurrency: 1,
            ..Default::default()
        };
        // d2x_create_job 缺 tables → 工具级报错（isError=true），但请求本身被受理并审计。
        let body = json!([
            call_item(1, "d2x_overview", json!({})),
            call_item(2, "d2x_create_job", json!({})),
        ]);
        let (status, v) = mcp_call(&st, headers, body, limits).await;
        assert_eq!(status, StatusCode::OK, "{v}");
        let arr = v.as_array().unwrap();
        assert_eq!(arr[0]["result"]["isError"], false, "{}", arr[0]);
        assert_eq!(arr[1]["result"]["isError"], true, "{}", arr[1]);
        let rows = sqlx::query("SELECT key_id, tool, write, ok, error FROM mcp_audit ORDER BY id")
            .fetch_all(&st.db)
            .await
            .unwrap();
        assert_eq!(rows.len(), 2, "读/写工具都要审计");
        assert_eq!(rows[0].get::<i64, _>("key_id"), kid);
        assert_eq!(rows[0].get::<String, _>("tool"), "d2x_overview");
        assert_eq!(rows[0].get::<i64, _>("write"), 0);
        assert_eq!(rows[0].get::<i64, _>("ok"), 1);
        assert_eq!(rows[1].get::<i64, _>("key_id"), kid);
        assert_eq!(rows[1].get::<String, _>("tool"), "d2x_create_job");
        assert_eq!(rows[1].get::<i64, _>("write"), 1, "写工具要标 write=1");
        assert_eq!(rows[1].get::<i64, _>("ok"), 0);
        assert!(
            rows[1].get::<Option<String>, _>("error").is_some(),
            "失败要记 error"
        );
        cleanup(&path);
    }

    #[tokio::test]
    async fn body_over_limit_is_rejected_in_handler() {
        let (st, path) = test_state("body-limit").await;
        let (_kid, token) = add_key(&st, "*", 100, 0.0, 0, true).await;
        let limits = McpLimits {
            max_body_bytes: 64,
            ..Default::default()
        };
        let big = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping", "pad": "x".repeat(200) });
        let (status, v) = mcp_call(&st, auth_headers(&token), big, limits).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{v}");
        assert!(
            v["error"].as_str().unwrap_or("").contains("请求体过大"),
            "{v}"
        );
        // 小请求同一上限下仍正常。
        let (status2, v2) = mcp_call(
            &st,
            auth_headers(&token),
            json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }),
            limits,
        )
        .await;
        assert_eq!(status2, StatusCode::OK, "{v2}");
        assert_eq!(v2["result"], json!({}));
        cleanup(&path);
    }

    #[tokio::test]
    async fn route_body_limit_rejects_oversized_before_handler() {
        let (st, path) = test_state("route-body-limit").await;
        let app: Router = Router::new()
            .route("/mcp", post(rpc))
            .layer(DefaultBodyLimit::max(64))
            .with_state(st);
        let big = format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"ping","pad":"{}"}}"#,
            "x".repeat(200)
        );
        let req = axum::http::Request::builder()
            .method("POST")
            .uri("/mcp")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(big))
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
        cleanup(&path);
    }
}
