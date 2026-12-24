//! 身份与平台管理控制面：用户/权限/概览首页/治理/任务与运行管理 API + 前端 SPA。
//!
//! 执行数据同步转给执行器（`DATA2X_EXECUTOR_URL`），推送转给通知服务
//! （`DATA2X_NOTIFY_URL`）。执行域挂掉时，这个进程和概览首页仍独立活着。

use data2x_server::{api, boot};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let state = boot::init("control", true).await?;
    boot::serve(
        state,
        api::routes_control(),
        Some(boot::web_dir()),
        "0.0.0.0:8790",
        "DATA2X_ADDR",
    )
    .await
}
