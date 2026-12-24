//! DATA2X 的库入口。
//!
//! 原来的形态是「一个 bin 里塞所有东西」。要拆服务，先得让逻辑能被别的
//! 可执行文件复用：所以把全部模块提到 lib 里，`src/bin/*.rs` 各自只做
//! 「组装路由 + 起服务」这件小事。
//!
//! 保留旧的 `data2x` 单体二进制（`src/main.rs`）：拆分是渐进式的，
//! 已经部署的 140.59 还在跑单体，不能因为一次重构就没有可用产物。

pub mod api;
pub mod auth;
#[cfg(feature = "svc_control")]
pub mod authz;
pub mod boot;
#[cfg(feature = "svc_control")]
pub mod compare;
pub mod crypto;
pub mod db;
#[cfg(any(feature = "svc_control", feature = "svc_executor"))]
pub mod ddl;
pub mod engine;
pub mod error;
pub mod internal_auth;
pub mod meta;
#[cfg(feature = "svc_modeling")]
pub mod modeling;
#[cfg(feature = "svc_notify")]
pub mod notify;
#[cfg(any(
    feature = "svc_control",
    feature = "svc_executor",
    feature = "svc_notify"
))]
pub mod notify_client;
pub mod paths;
pub mod sql_literal;
pub mod state;
