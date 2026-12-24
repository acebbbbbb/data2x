//! dbt 建模服务：`/api/modeling/*`（生成 sources、模型骨架、构建、日志）。
//!
//! 单独成进程：构建要起 Python/dbt 子进程，吃内存、耗时长、还可能因为
//! 环境问题整段卡住；控制面不该被它连累。

use data2x_server::{api, boot};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let state = boot::init("modeling", false).await?;
    boot::serve(
        state,
        api::routes_modeling_svc(),
        None,
        "0.0.0.0:8794",
        "DATA2X_ADDR",
    )
    .await
}
