//! 控制面 → 执行器的调用转发。
//!
//! 拆分后「启动一次同步」有两种落法：
//! - 没配 `DATA2X_EXECUTOR_URL`：本进程直接跑（单体，或本地调试）。
//! - 配了：POST 给执行器的内部端点，控制面只拿到 run_id 就返回。
//!
//! 这样同一份控制面代码在两种部署下都成立，不用维护两套分支逻辑；
//! 也便于灰度——先起一个执行器接管新运行，控制面随时能切回本地。

use crate::state::AppState;
use serde_json::Value;

/// 启动一次同步，返回 run_id。
pub async fn start_sync(
    state: &AppState,
    job_id: i64,
    trigger: &str,
    tables: Option<Vec<i64>>,
    params: Option<crate::engine::params::Params>,
) -> anyhow::Result<i64> {
    start_sync_priority(
        state,
        job_id,
        trigger,
        tables,
        params,
        crate::engine::queue::PRIO_NORMAL,
    )
    .await
}

/// 带优先级的启动：`priority >= PRIO_HIGH` 为补数/刷新，维护窗口内也放行。
pub async fn start_sync_priority(
    state: &AppState,
    job_id: i64,
    trigger: &str,
    tables: Option<Vec<i64>>,
    params: Option<crate::engine::params::Params>,
    priority: i64,
) -> anyhow::Result<i64> {
    let Some(base) = state.cfg.executor_url.clone() else {
        return crate::engine::runner::start_with_priority(
            state.clone(),
            job_id,
            trigger,
            tables,
            params,
            priority,
        )
        .await;
    };

    let params_json: Option<Value> = params
        .as_ref()
        .and_then(|p| serde_json::from_str(&crate::engine::params::to_json(p)).ok());
    let body = serde_json::json!({
        "job_id": job_id,
        "trigger": trigger,
        "tables": tables,
        "params": params_json,
        "priority": priority,
    });
    let v = post(state, &base, "/internal/sync/start", body).await?;
    v.get("run_id")
        .and_then(|x| x.as_i64())
        .ok_or_else(|| anyhow::anyhow!("执行器没有返回 run_id：{v}"))
}

/// 启动一个总任务的全部子任务（串行）。返回子任务数。
pub async fn start_group(state: &AppState, parent_id: i64, trigger: &str) -> anyhow::Result<usize> {
    let Some(base) = state.cfg.executor_url.clone() else {
        return crate::engine::runner::start_group(state.clone(), parent_id, trigger).await;
    };
    let body = serde_json::json!({"parent_id": parent_id, "trigger": trigger});
    let v = post(state, &base, "/internal/sync/group", body).await?;
    Ok(v.get("children").and_then(|x| x.as_u64()).unwrap_or(0) as usize)
}

/// 唤醒执行器的队列派发循环（BE-02/BE-05）：控制面入队后不需要、也不应该在本进程
/// 抢租约/执行，只通知 executor 立刻扫一次队列。执行器后台仍每秒轮询兜底。
pub async fn wake_executor(state: &AppState) -> anyhow::Result<()> {
    let Some(base) = state.cfg.executor_url.clone() else {
        return Ok(());
    };
    let url = format!("{}/internal/sync/wake", base.trim_end_matches('/'));
    let resp = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .build()?
        .post(&url)
        .header("x-d2x-token", &state.cfg.internal_token)
        .json(&serde_json::json!({}))
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("连不上执行器 {url}：{e}"))?;
    if !resp.status().is_success() {
        anyhow::bail!("唤醒执行器失败：HTTP {}", resp.status());
    }
    Ok(())
}

async fn post(state: &AppState, base: &str, path: &str, body: Value) -> anyhow::Result<Value> {
    let url = format!("{}{}", base.trim_end_matches('/'), path);
    let resp = reqwest::Client::builder()
        // 启动是「登记一次运行」，正常是毫秒级；给 30 秒是防执行器在换库/GC。
        .timeout(std::time::Duration::from_secs(30))
        .build()?
        .post(&url)
        .header("x-d2x-token", &state.cfg.internal_token)
        .json(&body)
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("连不上执行器 {url}：{e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        // 执行器把拒绝原因放在 `{"error": "…"}` 里（排队中/并发上限/正在运行）。
        // 原样抛出去，控制面的 400 文案才和单体模式一致。
        let parsed = serde_json::from_str::<Value>(&text).ok();
        let msg = parsed
            .as_ref()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
            .unwrap_or_else(|| format!("{status}: {text}"));
        // BE-03/BE-04：executor 的 409 + code=job_active 还原成结构化 StartError，
        // 调用方（backfill / chain / run_now / 补数脚本）按类型/错误码等待或跳过，
        // 不靠中文文案匹配。
        let code = parsed
            .as_ref()
            .and_then(|v| v.get("code").and_then(|c| c.as_str()));
        let existing_run = parsed
            .as_ref()
            .and_then(|v| v.get("existing_run_id").and_then(|x| x.as_i64()));
        let existing_status = parsed
            .as_ref()
            .and_then(|v| v.get("existing_status").and_then(|x| x.as_str()))
            .unwrap_or("UNKNOWN");
        if let Some(run_id) = existing_run {
            if code == Some(crate::engine::queue::ERR_JOB_ACTIVE) || status.as_u16() == 409 {
                return Err(crate::engine::queue::StartError::job_active_message(
                    run_id,
                    existing_status,
                    msg,
                )
                .into());
            }
        }
        anyhow::bail!("{msg}");
    }
    serde_json::from_str::<Value>(&text)
        .map_err(|e| anyhow::anyhow!("执行器返回的不是 JSON：{e}（原文 {text}）"))
}
