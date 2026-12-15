//! 控制面：任务/运行/队列/连接/元数据 + 前端静态资源。
//!
//! 它是「谁来决定要跑什么」，自己不搬数据：启动同步转给执行器
//! （配置 `DATA2X_EXECUTOR_URL`），推送转给通知服务（`DATA2X_NOTIFY_URL`）。
//! 没配这两个变量时退化为本地执行/本地投递，单机照样能跑。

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
