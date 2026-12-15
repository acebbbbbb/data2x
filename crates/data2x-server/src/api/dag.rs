//! 任务依赖 DAG 的 HTTP 面：依赖读写、级联触发、依赖图。
//!
//! 契约（见 docs/PLAN_V081_LIGHT.md 第 3 章）：
//! - `GET  /api/jobs/{id}/deps` → job_id + upstream（含最近一次运行状态）/ downstream
//! - `PUT  /api/jobs/{id}/deps` body `{"upstream":[1,2]}` → 整体替换，校验后单事务写入
//! - `POST /api/jobs/{id}/run-downstream` → 按拓扑序（上游先）级联触发
//! - `GET  /api/job-graph` → 全量节点/边，供前端画 DAG
//!
//! 为什么依赖图不挂 `/api/jobs/graph`：`api/jobs.rs` 已经有
//! `GET /api/jobs/{id}`。axum 0.8 里静态段优先于 `{id}` 匹配，功能上未必冲突，
//! 但「/api/jobs/graph 里的 graph 到底是任务 id 还是图」这种歧义会一直困扰后来人；
//! 独立前缀 `/api/job-graph` 一眼能看出是图，也不会被以后调整 jobs 路由时抢掉。
//!
//! 设计取舍：
//! 1. 校验（自依赖/存在性/上限/环）全部在入口 400，库里的历史脏边最多让任务被
//!    跳过一轮，不会让接口 500，也不会静默写进一个跑不起来的图。
//! 2. 环检测用「全图已有边 + 本次新边」，不是只查当前任务——闭包可能跨越
//!    A→B→C 多个任务。返回完整环路径，前端能直接告诉用户是哪几条边打结了。
//! 3. 级联触发严格按拓扑序调用 `runner::start`，但单个失败不阻断后面：同一层
//!    的任务互相独立，一个「排队中」不该把整张图停掉。

use crate::engine::dag::{self, MAX_UPSTREAM};
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;
use std::collections::{HashMap, HashSet};

/// 依赖相关路由。`api/mod.rs` 已经把这个 Router merge 进控制面，不要重复挂。
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/jobs/{id}/deps", get(get_deps).put(put_deps))
        .route("/api/jobs/{id}/run-downstream", post(run_downstream))
        .route("/api/job-graph", get(graph))
}

/// 任务必须存在：不存在时 404，而不是返回一份空依赖让前端误以为「没配置」。
async fn job_name(st: &AppState, id: i64) -> ApiResult<String> {
    sqlx::query_scalar::<_, String>("SELECT name FROM job WHERE id = ?")
        .bind(id)
        .fetch_optional(&st.db)
        .await
        .api_err()?
        .ok_or_else(|| ApiError::not_found(format!("任务 #{id} 不存在")))
}

/// 组装一份依赖视图（GET 与 PUT 的返回共用，别让两处 JSON 形状漂移）。
async fn load_deps(st: &AppState, id: i64) -> ApiResult<Value> {
    // 上游：一条 SQL 同时取名字和最近一次（不限状态）的运行状态。
    // `last_status/last_at` 取最新一次 run 而不是最近一次成功：界面要展示
    // 「最近：FAILED 08:12」这种排障线索——「最近成功是哪次」是调度逻辑关心的，
    // 「最近到底怎么了」才是人关心的。
    let up_rows = sqlx::query(
        "SELECT d.depends_on AS id, j.name AS name, r.status AS last_status, \
                COALESCE(r.finished_at, r.started_at) AS last_at \
         FROM job_dep d \
         LEFT JOIN job j ON j.id = d.depends_on \
         LEFT JOIN run r ON r.id = ( \
             SELECT r2.id FROM run r2 WHERE r2.job_id = d.depends_on \
             ORDER BY r2.id DESC LIMIT 1 \
         ) \
         WHERE d.job_id = ? ORDER BY d.depends_on",
    )
    .bind(id)
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let upstream: Vec<Value> = up_rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<i64, _>("id"),
                // JOIN 不到说明是悬空边（tick 会清）；给 null 而不是丢掉，
                // 让界面能显示「引用了已删除任务」，而不是图里少一条边。
                "name": r.get::<Option<String>, _>("name"),
                "last_status": r.get::<Option<String>, _>("last_status"),
                "last_at": r.get::<Option<String>, _>("last_at"),
            })
        })
        .collect();

    // 下游只给 id/name：把每个下游的最近状态都带出来就是 N+1 查询，而下游列表
    // 在界面上只是「点进去看」的入口，点开详情页自然有完整状态。
    let down_ids = dag::downstream(st, id).await.api_err()?;
    let all: Vec<(i64, String)> = sqlx::query("SELECT id, name FROM job")
        .fetch_all(&st.db)
        .await
        .api_err()?
        .iter()
        .map(|r| (r.get::<i64, _>("id"), r.get::<String, _>("name")))
        .collect();
    let names: HashMap<i64, String> = all.into_iter().collect();
    let downstream: Vec<Value> = down_ids
        .iter()
        .map(|&d| json!({ "id": d, "name": names.get(&d) }))
        .collect();

    Ok(json!({
        "job_id": id,
        "upstream": upstream,
        "downstream": downstream,
    }))
}

async fn get_deps(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<Value>> {
    job_name(&st, id).await?;
    Ok(Json(load_deps(&st, id).await?))
}

#[derive(Debug, Deserialize)]
struct DepsBody {
    /// 整体替换语义：不传等于清空（前端删光依赖后保存会传空数组）。
    /// 显式 `null` 会被 axum 判 422，这是有意的——「null」和「空列表」不该混为一谈。
    #[serde(default)]
    upstream: Vec<i64>,
}

async fn put_deps(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(body): Json<DepsBody>,
) -> ApiResult<Json<Value>> {
    job_name(&st, id).await?;

    // 去重但保留用户给的顺序：重复 id 会让 INSERT 撞主键，而这不是用户的错。
    let mut ups: Vec<i64> = Vec::with_capacity(body.upstream.len());
    for up in body.upstream {
        if up == id {
            return Err(ApiError::bad_request(format!("任务 #{id} 不能依赖自己")));
        }
        if !ups.contains(&up) {
            ups.push(up);
        }
    }
    if ups.len() > MAX_UPSTREAM {
        return Err(ApiError::bad_request(format!(
            "最多只能配置 {MAX_UPSTREAM} 个上游任务（当前 {} 个）",
            ups.len()
        )));
    }

    // 上游必须存在：一次查全表再比对，缺哪个报哪个，前端不用逐个试探。
    let existing: HashSet<i64> = sqlx::query_scalar::<_, i64>("SELECT id FROM job")
        .fetch_all(&st.db)
        .await
        .api_err()?
        .into_iter()
        .collect();
    if let Some(missing) = ups.iter().copied().find(|u| !existing.contains(u)) {
        return Err(ApiError::bad_request(format!("上游任务 #{missing} 不存在")));
    }

    // 环检测用「全图已有边 + 本次新边」：只看当前任务的旧边会漏掉
    // A→B→C 这种「给 A 加上游 C」才闭环的情况。本任务的旧入边会被整组替换，
    // 先剔除再判环——否则以前保存过的合法依赖会让这次修改永远保存不了。
    let mut edges = dag::load_edges(&st).await.api_err()?;
    edges.retain(|(_, to)| *to != id);
    for &up in &ups {
        edges.push((up, id));
    }
    if let Some(cycle) = dag::detect_cycle(&edges) {
        let path = cycle
            .iter()
            .map(|n| format!("#{n}"))
            .collect::<Vec<_>>()
            .join(" → ");
        return Err(ApiError::bad_request(format!("依赖会形成环：{path}")));
    }

    // 单事务先删后插：不能出现「旧边删了、新边插入失败」的中间态，否则一次
    // 写库抖动就会把任务依赖清空，调度器下一轮就会放行本不该跑的下游。
    let mut tx = st.db.begin().await.api_err()?;
    sqlx::query("DELETE FROM job_dep WHERE job_id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await
        .api_err()?;
    for &up in &ups {
        sqlx::query("INSERT INTO job_dep (job_id, depends_on) VALUES (?, ?)")
            .bind(id)
            .bind(up)
            .execute(&mut *tx)
            .await
            .api_err()?;
    }
    tx.commit().await.api_err()?;
    tracing::info!("任务 #{id} 依赖已更新：{} 个上游 {:?}", ups.len(), ups);

    Ok(Json(load_deps(&st, id).await?))
}

/// 按依赖顺序把这个任务和它的下游依次拉起来。
///
/// 拓扑序包含 start 自己：级联语义是「把这个任务连同下游按依赖顺序跑一遍」。
/// 若只跑下游，下游的上游（start）可能还没成功，等于从后门绕过了依赖语义。
async fn run_downstream(State(st): State<AppState>, Path(id): Path<i64>) -> ApiResult<Json<Value>> {
    job_name(&st, id).await?;
    let edges = dag::load_edges(&st).await.api_err()?;
    let order = dag::topo_order(id, &edges);

    let mut started: Vec<i64> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    for jid in order {
        match crate::engine::runner::start(st.clone(), jid, "cascade").await {
            Ok(run_id) => started.push(run_id),
            // 单个起不来不阻断后面：同一层的分支互相独立，一个「排队中/资源被
            // 占用」就把整条链停掉没有道理。原因原样回给前端，由用户决定重试。
            Err(e) => skipped.push(json!({ "job_id": jid, "reason": format!("{e:#}") })),
        }
    }
    Ok(Json(json!({ "started": started, "skipped": skipped })))
}

/// 全量依赖图。`from` 是上游、`to` 是下游，和 `job_dep.depends_on → job_id` 同向，
/// 前端画箭头不用再翻。
async fn graph(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query("SELECT id, name, enabled FROM job ORDER BY id")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    let ids: HashSet<i64> = rows.iter().map(|r| r.get::<i64, _>("id")).collect();
    let nodes: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<i64, _>("id"),
                "name": r.get::<String, _>("name"),
                "enabled": r.get::<i64, _>("enabled") != 0,
            })
        })
        .collect();

    let mut edges = dag::load_edges(&st).await.api_err()?;
    // tick 清理之前可能还残留悬空边：图是给人看的，指向空节点的箭头只会制造
    // 「任务删了依赖还在」的假故障，这里直接按现有节点过滤。
    edges.retain(|(from, to)| ids.contains(from) && ids.contains(to));
    let edges: Vec<Value> = edges
        .iter()
        .map(|&(from, to)| json!({ "from": from, "to": to }))
        .collect();

    Ok(Json(json!({ "nodes": nodes, "edges": edges })))
}

#[cfg(test)]
mod tests {
    /// 路由装配时路径重复/非法会直接 panic（axum 的 merge 冲突检测）。
    /// 这个测试保证 deps / run-downstream / job-graph 和既有路由不撞车——出错的话
    /// 是整个服务起不来，不是某个接口 404。和 api/quality.rs 的做法保持一致。
    #[test]
    fn routes_mount_without_conflict() {
        let _ = crate::api::routes_control();
    }
}
