//! 数据集成执行器：只做「给我 job_id，我把数据搬过去」。
//!
//! 不暴露任何 `/api/*` 业务路由，只有内部端点和健康检查；起多个副本时需要
//! 共享同一个 SQLite（后续换 Postgres）并由资源闸门保证不撞车。

use data2x_server::{api, boot};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // 定时器归平台控制面：执行器只管执行，自己起定时器会把任务触发两遍。
    let state = boot::init("executor", false).await?;
    boot::serve(
        state,
        api::routes_executor(),
        None,
        "0.0.0.0:8791",
        "DATA2X_ADDR",
    )
    .await
}
