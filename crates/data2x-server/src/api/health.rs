//! 健康检查：`/api/health`（本进程 + 库）与 `/api/health/deps`（下游服务）。
//!
//! 为什么不能只回 `{"ok": true}`：进程活着不等于服务可用。SQLite 被写锁死、
//! 库文件所在盘写满、WAL 损坏，进程都还活着，但所有接口都会报错——编排层看到
//! 的却是「健康」，于是永远不重启、也永远不告警。所以这里至少要做一次真查询。
//!
//! `/api/health/deps` 是给拆分部署用的：控制面自己不搬数据，它的「可用」取决于
//! 执行器/通知/对外接口/建模四个下游。只看 control 是绿的没有意义。
//!
//! 探活本身必须快且有超时：健康检查不能把库锁或下游挂起拖成雪崩。库查询 2 秒、
//! 下游每个 1.5 秒、并发打。

use crate::state::AppState;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Value};
use std::time::Duration;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/health/deps", get(deps))
}

/// 给库一次「活着且能应答」的机会。`SELECT 1` 足够：它要拿执行权，被写锁死时
/// 会一直等到 busy_timeout（10 秒）——所以外面套 2 秒超时，超时即判不健康。
async fn db_ok(st: &AppState) -> Option<String> {
    match tokio::time::timeout(
        Duration::from_secs(2),
        sqlx::query_scalar::<_, i64>("SELECT 1").fetch_one(&st.db),
    )
    .await
    {
        Ok(Ok(_)) => None,
        Ok(Err(e)) => Some(format!("查询失败：{e}")),
        Err(_) => Some("查询超时（>2s，库可能被写锁占住）".to_string()),
    }
}

fn body(st: &AppState, db_err: Option<String>) -> (StatusCode, Value) {
    let ok = db_err.is_none();
    let code = if ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        code,
        json!({
            "ok": ok,
            "name": "data2x",
            "version": env!("CARGO_PKG_VERSION"),
            "role": st.cfg.role,
            "db": match &db_err { None => "ok".to_string(), Some(e) => format!("error: {e}") },
        }),
    )
}

async fn health(State(st): State<AppState>) -> (StatusCode, Json<Value>) {
    let (code, v) = body(&st, db_ok(&st).await);
    (code, Json(v))
}

async fn deps(State(st): State<AppState>) -> (StatusCode, Json<Value>) {
    let db_err = db_ok(&st).await;
    let configured = st.cfg.deps.clone();

    // 单体模式没有下游：全部子功能都在本进程里，deps 为空即代表「无外部依赖」。
    if configured.is_empty() {
        let (code, mut v) = body(&st, db_err);
        v["mode"] = json!(if st.cfg.role == "all" {
            "all-in-one"
        } else {
            "single"
        });
        v["deps"] = json!([]);
        return (code, Json(v));
    }

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_millis(1500))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            let (code, mut v) = body(&st, db_err);
            v["deps"] = json!([{ "name": "client", "ok": false, "error": e.to_string() }]);
            return (code, Json(v));
        }
    };

    // 并发打，避免四个下游 × 1.5 秒串成 6 秒——探活必须秒回。
    let mut tasks = Vec::new();
    for d in configured {
        let c = client.clone();
        let token = st.cfg.internal_token.clone();
        tasks.push(tokio::spawn(async move {
            let url = format!("{}/api/health", d.url.trim_end_matches('/'));
            match c.get(&url).header("x-d2x-token", token).send().await {
                Ok(r) => {
                    let code = r.status();
                    let body: Value = r.json().await.unwrap_or(Value::Null);
                    let inner_ok = body.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                    json!({
                        "name": d.name,
                        "url": d.url,
                        "ok": code.is_success() && inner_ok,
                        "status": code.as_u16(),
                        "detail": body,
                    })
                }
                Err(e) => json!({
                    "name": d.name,
                    "url": d.url,
                    "ok": false,
                    "error": e.to_string(),
                }),
            }
        }));
    }

    let mut list = Vec::new();
    for t in tasks {
        match t.await {
            Ok(v) => list.push(v),
            Err(e) => list
                .push(json!({ "name": "?", "ok": false, "error": format!("探活任务失败：{e}") })),
        }
    }
    let all_deps_ok = list
        .iter()
        .all(|d| d.get("ok").and_then(|v| v.as_bool()).unwrap_or(false));
    let ok = db_err.is_none() && all_deps_ok;
    let code = if ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        code,
        Json(json!({
            "ok": ok,
            "name": "data2x",
            "version": env!("CARGO_PKG_VERSION"),
            "role": st.cfg.role,
            "db": match &db_err { None => "ok".to_string(), Some(e) => format!("error: {e}") },
            "deps": list,
        })),
    )
}
