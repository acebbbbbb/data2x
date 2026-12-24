//! 资产目录的 HTTP 面：搜索列表、目录树、表详情、人工补充、刷新。
//!
//! ## 设计取舍
//!
//! 1. **词表校验放在服务端**：`layer` / `sensitivity` 只认固定几档。前端的下拉框只是
//!    提示，手写 curl、脚本批量导入走的是同一个入口；坏值一旦进库，列表筛选、详情页、
//!    导出都要各自兜一遍，代价比在这里挡掉高得多。
//! 2. **搜索用 LIKE，不建全文索引**：`catalog` 是百级规模的人工表，每次刷新最多几百行，
//!    FTS 的索引维护和「标签/描述分字段打分」这套复杂度换不来收益。但 LIKE 的模式里
//!    `_` 和 `%` 必须转义——SAP 表名大量带下划线，不转义时搜 `ZTBI_X` 会命中 `ZTBIAX`。
//! 3. **`PUT` 采用「省略 = 不动」而不是全量替换**：目录字段是人工一点点补出来的，
//!    全量替换的语义下，一次漏传字段就会把 owner/描述清空。想清空就显式传空串，
//!    这样「误删」和「有意清空」在请求上可区分。
//! 4. **树用一条 SQL 查完在 Rust 里分组**：按 conn/schema 循环查是最典型的 N+1，
//!    连接数一多就是几十次往返；这里一次 LEFT JOIN 全取回来，用 `BTreeMap` 分组，
//!    顺序稳定（连接按 id、schema 按字典序），前端不用再排。

use crate::engine::catalog::{self, LAYERS, SENSITIVITIES};
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{QueryBuilder, Row, Sqlite};
use std::collections::BTreeMap;

/// 列表默认返回条数。
const DEFAULT_LIMIT: i64 = 200;
/// 列表条数硬上限：目录页是给人看的，一次拉太多只会让浏览器卡。
const MAX_LIMIT: i64 = 500;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/catalog", get(list))
        .route("/api/catalog/tree", get(tree))
        .route("/api/catalog/refresh", post(refresh))
        .route(
            "/api/catalog/{conn_id}/{schema}/{tbl}",
            get(detail).put(put_entry),
        )
}

/// 反引号引用标识符（`api/metrics.rs` 同一套写法，这里自己留一份私有副本）。
///
/// SQLite 也认 MySQL 的反引号，`schema` 这类名字在别的方言里是关键字，统一包一层，
/// 以后换库不用回头逐个查「这个列名能不能裸写」。
fn quote_ident(ident: &str) -> String {
    format!("`{}`", ident.replace('`', "``"))
}

/// 列表要读的字段。集中一处：SELECT 列表和测试断言共用，加字段不会漏。
const LIST_COLS: [&str; 9] = [
    "conn_id",
    "schema",
    "tbl",
    "layer",
    "owner",
    "sensitivity",
    "description",
    "tags",
    "updated_at",
];

fn list_columns() -> String {
    LIST_COLS
        .iter()
        .map(|c| quote_ident(c))
        .collect::<Vec<_>>()
        .join(", ")
}

/// LIKE 模式转义：`\`、`%`、`_` 都要转，且反斜杠最先转（否则会把后补的转义符再转一遍）。
/// 与 `engine::catalog` 里那份同规则——搜索和关联匹配对表名的理解必须一致。
fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

#[derive(Debug, Deserialize)]
pub struct ListQuery {
    /// 模糊匹配 `tbl` / `description` / `tags`
    pub q: Option<String>,
    pub conn_id: Option<String>,
    pub schema: Option<String>,
    pub layer: Option<String>,
    pub owner: Option<String>,
    pub limit: Option<String>,
}

/// 已经校验、归一过的筛选条件。`None` 表示「不按这个筛」。
struct Filter {
    /// 已转义、两侧带 `%` 的 LIKE 模式
    like: Option<String>,
    conn_id: Option<i64>,
    schema: Option<String>,
    layer: Option<String>,
    owner: Option<String>,
}

fn trimmed(v: &Option<String>) -> Option<String> {
    v.as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

impl Filter {
    fn from_query(q: &ListQuery) -> ApiResult<Self> {
        let conn_id = match trimmed(&q.conn_id) {
            None => None,
            Some(s) => Some(
                s.parse::<i64>()
                    .map_err(|_| ApiError::bad_request(format!("conn_id 不是整数：{s}")))?,
            ),
        };
        Ok(Self {
            like: trimmed(&q.q).map(|s| format!("%{}%", escape_like(&s))),
            conn_id,
            schema: trimmed(&q.schema),
            layer: trimmed(&q.layer),
            owner: trimmed(&q.owner),
        })
    }

    /// 往 QueryBuilder 里追加条件。入参用同一条路径，列表和 count 的筛选条件
    /// 不会因为复制粘贴而漂移。
    fn apply(&self, qb: &mut QueryBuilder<'_, Sqlite>) {
        if let Some(pat) = &self.like {
            qb.push(" AND (`tbl` LIKE ")
                .push_bind(pat.clone())
                .push(" OR `description` LIKE ")
                .push_bind(pat.clone())
                .push(" OR `tags` LIKE ")
                .push_bind(pat.clone())
                .push(")");
        }
        if let Some(cid) = self.conn_id {
            qb.push(" AND `conn_id` = ").push_bind(cid);
        }
        if let Some(schema) = &self.schema {
            qb.push(" AND `schema` = ").push_bind(schema.clone());
        }
        if let Some(layer) = &self.layer {
            qb.push(" AND `layer` = ").push_bind(layer.clone());
        }
        if let Some(owner) = &self.owner {
            qb.push(" AND `owner` = ").push_bind(owner.clone());
        }
    }
}

/// 解析 limit：缺省 200，非法值 400，超出上限按 500 处理（与 `api/meta.rs` 的
/// `clamp` 口径一致——分页参数写大一点不该报错，静默截断更符合直觉）。
fn parse_limit(raw: Option<&str>) -> ApiResult<i64> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(DEFAULT_LIMIT),
        Some(s) => {
            let n = s
                .parse::<i64>()
                .map_err(|_| ApiError::bad_request(format!("limit 不是整数：{s}")))?;
            Ok(n.clamp(1, MAX_LIMIT))
        }
    }
}

/// 校验枚举字段：允许空串（未标注），其余只认词表里的小写值。
/// 手写请求把 `ODS` 写成大写很常见，这里归一化而不是报错——保留原文报错只会逼调用方
/// 到处做 lower()。
fn validate_enum(raw: &str, allowed: &[&str], field: &str) -> ApiResult<String> {
    let v = raw.trim().to_ascii_lowercase();
    if v.is_empty() || allowed.contains(&v.as_str()) {
        Ok(v)
    } else {
        Err(ApiError::bad_request(format!(
            "{field} 只能是空或 {}，收到：{raw}",
            allowed.join(" / ")
        )))
    }
}

fn row_json(r: &sqlx::sqlite::SqliteRow) -> Value {
    json!({
        "conn_id": r.get::<i64, _>("conn_id"),
        "schema": r.get::<String, _>("schema"),
        "tbl": r.get::<String, _>("tbl"),
        "layer": r.get::<String, _>("layer"),
        "owner": r.get::<String, _>("owner"),
        "sensitivity": r.get::<String, _>("sensitivity"),
        "description": r.get::<String, _>("description"),
        "tags": r.get::<String, _>("tags"),
        "updated_at": r.get::<String, _>("updated_at"),
    })
}

/// `GET /api/catalog?q=&conn_id=&layer=&owner=&limit=200`
async fn list(State(st): State<AppState>, Query(q): Query<ListQuery>) -> ApiResult<Json<Value>> {
    let limit = parse_limit(q.limit.as_deref())?;
    let f = Filter::from_query(&q)?;

    // 先取总数：窗口函数 COUNT(*) OVER () 虽然能省一次查询，但 SQLite 版本/编译选项
    // 一旦不支持就是整页 500；两次查询各自都走索引，读一次 count 的成本可以忽略。
    let mut count_qb = QueryBuilder::<Sqlite>::new("SELECT COUNT(*) FROM `catalog` WHERE 1 = 1");
    f.apply(&mut count_qb);
    let total: i64 = count_qb
        .build_query_scalar::<i64>()
        .fetch_one(&st.db)
        .await
        .api_err()?;

    let mut qb = QueryBuilder::<Sqlite>::new(format!(
        "SELECT {} FROM `catalog` WHERE 1 = 1",
        list_columns()
    ));
    f.apply(&mut qb);
    qb.push(" ORDER BY `schema`, `tbl` LIMIT ").push_bind(limit);
    let rows = qb.build().fetch_all(&st.db).await.api_err()?;
    let items: Vec<Value> = rows.iter().map(row_json).collect();
    Ok(Json(json!({ "items": items, "total": total })))
}

/// `GET /api/catalog/{conn_id}/{schema}/{tbl}`：目录行 + 关联任务/指标/质量检查。
async fn detail(
    State(st): State<AppState>,
    Path((conn_id, schema, tbl)): Path<(i64, String, String)>,
) -> ApiResult<Json<Value>> {
    let v = catalog::table_detail(&st, conn_id, &schema, &tbl)
        .await
        .api_err()?;
    Ok(Json(v))
}

/// 人工补充的入参。每个字段 `Option`：省略 = 保持原值，显式空串 = 清空。
#[derive(Debug, Deserialize)]
pub struct CatalogPut {
    pub layer: Option<String>,
    pub owner: Option<String>,
    pub sensitivity: Option<String>,
    pub description: Option<String>,
    pub tags: Option<String>,
}

/// `PUT /api/catalog/{conn_id}/{schema}/{tbl}`：upsert 人工字段。
async fn put_entry(
    State(st): State<AppState>,
    Path((conn_id, schema, tbl)): Path<(i64, String, String)>,
    Json(inp): Json<CatalogPut>,
) -> ApiResult<Json<Value>> {
    let schema = schema.trim().to_string();
    let tbl = tbl.trim().to_string();
    // axum 的路径参数不会是空串，这里纯防御：空标识符写进去，列表和搜索都再也碰不到它。
    if schema.is_empty() || tbl.is_empty() {
        return Err(ApiError::bad_request("schema / tbl 不能为空"));
    }
    let layer = inp
        .layer
        .map(|v| validate_enum(&v, &LAYERS, "layer"))
        .transpose()?;
    let sensitivity = inp
        .sensitivity
        .map(|v| validate_enum(&v, &SENSITIVITIES, "sensitivity"))
        .transpose()?;

    // 读旧行做合并：PUT 只带想改的字段时，其余字段保持人工填过的值。
    let old = sqlx::query(
        "SELECT `layer`, `owner`, `sensitivity`, `description`, `tags` \
         FROM `catalog` WHERE `conn_id` = ? AND `schema` = ? AND `tbl` = ?",
    )
    .bind(conn_id)
    .bind(&schema)
    .bind(&tbl)
    .fetch_optional(&st.db)
    .await
    .api_err()?;
    let keep = |name: &str| -> String {
        old.as_ref()
            .map(|r| r.get::<String, _>(name))
            .unwrap_or_default()
    };

    let layer = layer.unwrap_or_else(|| keep("layer"));
    let owner = inp
        .owner
        .map(|v| v.trim().to_string())
        .unwrap_or_else(|| keep("owner"));
    let sensitivity = sensitivity.unwrap_or_else(|| keep("sensitivity"));
    let description = inp
        .description
        .map(|v| v.trim().to_string())
        .unwrap_or_else(|| keep("description"));
    let tags = inp
        .tags
        .map(|v| v.trim().to_string())
        .unwrap_or_else(|| keep("tags"));

    let ts = crate::db::now();
    sqlx::query(
        "INSERT INTO `catalog` (`conn_id`, `schema`, `tbl`, `layer`, `owner`, \
         `sensitivity`, `description`, `tags`, `updated_at`) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(`conn_id`, `schema`, `tbl`) DO UPDATE SET \
            `layer` = `excluded`.`layer`, `owner` = `excluded`.`owner`, \
            `sensitivity` = `excluded`.`sensitivity`, \
            `description` = `excluded`.`description`, `tags` = `excluded`.`tags`, \
            `updated_at` = `excluded`.`updated_at`",
    )
    .bind(conn_id)
    .bind(&schema)
    .bind(&tbl)
    .bind(&layer)
    .bind(&owner)
    .bind(&sensitivity)
    .bind(&description)
    .bind(&tags)
    .bind(&ts)
    .execute(&st.db)
    .await
    .api_err()?;

    // 回读落库结果而不是回显入参：`updated_at` 和「省略字段保留」后的最终值
    // 只有库里有，回显请求体会骗前端。
    let sql = format!(
        "SELECT {} FROM `catalog` WHERE `conn_id` = ? AND `schema` = ? AND `tbl` = ?",
        list_columns()
    );
    let row = sqlx::query(&sql)
        .bind(conn_id)
        .bind(&schema)
        .bind(&tbl)
        .fetch_one(&st.db)
        .await
        .api_err()?;
    Ok(Json(row_json(&row)))
}

/// `POST /api/catalog/refresh`：从任务定义重新发现并 upsert，返回新增条数。
async fn refresh(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let added = catalog::refresh_catalog(&st).await.api_err()?;
    Ok(Json(json!({ "added": added })))
}

/// 树的中间行：`(conn_id, conn_name, schema, tbl, layer)`。
/// 起别名是为了避开 clippy::type_complexity，也让分组函数一眼看懂。
type TreeRow = (i64, String, Option<String>, Option<String>, Option<String>);

#[derive(Debug, Serialize)]
struct TreeConn {
    conn_id: i64,
    conn_name: String,
    schemas: Vec<TreeSchema>,
}

#[derive(Debug, Serialize)]
struct TreeSchema {
    schema: String,
    tables: Vec<TreeTable>,
}

#[derive(Debug, Serialize)]
struct TreeTable {
    tbl: String,
    layer: String,
}

/// 把扁平行分组成 conn → schema → tables。
///
/// `schema/tbl` 用 `Option`：LEFT JOIN 下「配置了连接但还没刷新过」会产生一行全 NULL，
/// 这种行只贡献连接节点，不贡献表。分组用 `BTreeMap` 保证顺序稳定。
fn group_tree(rows: Vec<TreeRow>) -> Vec<TreeConn> {
    let mut grouped: BTreeMap<i64, (String, BTreeMap<String, Vec<TreeTable>>)> = BTreeMap::new();
    for (conn_id, conn_name, schema, tbl, layer) in rows {
        let entry = grouped
            .entry(conn_id)
            .or_insert_with(|| (conn_name, BTreeMap::new()));
        if let (Some(schema), Some(tbl)) = (schema, tbl) {
            entry.1.entry(schema).or_default().push(TreeTable {
                tbl,
                layer: layer.unwrap_or_default(),
            });
        }
    }
    grouped
        .into_iter()
        .map(|(conn_id, (conn_name, schemas))| TreeConn {
            conn_id,
            conn_name,
            schemas: schemas
                .into_iter()
                .map(|(schema, mut tables)| {
                    // SQL 已经 ORDER BY 过，这里再排一次是为了让本函数对入参顺序不敏感：
                    // 以后谁改查询、加 UNION、或换成分页取，树的展示顺序不会跟着抖。
                    tables.sort_by(|a, b| a.tbl.cmp(&b.tbl));
                    TreeSchema { schema, tables }
                })
                .collect(),
        })
        .collect()
}

/// `GET /api/catalog/tree`：按 conn → schema 分组的目录树。
async fn tree(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    // 一条 SQL 查完：连接 LEFT JOIN 目录。用 LEFT JOIN 是让「已配置、但还没刷新过」的
    // 连接也出现在树里（schemas 为空数组）——否则用户会以为连接丢了，
    // 却不明白为什么「刷新」按钮也没让它出现。
    let rows = sqlx::query(
        "SELECT `c`.`id` AS `conn_id`, `c`.`name` AS `conn_name`, \
                `cat`.`schema` AS `schema`, `cat`.`tbl` AS `tbl`, `cat`.`layer` AS `layer` \
         FROM `conn` `c` LEFT JOIN `catalog` `cat` ON `cat`.`conn_id` = `c`.`id` \
         ORDER BY `c`.`id`, `cat`.`schema`, `cat`.`tbl`",
    )
    .fetch_all(&st.db)
    .await
    .api_err()?;
    let tuples: Vec<TreeRow> = rows
        .iter()
        .map(|r| {
            (
                r.get::<i64, _>("conn_id"),
                r.get::<String, _>("conn_name"),
                r.get::<Option<String>, _>("schema"),
                r.get::<Option<String>, _>("tbl"),
                r.get::<Option<String>, _>("layer"),
            )
        })
        .collect();
    Ok(Json(json!({ "items": group_tree(tuples) })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn query(
        q: Option<&str>,
        conn_id: Option<&str>,
        layer: Option<&str>,
        owner: Option<&str>,
        limit: Option<&str>,
    ) -> ListQuery {
        let s = |v: Option<&str>| v.map(str::to_string);
        ListQuery {
            q: s(q),
            conn_id: s(conn_id),
            schema: None,
            layer: s(layer),
            owner: s(owner),
            limit: s(limit),
        }
    }

    #[test]
    fn list_columns_are_backticked() {
        assert_eq!(
            list_columns(),
            "`conn_id`, `schema`, `tbl`, `layer`, `owner`, `sensitivity`, \
             `description`, `tags`, `updated_at`"
        );
        // 反引号本身也要能转义，否则带反引号的标识符会拼出坏 SQL
        assert_eq!(quote_ident("a`b"), "`a``b`");
    }

    #[test]
    fn parse_limit_defaults_clamps_and_rejects_garbage() {
        assert_eq!(parse_limit(None).unwrap(), DEFAULT_LIMIT);
        assert_eq!(parse_limit(Some("  ")).unwrap(), DEFAULT_LIMIT);
        assert_eq!(parse_limit(Some("50")).unwrap(), 50);
        // 上限 500：写 999999 静默截断，不报错
        assert_eq!(parse_limit(Some("999999")).unwrap(), MAX_LIMIT);
        // 0 / 负数收敛到 1，避免 LIMIT 0 让前端以为「没有数据」
        assert_eq!(parse_limit(Some("0")).unwrap(), 1);
        assert_eq!(parse_limit(Some("-3")).unwrap(), 1);
        assert!(parse_limit(Some("abc")).is_err());
    }

    #[test]
    fn validate_enum_accepts_empty_and_known_values() {
        assert_eq!(validate_enum(" ODS ", &LAYERS, "layer").unwrap(), "ods");
        assert_eq!(validate_enum("Dwd", &LAYERS, "layer").unwrap(), "dwd");
        assert_eq!(validate_enum("", &LAYERS, "layer").unwrap(), "");
        assert_eq!(
            validate_enum("Confidential", &SENSITIVITIES, "sensitivity").unwrap(),
            "confidential"
        );
        // 不在词表里的值必须 400，不能悄悄写进库
        assert!(validate_enum("gold", &LAYERS, "layer").is_err());
        assert!(validate_enum("secret", &SENSITIVITIES, "sensitivity").is_err());
    }

    #[test]
    fn filter_trims_escapes_and_ignores_blanks() {
        let f = Filter::from_query(&query(
            Some(" ZTBI_X "),
            Some("2"),
            Some(" ods "),
            Some(" 财务 "),
            None,
        ))
        .unwrap();
        assert_eq!(f.like.as_deref(), Some("%ZTBI\\_X%"));
        assert_eq!(f.conn_id, Some(2));
        assert_eq!(f.layer.as_deref(), Some("ods"));
        assert_eq!(f.owner.as_deref(), Some("财务"));

        // 空串等于不筛
        let f = Filter::from_query(&query(Some("  "), Some(""), Some(""), Some(""), None)).unwrap();
        assert!(f.like.is_none());
        assert!(f.conn_id.is_none());
        assert!(f.layer.is_none());
        assert!(f.owner.is_none());

        // conn_id 不是数字要报 400，而不是把整页列表打成空
        assert!(Filter::from_query(&query(None, Some("x"), None, None, None)).is_err());
    }

    #[test]
    fn group_tree_builds_conn_schema_tables_and_keeps_order() {
        let rows: Vec<TreeRow> = vec![
            (
                2,
                "doris".into(),
                Some("warehouses".into()),
                Some("ods_kna1".into()),
                Some("ods".into()),
            ),
            // 连接 1 还没刷新过：只有连接节点
            (1, "hana".into(), None, None, None),
            (
                2,
                "doris".into(),
                Some("warehouses".into()),
                Some("dwd_matnr".into()),
                Some("dwd".into()),
            ),
        ];
        let items = group_tree(rows);
        assert_eq!(items.len(), 2);
        // 连接按 id 升序
        assert_eq!(items[0].conn_id, 1);
        assert!(items[0].schemas.is_empty());
        assert_eq!(items[1].conn_id, 2);
        assert_eq!(items[1].schemas.len(), 1);
        let wh = &items[1].schemas[0];
        assert_eq!(wh.schema, "warehouses");
        // 表在 schema 内按表名升序（BTreeMap 保证）
        let names: Vec<&str> = wh.tables.iter().map(|t| t.tbl.as_str()).collect();
        assert_eq!(names, vec!["dwd_matnr", "ods_kna1"]);

        // 序列化形状与契约一致：items[].schemas[].tables[].{tbl,layer}
        let v = serde_json::to_value(&items[1]).unwrap();
        assert_eq!(v["conn_id"], 2);
        assert_eq!(v["conn_name"], "doris");
        assert_eq!(v["schemas"][0]["schema"], "warehouses");
        assert_eq!(v["schemas"][0]["tables"][0]["tbl"], "dwd_matnr");
        assert_eq!(v["schemas"][0]["tables"][0]["layer"], "dwd");
    }
}
