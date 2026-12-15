//! 单体入口：一个进程跑全部功能。
//!
//! 拆分之后它仍然保留——已经部署的 140.59 在跑它，且本地排障/单机部署
//! 一个进程最省事。要跑多进程，用 `src/bin/` 下的五个服务。

use data2x_server::{api, boot};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let state = boot::init("all", true).await?;
    boot::serve(
        state,
        api::routes(),
        Some(boot::web_dir()),
        "0.0.0.0:8787",
        "DATA2X_ADDR",
    )
    .await
}
