//! 血缘图：dbt manifest → 表级依赖图（source → model → 下游 model → metric）。
//!
//! 数据源是 dbt 项目自己产出的 `target/manifest.json`。和直接连库猜外键相比，
//! manifest 是 dbt 编译后的权威结果：每个 node 的 `depends_on` 记录了它真实引用过的
//! `ref()` / `source()`（含宏展开后的结果），比自己解析 SQL 准得多，也不用连库。
//!
//! 这里只用 `serde_json::Value` 解析、不写结构体：manifest 是 dbt 的内部产物，
//! 不同 dbt 版本字段会增删（`parent_map`、`disabled`、`metrics`…），
//! 写死结构体会在升级 dbt 时直接反序列化失败，整个血缘页变空。

use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::State;
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Value};
use sqlx::Row;
use std::collections::HashSet;
use std::path::PathBuf;

pub fn routes() -> Router<AppState> {
    Router::new().route("/api/lineage", get(lineage))
}

/// 空图 + 提示（200，不是错误）。
///
/// ## 为什么 manifest 不存在不算错误
///
/// dbt 项目是可选能力：新部署、或者还没去「建模台」构建过的环境，必然没有
/// `target/manifest.json`。这不是服务故障、也不是用户操作失误，而是**正常初始状态**。
/// 如果返回 404/500：
/// 1. 前端每次进血缘页都要弹一个「请求失败/服务异常」，用户以为系统坏了；
/// 2. 前端的错误重试/告警逻辑会被这个常态触发，真正的问题反而被噪音淹没。
///
/// 所以返回空图 + 一句 hint，把用户直接引到「先去构建一次 dbt 项目」这个正确动作上。
fn empty(hint: impl Into<String>) -> ApiResult<Json<Value>> {
    Ok(Json(json!({
        "nodes": [],
        "edges": [],
        "hint": hint.into(),
    })))
}

async fn lineage(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let path = manifest_path(&st);

    let bytes = match tokio::fs::read(&path).await {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return empty("还没有构建过 dbt 项目（target/manifest.json 不存在）");
        }
        // 权限不足、路径是个目录之类：仍然不 500，但把「读的是哪个文件」说清楚，
        // 否则用户只会看到一个空白血缘页，无从排查。
        Err(e) => {
            return empty(format!(
                "读不到 dbt manifest（{}），请检查 DATA2X_DBT_DIR：{e}",
                path.display()
            ));
        }
    };

    // manifest 几百 KB 到几十 MB，serde 解析是 CPU 密集活，扔到 blocking 线程池，
    // 别占住 tokio 的 async worker——血缘页刷新时其它接口还要正常响应。
    let parsed = tokio::task::spawn_blocking(move || serde_json::from_slice::<Value>(&bytes))
        .await
        .map_err(|e| ApiError::internal(format!("解析 dbt manifest 的任务失败：{e}")))?;
    let manifest = match parsed {
        Ok(v) => v,
        Err(e) => {
            // dbt run 正在重写文件时会读到半截 JSON，这是瞬态状态，不该报 500，
            // 提示用户稍后刷新即可。
            return empty(format!(
                "target/manifest.json 解析失败（dbt 可能正在重写该文件，稍后刷新）：{e}"
            ));
        }
    };

    let metrics = load_metric_models(&st).await?;
    let (nodes, edges) = build_graph(&manifest, &metrics);

    if nodes.is_empty() {
        // manifest 存在但一个 model/source 都没有：dbt 项目还没写模型，
        // 单独给一句解释，免得用户以为接口挂了。
        return Ok(Json(json!({
            "nodes": [],
            "edges": [],
            "hint": "manifest.json 里没有 model/source 节点（dbt 项目可能还没有写模型）",
        })));
    }
    Ok(Json(json!({ "nodes": nodes, "edges": edges })))
}

/// dbt 目录规则不在这里重新实现，直接复用 `modeling.rs` 的 `base_dir`
/// （`DATA2X_DBT_DIR` 优先，否则 `<work_dir 的父目录>/dbt`）。
/// 两处各拼一份路径迟早会分叉：建模台构建到一个目录、血缘读另一个目录。
fn manifest_path(st: &AppState) -> PathBuf {
    crate::modeling::base_dir(st)
        .join("target")
        .join("manifest.json")
}

/// 取已定义的指标，交给 `build_graph` 挂到对应 model 节点上。
///
/// 返回 `(指标名, 指标所在模型名)`。查询失败就是真错误（库坏了），正常返回 500。
async fn load_metric_models(st: &AppState) -> ApiResult<Vec<(String, String)>> {
    let rows = sqlx::query("SELECT name, model FROM metric ORDER BY id")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    Ok(rows
        .iter()
        .map(|r| (r.get::<String, _>("name"), r.get::<String, _>("model")))
        .collect())
}

/// manifest + 已定义指标 → `(nodes, edges)`（纯函数，不碰 IO，方便单测）。
///
/// 节点：manifest 里 resource_type 为 `model` / `source` 的对象，加上 `metric` 表的指标。
/// 边按**数据流方向**：`{from: 上游, to: 下游}`，即
/// `source → model → 下游 model`，与 `model → metric` 同向。
///
/// 说明：任务描述里同时出现过「from = 依赖方，to = 被依赖方」和「方向按数据流向」，
/// 两者相反；这里统一取数据流方向，因为前端/图布局库（dagre/ELK）默认都假设
/// 边是「上游 → 下游」，`model → metric` 也明确要求这个方向。
///
/// 不是 model/source 的节点（seed/snapshot/test 等）不进图：它们不是「表」，
/// 放进血缘图会让前端分不清哪些是可查询的物理对象。
pub fn build_graph(manifest: &Value, metrics: &[(String, String)]) -> (Vec<Value>, Vec<Value>) {
    struct Node {
        id: String,
        name: String,
        kind: &'static str,
    }

    let mut nodes: Vec<Node> = Vec::new();
    let mut ids: HashSet<String> = HashSet::new();

    // nodes 与 sources 两段的结构一致；sources 没有 depends_on（源头无上游），
    // 但同样要进图，否则 model 指向 source 的边会全部悬空。
    for section in ["nodes", "sources"] {
        let Some(map) = manifest.get(section).and_then(Value::as_object) else {
            continue;
        };
        for (uid, node) in map {
            let kind = match node.get("resource_type").and_then(Value::as_str) {
                Some("model") => "model",
                Some("source") => "source",
                _ => continue,
            };
            let name = node
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(uid)
                .to_string();
            if ids.insert(uid.clone()) {
                nodes.push(Node {
                    id: uid.clone(),
                    name,
                    kind,
                });
            }
        }
    }

    let mut edges: Vec<Value> = Vec::new();
    let mut edge_keys: HashSet<(String, String)> = HashSet::new();

    for section in ["nodes", "sources"] {
        let Some(map) = manifest.get(section).and_then(Value::as_object) else {
            continue;
        };
        for (uid, node) in map {
            // 非 model/source 的节点没进图，它们的 depends_on 也不要生成边
            if !ids.contains(uid) {
                continue;
            }
            let Some(deps) = node
                .get("depends_on")
                .and_then(|d| d.get("nodes"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            for dep in deps {
                let Some(dep) = dep.as_str() else {
                    continue;
                };
                // 依赖没进图（seed/snapshot/被 disable 的对象）就跳过，
                // 不生成指向不存在节点的悬空边，否则前端渲染会报错或指向空白。
                if !ids.contains(dep) {
                    continue;
                }
                // 边按数据流：dep（上游）→ uid（下游）
                if edge_keys.insert((dep.to_string(), uid.to_string())) {
                    edges.push(json!({ "from": dep, "to": uid }));
                }
            }
        }
    }

    // 指标挂在它所属的表/模型上。`metric.model` 可能写 dbt 模型名（dwd_vbak），
    // 也可能写 `warehouses.dwd_vbak` 这种带库前缀的物理表名，所以先按完整 id/名字
    // 精确匹配，再按「最后一段」匹配；优先匹配 model，其次 source。
    for (mname, mmodel) in metrics {
        let model = mmodel.trim();
        if model.is_empty() || mname.trim().is_empty() {
            continue;
        }
        let last = model.rsplit('.').next().unwrap_or(model);
        let hit = nodes
            .iter()
            .find(|n| n.id == model)
            .or_else(|| nodes.iter().find(|n| n.name == model))
            .or_else(|| {
                nodes
                    .iter()
                    .find(|n| n.kind == "model" && n.name.eq_ignore_ascii_case(last))
            })
            .or_else(|| nodes.iter().find(|n| n.name.eq_ignore_ascii_case(last)));
        // 匹配不到就不加节点：一个孤立的 metric 节点没有任何连线，只会把图拉散、
        // 让前端布局出现一堆漂浮点。等 dbt 模型建好（或指标改对 model）自然会出现。
        let Some(hit) = hit else {
            continue;
        };
        let hit_id = hit.id.clone();
        let mid = format!("metric:{mname}");
        if ids.insert(mid.clone()) {
            nodes.push(Node {
                id: mid.clone(),
                name: mname.clone(),
                kind: "metric",
            });
            if edge_keys.insert((hit_id.clone(), mid.clone())) {
                edges.push(json!({ "from": hit_id, "to": mid }));
            }
        }
    }

    let nodes = nodes
        .into_iter()
        .map(|n| json!({ "id": n.id, "name": n.name, "kind": n.kind }))
        .collect();
    (nodes, edges)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 最小 manifest：一个 model 依赖一个 source，应得到 2 节点 1 边，
    /// 且边方向是 source → model（数据流方向）。
    #[test]
    fn minimal_manifest_yields_two_nodes_and_one_edge() {
        let manifest = json!({
            "nodes": {
                "model.data2x_model.dwd_vbak": {
                    "name": "dwd_vbak",
                    "resource_type": "model",
                    "depends_on": { "nodes": ["source.data2x_model.ods.VBAK"] }
                },
                // test 节点不该进图
                "test.data2x_model.not_null_vbak": {
                    "name": "not_null_vbak",
                    "resource_type": "test",
                    "depends_on": { "nodes": ["model.data2x_model.dwd_vbak"] }
                }
            },
            "sources": {
                "source.data2x_model.ods.VBAK": {
                    "name": "VBAK",
                    "resource_type": "source"
                }
            }
        });

        let (nodes, edges) = build_graph(&manifest, &[]);
        assert_eq!(nodes.len(), 2, "nodes={nodes:?}");
        assert_eq!(edges.len(), 1, "edges={edges:?}");
        assert_eq!(edges[0]["from"], "source.data2x_model.ods.VBAK");
        assert_eq!(edges[0]["to"], "model.data2x_model.dwd_vbak");
        assert!(nodes.iter().any(|n| n["kind"] == "source"));
        assert!(nodes.iter().any(|n| n["kind"] == "model"));
    }

    /// 指标按 model 名（允许带库前缀）挂到模型节点上，边是 model → metric。
    #[test]
    fn metric_attaches_to_its_model_node() {
        let manifest = json!({
            "nodes": {
                "model.data2x_model.dwd_vbak": {
                    "name": "dwd_vbak",
                    "resource_type": "model",
                    "depends_on": { "nodes": [] }
                }
            },
            "sources": {}
        });
        let metrics = vec![(
            "sales_amount".to_string(),
            "warehouses.dwd_vbak".to_string(),
        )];

        let (nodes, edges) = build_graph(&manifest, &metrics);
        assert_eq!(nodes.len(), 2, "nodes={nodes:?}");
        let metric_node = nodes
            .iter()
            .find(|n| n["kind"] == "metric")
            .expect("应有 metric 节点");
        assert_eq!(metric_node["id"], "metric:sales_amount");
        let edge = edges
            .iter()
            .find(|e| e["to"] == "metric:sales_amount")
            .expect("应有 model → metric 边");
        assert_eq!(edge["from"], "model.data2x_model.dwd_vbak");
    }

    /// 匹配不到模型时不要造孤立 metric 节点（否则图里一堆漂浮点）。
    #[test]
    fn unmatched_metric_is_skipped() {
        let manifest = json!({
            "nodes": {
                "model.data2x_model.dwd_vbak": {
                    "name": "dwd_vbak",
                    "resource_type": "model"
                }
            },
            "sources": {}
        });
        let metrics = vec![("orphan".to_string(), "no_such_model".to_string())];
        let (nodes, edges) = build_graph(&manifest, &metrics);
        assert_eq!(nodes.len(), 1);
        assert!(edges.is_empty());
    }

    /// 有真实 `target/manifest.json` 时顺手冒烟：dbt 真实文件比最小样例大且字段更多，
    /// 最容易暴露「只在小样例上成立」的解析假设。文件不存在就跳过（单测不依赖本机 data 目录）。
    #[test]
    fn real_manifest_smoke_when_present() {
        let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../data/dbt/target/manifest.json");
        let Ok(bytes) = std::fs::read(&p) else {
            return; // 没构建过 dbt 的环境：跳过
        };
        let Ok(v) = serde_json::from_slice::<Value>(&bytes) else {
            return; // 正在被 dbt 重写的半截文件：跳过
        };
        let (nodes, edges) =
            build_graph(&v, &[("smoke_metric".to_string(), "dwd_vbak".to_string())]);
        assert!(
            !nodes.is_empty(),
            "真实 manifest 应至少解析出 model/source 节点"
        );
        assert!(
            !edges.is_empty(),
            "真实 manifest 的 model 应至少有一条依赖边"
        );
        // 本项目的 manifest 里有 dwd_vbak，指标应能挂上去
        if nodes.iter().any(|n| n["name"] == "dwd_vbak") {
            assert!(
                nodes.iter().any(|n| n["kind"] == "metric"),
                "dwd_vbak 上的指标应生成 metric 节点"
            );
        }
    }
}
