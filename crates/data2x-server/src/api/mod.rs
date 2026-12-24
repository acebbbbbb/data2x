#[cfg(feature = "svc_control")]
pub mod anomaly;
pub mod auth;
#[cfg(feature = "svc_control")]
pub mod catalog;
#[cfg(feature = "svc_control")]
pub mod chains;
#[cfg(feature = "svc_control")]
pub mod compare;
pub mod connections;
#[cfg(feature = "svc_control")]
pub mod dag;
#[cfg(feature = "svc_dataapi")]
pub mod dataapi;
#[cfg(feature = "svc_control")]
pub mod datahealth;
#[cfg(feature = "svc_control")]
pub mod diag;
pub mod health;
#[cfg(feature = "svc_control")]
pub mod incremental;
#[cfg(any(feature = "svc_control", feature = "svc_executor"))]
pub mod internal;
#[cfg(any(
    feature = "svc_control",
    feature = "svc_executor",
    feature = "svc_notify"
))]
pub mod internal_http;
#[cfg(feature = "svc_notify")]
pub mod internal_notify;
#[cfg(feature = "svc_control")]
pub mod jobs;
#[cfg(feature = "svc_control")]
pub mod jobs_groups;
#[cfg(any(feature = "svc_control", feature = "svc_dataapi"))]
pub mod key_auth;
#[cfg(feature = "svc_control")]
pub mod lineage;
#[cfg(feature = "svc_control")]
pub mod mcp;
#[cfg(feature = "svc_control")]
pub mod meta;
#[cfg(feature = "svc_control")]
pub mod metrics;
#[cfg(feature = "svc_modeling")]
pub mod modeling;
#[cfg(feature = "svc_control")]
pub mod mv;
#[cfg(feature = "svc_control")]
pub mod overview;
#[cfg(feature = "svc_control")]
pub mod pagination;
#[cfg(feature = "svc_control")]
pub mod perms;
pub mod policy;
#[cfg(feature = "svc_control")]
pub mod precheck;
#[cfg(feature = "svc_control")]
pub mod probe;
#[cfg(feature = "svc_control")]
pub mod quality;
#[cfg(feature = "svc_control")]
pub mod reconcile;
#[cfg(feature = "svc_control")]
pub mod run_view;
#[cfg(feature = "svc_control")]
pub mod runs;
#[cfg(feature = "svc_control")]
pub mod stats;
#[cfg(feature = "svc_control")]
pub mod system;

#[cfg(all(test, feature = "full"))]
mod pagination_tests;

use crate::state::AppState;
use axum::Router;

/// 健康检查。每个服务都挂一份：编排/探活按端口挨个问，不关心它是什么角色。
///
/// 实现见 `api/health.rs`：`/api/health` 做一次真查询（SQLite `SELECT 1`），
/// `/api/health/deps` 汇总下游服务——拆分部署时，控制面自己绿不代表系统可用。
pub fn health() -> Router<AppState> {
    health::routes()
}

/// 单体：全部路由 + 内部端点。
#[cfg(feature = "full")]
pub fn routes() -> Router<AppState> {
    routes_control()
        .merge(internal::routes())
        .merge(all_owned())
}

/// 控制面：连接、元数据、任务、运行、队列、概览、对账、探针、诊断、视图状态。
///
/// 为什么把 `modeling` / `dataapi` / `notify` 挪走：这三块各自有独立的
/// 失败模式（dbt 要 Python 环境、对外接口要限流、推送要外网），单独进程
/// 崩了不该把「看任务列表」一起带下去。它们的路由见各自的 `routes_*_svc`。
#[cfg(feature = "svc_control")]
pub fn routes_control() -> Router<AppState> {
    auth::routes()
        .merge(health())
        .merge(connections::routes())
        .merge(meta::routes())
        .merge(jobs::routes())
        .merge(runs::routes())
        .merge(overview::routes())
        .merge(probe::routes())
        .merge(compare::routes())
        .merge(precheck::routes())
        .merge(reconcile::routes())
        .merge(chains::routes())
        .merge(mv::routes())
        .merge(diag::routes())
        .merge(metrics::routes())
        .merge(lineage::routes())
        .merge(quality::routes())
        .merge(incremental::routes())
        .merge(anomaly::routes())
        .merge(datahealth::routes())
        .merge(stats::routes())
        .merge(system::routes())
        .merge(dag::routes())
        .merge(perms::routes())
        .merge(catalog::routes())
        .merge(mcp::routes())
}

/// 同步执行器：只有内部端点（+ 健康检查）。
///
/// 它不暴露任何 `/api/*` 业务路由：执行器的职责是「给我 job_id，我把数据搬过去」，
/// 不是「让人从外面操作它」。
#[cfg(feature = "svc_executor")]
pub fn routes_executor() -> Router<AppState> {
    health().merge(internal::routes())
}

/// 对外数据接口服务：`/open/*` + 管理面 `/api/dataapis*`、`/api/keys*`。
#[cfg(feature = "svc_dataapi")]
pub fn routes_dataapi_svc() -> Router<AppState> {
    health().merge(dataapi::routes())
}

/// 通知服务：渠道/模板/日志 配置 + 内部投递端点。
#[cfg(feature = "svc_notify")]
pub fn routes_notify_svc() -> Router<AppState> {
    health()
        .merge(crate::notify::routes())
        .merge(internal_notify::routes())
}

/// dbt 建模服务：`/api/modeling/*`。
#[cfg(feature = "svc_modeling")]
pub fn routes_modeling_svc() -> Router<AppState> {
    health().merge(modeling::routes())
}

/// 单体专用：被拆出去的三块，单体仍然要全都有。
#[cfg(feature = "full")]
fn all_owned() -> Router<AppState> {
    dataapi::routes()
        .merge(modeling::routes())
        .merge(crate::notify::routes())
        .merge(internal_notify::notify_routes())
}
