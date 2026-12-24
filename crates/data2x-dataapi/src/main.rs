//! 对外数据接口服务：`/open/*`（给别人系统调） + 管理面（接口定义/密钥/审计）。
//!
//! 单独成进程：它是唯一「对外开放」的面，限流、配额、超时都在这条路径上；
//! 被刷的时候不能连着任务列表一起卡死。

use data2x_server::{api, boot};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let state = boot::init("dataapi", false).await?;
    boot::serve(
        state,
        api::routes_dataapi_svc(),
        None,
        "0.0.0.0:8793",
        "DATA2X_ADDR",
    )
    .await
}
