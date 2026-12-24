//! 通知服务：渠道/模板/发送记录 + 内部投递端点。
//!
//! 单独成进程的理由：发消息要连外网（企业微信/公众号/自建 webhook），
//! 外网抖动、接口超时都不该拖住控制面的请求线程。

use data2x_server::{api, boot};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let state = boot::init("notify", false).await?;
    boot::serve(
        state,
        api::routes_notify_svc(),
        None,
        "0.0.0.0:8792",
        "DATA2X_ADDR",
    )
    .await
}
