//! 通知边界：control / executor 只依赖这个客户端的函数签名，不依赖 `notify` 实现。
//!
//! 独立部署时走 `DATA2X_NOTIFY_URL` 的 `/internal/notify/*`；单体（feature `svc_notify`
//! 同时启用）且未配 URL 时才走同进程本地投递。通知服务挂掉只应让告警失败，
//! 不应编译进控制面/执行器，也不应阻塞它们的运行结束流程。

use crate::state::AppState;
use serde_json::{json, Value};
use std::time::Duration;

/// POST 一个带内部令牌的通知服务端点，超时 30 秒。
async fn post_internal(state: &AppState, path: &str, body: Value) -> anyhow::Result<Value> {
    let Some(base) = state.cfg.notify_url.as_deref() else {
        anyhow::bail!("未配置 DATA2X_NOTIFY_URL");
    };
    let url = format!("{}{}", base.trim_end_matches('/'), path);
    let resp = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()?
        .post(&url)
        .header("x-d2x-token", &state.cfg.internal_token)
        .json(&body)
        .send()
        .await?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        anyhow::bail!("通知服务返回 {status}: {text}");
    }
    Ok(resp.json::<Value>().await.unwrap_or_else(|_| json!({})))
}

fn sent_count(v: &Value) -> usize {
    v.get("sent").and_then(|x| x.as_u64()).unwrap_or(0) as usize
}

/// 运行结束后由引擎调用。**不阻塞、不 panic**：推送失败不能影响运行本身。
pub fn after_run(state: AppState, run_id: i64) {
    if state.cfg.notify_url.is_some() {
        tokio::spawn(async move {
            let body = json!({"run_id": run_id});
            if let Err(e) = post_internal(&state, "/internal/notify/run", body).await {
                tracing::warn!("转交通知服务失败（run {run_id}）：{e:#}");
            }
        });
        return;
    }
    after_run_local(state, run_id);
}

#[cfg(feature = "svc_notify")]
fn after_run_local(state: AppState, run_id: i64) {
    tokio::spawn(async move {
        if let Err(e) = crate::notify::notify_run(&state, run_id).await {
            tracing::warn!("推送失败（run {run_id}）：{e:#}");
        }
    });
}

#[cfg(not(feature = "svc_notify"))]
fn after_run_local(_state: AppState, run_id: i64) {
    tracing::warn!("未配置 DATA2X_NOTIFY_URL 且本进程未编译 notify 服务，跳过推送（run {run_id}）");
}

/// 变更队列每轮结束后调用；docs 为 0 的空轮不推。
pub fn after_chain(state: AppState, chain_run_id: i64, docs: i64) {
    if docs <= 0 {
        return;
    }
    if state.cfg.notify_url.is_some() {
        tokio::spawn(async move {
            let body = json!({"chain_run_id": chain_run_id, "docs": docs});
            if let Err(e) = post_internal(&state, "/internal/notify/chain", body).await {
                tracing::warn!("转交通知服务失败（chain_run {chain_run_id}）：{e:#}");
            }
        });
        return;
    }
    after_chain_local(state, chain_run_id);
}

#[cfg(feature = "svc_notify")]
fn after_chain_local(state: AppState, chain_run_id: i64) {
    tokio::spawn(async move {
        if let Err(e) = crate::notify::notify_chain(&state, chain_run_id).await {
            tracing::warn!("推送失败（chain_run {chain_run_id}）：{e:#}");
        }
    });
}

#[cfg(not(feature = "svc_notify"))]
fn after_chain_local(_state: AppState, chain_run_id: i64) {
    tracing::warn!(
        "未配置 DATA2X_NOTIFY_URL 且本进程未编译 notify 服务，跳过推送（chain_run {chain_run_id}）"
    );
}

/// 发运维事件告警（SLA、失败连击、数据健康/质量/异常等），返回成功渠道数。
pub async fn send_alert(
    state: &AppState,
    event: &str,
    title: &str,
    body: &str,
    run_id: i64,
) -> usize {
    if state.cfg.notify_url.is_some() {
        let payload = json!({
            "event": event,
            "title": title,
            "body": body,
            "run_id": run_id,
        });
        return match post_internal(state, "/internal/notify/alert", payload).await {
            Ok(v) => sent_count(&v),
            Err(e) => {
                tracing::warn!("转交通知服务失败（{event}）：{e:#}");
                0
            }
        };
    }
    send_alert_local(state, event, title, body, run_id).await
}

#[cfg(feature = "svc_notify")]
async fn send_alert_local(
    state: &AppState,
    event: &str,
    title: &str,
    body: &str,
    run_id: i64,
) -> usize {
    crate::notify::send_alert(state, event, title, body, run_id).await
}

#[cfg(not(feature = "svc_notify"))]
async fn send_alert_local(
    _state: &AppState,
    event: &str,
    _title: &str,
    _body: &str,
    _run_id: i64,
) -> usize {
    tracing::warn!("未配置 DATA2X_NOTIFY_URL 且本进程未编译 notify 服务，告警未发送（{event}）");
    0
}

/// 指标规则告警：选择规则指定的渠道（空 = 全部启用渠道）发送，返回成功渠道数。
pub async fn send_stat_alert(
    state: &AppState,
    channels: &str,
    rule_name: &str,
    title: &str,
    body: &str,
) -> usize {
    if state.cfg.notify_url.is_some() {
        let payload = json!({
            "channels": channels,
            "rule_name": rule_name,
            "title": title,
            "body": body,
        });
        return match post_internal(state, "/internal/notify/stat", payload).await {
            Ok(v) => sent_count(&v),
            Err(e) => {
                tracing::warn!("转交通知服务失败（stat {rule_name}）：{e:#}");
                0
            }
        };
    }
    send_stat_alert_local(state, channels, rule_name, title, body).await
}

#[cfg(feature = "svc_notify")]
async fn send_stat_alert_local(
    state: &AppState,
    channels: &str,
    rule_name: &str,
    title: &str,
    body: &str,
) -> usize {
    crate::notify::send_stat_alert(state, channels, rule_name, title, body).await
}

#[cfg(not(feature = "svc_notify"))]
async fn send_stat_alert_local(
    _state: &AppState,
    _channels: &str,
    rule_name: &str,
    _title: &str,
    _body: &str,
) -> usize {
    tracing::warn!(
        "未配置 DATA2X_NOTIFY_URL 且本进程未编译 notify 服务，指标告警未发送（{rule_name}）"
    );
    0
}
