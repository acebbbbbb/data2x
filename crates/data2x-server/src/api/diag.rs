//! 前端卡顿上报：只往本地文件里追加一行，不改任何业务状态。
//!
//! 为什么要这个：「窗口点不动 / 最小化没反应」这类问题只在用户机器上偶发，
//! 事后既没有日志也没有现场，只能靠猜。前端装了一个主线程看门狗，一旦卡顿超过
//! 600ms 就 POST 一条记录过来（含当时的页面、可见性、是否全屏、窗口尺寸），
//! 下次再发生就能直接读 `data/jank.log` 判断是「页面卡住了」还是「页面根本没卡」。

use crate::error::{ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use serde_json::Value;
use std::io::Write;

pub fn routes() -> Router<AppState> {
    Router::new().route("/api/diag/jank", post(report).get(list))
}

/// 日志放在运行目录旁边：`data/runs` → `data/jank.log`
fn log_path(st: &AppState) -> std::path::PathBuf {
    std::path::Path::new(&st.cfg.work_dir)
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."))
        .join("jank.log")
}

async fn report(State(st): State<AppState>, Json(v): Json<Value>) -> ApiResult<Json<Value>> {
    let path = log_path(&st);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).api_err()?;
    }
    // 只有日志，不做限流：前端已经做了 1.5 秒合并。
    // 2MB 封顶，超了滚一份 .1，避免一个坏页面把磁盘写满。
    if std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) > 2 * 1024 * 1024 {
        let _ = std::fs::rename(&path, path.with_extension("log.1"));
    }
    let line = format!("{}\n", v);
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .api_err()?;
    f.write_all(line.as_bytes()).api_err()?;
    tracing::warn!(
        "前端上报卡顿：{}",
        v.to_string().chars().take(300).collect::<String>()
    );
    Ok(Json(serde_json::json!({ "ok": true })))
}

/// 最近 100 条，方便直接 curl 下来看
async fn list(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let text = std::fs::read_to_string(log_path(&st)).unwrap_or_default();
    let lines: Vec<&str> = text.lines().rev().take(100).collect();
    let mut out: Vec<Value> = Vec::with_capacity(lines.len());
    for l in lines {
        out.push(serde_json::from_str(l).unwrap_or_else(|_| Value::String(l.to_string())));
    }
    Ok(Json(
        serde_json::json!({ "count": out.len(), "items": out }),
    ))
}
