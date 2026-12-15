//! 资产目录的自动发现与详情关联。
//!
//! ## 为什么从任务定义反推，而不是连库扫 `SHOW TABLES`
//!
//! 目录要回答的是「这张表归谁、谁在写它、下游有没有指标/质量检查」。扫库只能回答
//! 「库里存在这张表」，还得为 HANA/Doris 各写一套查询、解出连接密码、处理网络超时；
//! 而 `job_table` 是平台自己维护的结构化事实，一条 SQL 就能拿全。等真正需要
//! 「库里有、但平台没在同步」的表时，再把现有 `crate::meta::tables` 的结果接进来补差集，
//! 那是增量功能，不是目录的第一性需求。
//!
//! ## 分层推断的边界
//!
//! 只有 Doris 端的表有意义：ODS/DWD/DWS/ADS 是数仓内部的分层约定，源库（SAP HANA）
//! 的表没有这个概念，强行给源表猜一个分层只会让筛选结果骗人。所以源端 `layer` 恒为空，
//! 等人工补；目标端按命名推断，推断不出来也留空——**宁可空着，也不猜**。

use crate::db::now;
use crate::state::AppState;
use serde::Serialize;
use sqlx::{Row, SqlitePool};
use std::collections::{BTreeMap, HashSet};

/// 资产分层词表。发现与人工编辑共用同一份，避免两处各写一个数组后漂移。
pub const LAYERS: [&str; 4] = ["ods", "dwd", "dws", "ads"];

/// 敏感级词表。空串表示「还没标注」，不算错。
pub const SENSITIVITIES: [&str; 3] = ["public", "internal", "confidential"];

/// 自动发现出来的一张表。`layer` 为空表示「推断不出来，等人工补」。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Discovered {
    pub schema: String,
    pub tbl: String,
    pub layer: String,
}

/// 反推一个连接上「任务读写过的表」。
///
/// - 作为源库：取 `source_schema` / `source_table`，layer 留空；
/// - 作为目标库：取 `target_db` / `target_table`，layer 按表名推断。
///
/// 同一个连接既当源又当目标时（回流、自同步）两边都会命中，按 `(schema, tbl)` 去重，
/// 保留非空 layer——目标端的命名比源端信息量大。
pub async fn discover(state: &AppState, conn_id: i64) -> anyhow::Result<Vec<Discovered>> {
    discover_in(&state.db, conn_id).await
}

async fn discover_in(db: &SqlitePool, conn_id: i64) -> anyhow::Result<Vec<Discovered>> {
    // BTreeMap 而不是 HashMap：返回顺序稳定，前端/测试看到的目录顺序不会每次刷新都变。
    let mut found: BTreeMap<(String, String), String> = BTreeMap::new();

    // 源端：任何源库（HANA/MySQL）上的表。不做 kind 判断——任务定义里写了
    // source_conn_id，就说明这些表确实在被这张连接读写，和连接类型无关。
    let rows = sqlx::query(
        "SELECT DISTINCT `jt`.`source_schema` AS `sch`, `jt`.`source_table` AS `tbl` \
         FROM `job_table` `jt` JOIN `job` `j` ON `j`.`id` = `jt`.`job_id` \
         WHERE `j`.`source_conn_id` = ?",
    )
    .bind(conn_id)
    .fetch_all(db)
    .await?;
    for r in &rows {
        let sch: String = r.get("sch");
        let tbl: String = r.get("tbl");
        merge(&mut found, &sch, &tbl, "");
    }

    // 目标端：Doris 侧的表，schema 用 `job.target_db` 而不是 job_table 的 source_schema
    // （后者是 HANA 的 schema，放到 Doris 上不是一个命名空间）。
    let rows = sqlx::query(
        "SELECT DISTINCT `j`.`target_db` AS `sch`, `jt`.`target_table` AS `tbl`, \
                `jt`.`source_table` AS `src` \
         FROM `job_table` `jt` JOIN `job` `j` ON `j`.`id` = `jt`.`job_id` \
         WHERE `j`.`target_conn_id` = ?",
    )
    .bind(conn_id)
    .fetch_all(db)
    .await?;
    for r in &rows {
        let sch: String = r.get("sch");
        let tbl: String = r.get("tbl");
        let src: String = r.get("src");
        let layer = infer_layer(&tbl, &src);
        merge(&mut found, &sch, &tbl, layer);
    }

    Ok(found
        .into_iter()
        .map(|((schema, tbl), layer)| Discovered { schema, tbl, layer })
        .collect())
}

/// 收进去重表：空标识符没有目录价值，直接丢；layer 只在原来为空时补。
fn merge(found: &mut BTreeMap<(String, String), String>, schema: &str, tbl: &str, layer: &str) {
    let (schema, tbl) = (schema.trim(), tbl.trim());
    if schema.is_empty() || tbl.is_empty() {
        return;
    }
    let e = found
        .entry((schema.to_string(), tbl.to_string()))
        .or_default();
    if e.is_empty() && !layer.is_empty() {
        *e = layer.to_string();
    }
}

/// 从 Doris 目标表名推断分层，按优先级：
///
/// 1. `ods_` / `dwd_` / `dws_` / `ads_` 前缀——最直接，命名规范就写在那里；
/// 2. 目标表名以源表名结尾——说明只是「原样落地」，那就是 ODS；这条兜住
///    `kna1`（小写落地）、`z_kna1`（加了前缀但没带分层词）这类写法；
/// 3. 都不像就留空。
///
/// 比较统一转小写：Doris 里表名一般小写、HANA 里一般大写，不归一化就永远匹配不上。
fn infer_layer(target: &str, source: &str) -> &'static str {
    let t = target.trim().to_ascii_lowercase();
    if t.starts_with("ods_") {
        return "ods";
    }
    if t.starts_with("dwd_") {
        return "dwd";
    }
    if t.starts_with("dws_") {
        return "dws";
    }
    if t.starts_with("ads_") {
        return "ads";
    }
    let s = source.trim().to_ascii_lowercase();
    if !s.is_empty() && t.ends_with(&s) {
        return "ods";
    }
    ""
}

/// LIKE 模式的分段转义：`\`、`%`、`_` 都要转。
///
/// SAP 表名大量带下划线（`ZTBI_X`、`VBAP`），不转义时 `_` 是单字符通配符，
/// 搜一张表会命中一串无关表。`\` 必须最先转，否则会把后面补的转义符再转一遍。
fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// 一张表的目录详情：目录行 + 关联任务 + 指标 + 质量检查。
///
/// 关联都按「表名」做匹配，这是有意的：
/// - 任务：`job_table` 里源端用 `(source_schema, source_table)` 定位、目标端用
///   `(job.target_db, job_table.target_table)` 定位——只用 `target_table` 一个条件的话，
///   同一个 Doris 连接下多个库的同名表会互相串；
/// - 指标：`metric.model` 可能是物理表名或 dbt 模型名（如 `warehouses.ods_kna1`），
///   结构上没法精确对应，只能子串匹配；
/// - 质量检查：`quality_check.table_name` 历史上存在「只写表名」和「写 db.table」
///   两种写法（`engine::quality::load_checks` 两种都认），详情页也两种都收，
///   否则会漏掉一半检查。
pub async fn table_detail(
    state: &AppState,
    conn_id: i64,
    schema: &str,
    tbl: &str,
) -> anyhow::Result<serde_json::Value> {
    table_detail_in(&state.db, conn_id, schema, tbl).await
}

async fn table_detail_in(
    db: &SqlitePool,
    conn_id: i64,
    schema: &str,
    tbl: &str,
) -> anyhow::Result<serde_json::Value> {
    let schema = schema.trim();
    let tbl = tbl.trim();

    // 目录行：没被刷新/收录过就给空对象。前端统一按对象处理，不用先判 null，
    // 少一个分支就少一种空指针式的线上问题。
    let row = sqlx::query(
        "SELECT `conn_id`, `schema`, `tbl`, `layer`, `owner`, `sensitivity`, \
                `description`, `tags`, `updated_at` \
         FROM `catalog` WHERE `conn_id` = ? AND `schema` = ? AND `tbl` = ?",
    )
    .bind(conn_id)
    .bind(schema)
    .bind(tbl)
    .fetch_optional(db)
    .await?;
    let meta = match &row {
        Some(r) => serde_json::json!({
            "conn_id": r.get::<i64, _>("conn_id"),
            "schema": r.get::<String, _>("schema"),
            "tbl": r.get::<String, _>("tbl"),
            "layer": r.get::<String, _>("layer"),
            "owner": r.get::<String, _>("owner"),
            "sensitivity": r.get::<String, _>("sensitivity"),
            "description": r.get::<String, _>("description"),
            "tags": r.get::<String, _>("tags"),
            "updated_at": r.get::<String, _>("updated_at"),
        }),
        None => serde_json::json!({}),
    };

    // 关联任务 + 每个任务最近一次运行（`MAX(id)` 走主键，代价一次索引 seek）。
    // DISTINCT 收敛 join job_table 产生的重复行（一个任务写多张表时会出现多条）。
    let rows = sqlx::query(
        "SELECT DISTINCT `j`.`id` AS `id`, `j`.`name` AS `name`, \
                `r`.`status` AS `last_status`, `r`.`started_at` AS `last_at` \
         FROM `job` `j` \
         JOIN `job_table` `jt` ON `jt`.`job_id` = `j`.`id` \
         LEFT JOIN `run` `r` ON `r`.`id` = \
             (SELECT MAX(`id`) FROM `run` WHERE `job_id` = `j`.`id`) \
         WHERE (`j`.`source_conn_id` = ? OR `j`.`target_conn_id` = ?) \
           AND ((`jt`.`source_schema` = ? AND `jt`.`source_table` = ?) \
                OR (`j`.`target_db` = ? AND `jt`.`target_table` = ?)) \
         ORDER BY `j`.`id`",
    )
    .bind(conn_id)
    .bind(conn_id)
    .bind(schema)
    .bind(tbl)
    .bind(schema)
    .bind(tbl)
    .fetch_all(db)
    .await?;
    let jobs: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "id": r.get::<i64, _>("id"),
                "name": r.get::<String, _>("name"),
                "last_status": r.get::<Option<String>, _>("last_status"),
                "last_at": r.get::<Option<String>, _>("last_at"),
            })
        })
        .collect();

    // 指标：模型名里带表名即可。表名里的 `_` 走 ESCAPE 转义，否则 `ZTBI_X`
    // 会命中 `ZTBI1X` 之类只是「一个字符对上」的指标。
    let rows = sqlx::query(
        "SELECT `id`, `name`, `title` FROM `metric` \
         WHERE `model` LIKE ? ESCAPE '\\' ORDER BY `id`",
    )
    .bind(format!("%{}%", escape_like(tbl)))
    .fetch_all(db)
    .await?;
    let metrics: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "id": r.get::<i64, _>("id"),
                "name": r.get::<String, _>("name"),
                "title": r.get::<String, _>("title"),
            })
        })
        .collect();

    // 质量检查：带库名与不带库名两种 table_name 都匹配（与 engine::quality 的取数口径一致）。
    // 最近一次结果按 `MAX(id)` 取，而不是 `created_at` 排序——结果表里有历史导入数据，
    // id 才是真正的到达顺序。
    let qualified = if schema.is_empty() {
        tbl.to_string()
    } else {
        format!("{schema}.{tbl}")
    };
    let rows = sqlx::query(
        "SELECT `c`.`id` AS `id`, `c`.`name` AS `name`, `c`.`kind` AS `kind`, \
                `r`.`ok` AS `last_ok`, `r`.`value` AS `last_value` \
         FROM `quality_check` `c` \
         LEFT JOIN `quality_result` `r` ON `r`.`id` = \
             (SELECT MAX(`id`) FROM `quality_result` WHERE `check_id` = `c`.`id`) \
         WHERE `c`.`table_name` = ? OR `c`.`table_name` = ? \
         ORDER BY `c`.`id`",
    )
    .bind(tbl)
    .bind(&qualified)
    .fetch_all(db)
    .await?;
    let quality: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "id": r.get::<i64, _>("id"),
                "name": r.get::<String, _>("name"),
                "kind": r.get::<String, _>("kind"),
                "last_ok": r.get::<Option<i64>, _>("last_ok").map(|v| v != 0),
                "last_value": r.get::<Option<String>, _>("last_value"),
            })
        })
        .collect();

    Ok(serde_json::json!({
        "meta": meta,
        "jobs": jobs,
        "metrics": metrics,
        "quality": quality,
    }))
}

/// 把发现结果刷进 `catalog`，返回「新增」条数（已有行只补空 layer）。
pub async fn refresh_catalog(state: &AppState) -> anyhow::Result<usize> {
    refresh_catalog_in(&state.db).await
}

async fn refresh_catalog_in(db: &SqlitePool) -> anyhow::Result<usize> {
    let conn_ids: Vec<i64> = sqlx::query_scalar("SELECT `id` FROM `conn` ORDER BY `id`")
        .fetch_all(db)
        .await?;

    // 发现阶段全是只读查询，先算完再一次性写：事务窗口短，SQLite 的写锁占用也就短。
    let mut discovered: BTreeMap<(i64, String, String), String> = BTreeMap::new();
    for cid in conn_ids {
        for d in discover_in(db, cid).await? {
            discovered.insert((cid, d.schema, d.tbl), d.layer);
        }
    }

    // 现有主键一次读完：插入和更新都算「影响 1 行」，`rows_affected` 区分不出新增，
    // 用它来判断最直接（目录是百级规模，放内存里完全没问题）。
    let rows = sqlx::query("SELECT `conn_id`, `schema`, `tbl` FROM `catalog`")
        .fetch_all(db)
        .await?;
    let existing: HashSet<(i64, String, String)> = rows
        .iter()
        .map(|r| {
            (
                r.get::<i64, _>("conn_id"),
                r.get::<String, _>("schema"),
                r.get::<String, _>("tbl"),
            )
        })
        .collect();

    let ts = now();
    // 整段放进一个事务：刷到一半失败会留下「一部分表有目录、一部分没有」，
    // 前端看到的是随机缺失，比整体失败更难排查。
    let mut tx = db.begin().await?;
    let mut added = 0usize;
    for ((cid, schema, tbl), layer) in &discovered {
        if !existing.contains(&(*cid, schema.clone(), tbl.clone())) {
            added += 1;
        }
        // 冲突时只补空 layer：owner/sensitivity/description/tags 是人工知识，
        // 机器每次刷新都不该覆盖。人工把 layer 改成别的值后也保持不动。
        sqlx::query(
            "INSERT INTO `catalog` \
                (`conn_id`, `schema`, `tbl`, `layer`, `owner`, `sensitivity`, \
                 `description`, `tags`, `updated_at`) \
             VALUES (?, ?, ?, ?, '', '', '', '', ?) \
             ON CONFLICT(`conn_id`, `schema`, `tbl`) DO UPDATE SET \
                `layer` = `excluded`.`layer`, `updated_at` = `excluded`.`updated_at` \
             WHERE `catalog`.`layer` = '' AND `excluded`.`layer` <> ''",
        )
        .bind(cid)
        .bind(schema)
        .bind(tbl)
        .bind(layer)
        .bind(&ts)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(added)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    use std::str::FromStr;

    /// 内存库 + 单连接：sqlite 的 `:memory:` 每条连接一个独立库，
    /// 连接池开多个会让后面的查询看不到前面的插入。
    async fn test_pool() -> SqlitePool {
        let opts = SqliteConnectOptions::from_str("sqlite::memory:")
            .unwrap()
            .create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .unwrap();
        sqlx::raw_sql(crate::db::SCHEMA)
            .execute(&pool)
            .await
            .unwrap();
        pool
    }

    async fn add_conn(pool: &SqlitePool, id: i64, name: &str, kind: &str) {
        sqlx::query(
            "INSERT INTO `conn` (`id`, `name`, `kind`, `host`, `port`, `username`, \
             `password`, `created_at`, `updated_at`) \
             VALUES (?, ?, ?, 'h', 1, 'u', 'p', 't', 't')",
        )
        .bind(id)
        .bind(name)
        .bind(kind)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn add_job(
        pool: &SqlitePool,
        id: i64,
        name: &str,
        src_conn: i64,
        dst_conn: i64,
        target_db: &str,
    ) {
        sqlx::query(
            "INSERT INTO `job` (`id`, `name`, `source_conn_id`, `target_conn_id`, \
             `target_db`, `created_at`, `updated_at`) \
             VALUES (?, ?, ?, ?, ?, 't', 't')",
        )
        .bind(id)
        .bind(name)
        .bind(src_conn)
        .bind(dst_conn)
        .bind(target_db)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn add_job_table(pool: &SqlitePool, job_id: i64, ss: &str, st: &str, tt: &str) {
        sqlx::query(
            "INSERT INTO `job_table` (`job_id`, `source_schema`, `source_table`, \
             `target_table`, `created_at`, `updated_at`) VALUES (?, ?, ?, ?, 't', 't')",
        )
        .bind(job_id)
        .bind(ss)
        .bind(st)
        .bind(tt)
        .execute(pool)
        .await
        .unwrap();
    }

    #[test]
    fn infer_layer_prefers_prefix_then_ods_suffix() {
        assert_eq!(infer_layer("ods_kna1", "KNA1"), "ods");
        assert_eq!(infer_layer("DWD_DIM_CUSTOMER", "KNA1"), "dwd");
        assert_eq!(infer_layer("dws_sales_daily", ""), "dws");
        assert_eq!(infer_layer("ads_report", ""), "ads");
        // 没有分层前缀，但目标名以源名结尾（大小写不同也算）→ 原样落地 = ODS
        assert_eq!(infer_layer("kna1", "KNA1"), "ods");
        assert_eq!(infer_layer("z_kna1", "kna1"), "ods");
        // 兜底：既无前缀、也不像源表 → 留空，交给人工
        assert_eq!(infer_layer("customer_dim", "KNA1"), "");
        assert_eq!(infer_layer("sap_kna1_hist", "KNA1"), "");
        assert_eq!(infer_layer("", "KNA1"), "");
    }

    #[test]
    fn escape_like_neutralises_wildcards() {
        // 下划线是单字符通配符：必须转义，否则 ZTBI_X 会命中 ZTBIAX
        assert_eq!(escape_like("ZTBI_X"), "ZTBI\\_X");
        assert_eq!(escape_like("100%"), "100\\%");
        // 反斜杠本身先转，否则会把后补的转义符再转一遍
        assert_eq!(escape_like("a\\b"), "a\\\\b");
        assert_eq!(escape_like("a\\_b"), "a\\\\\\_b");
    }

    #[tokio::test]
    async fn discover_reads_both_sides_and_infers_layer() {
        let pool = test_pool().await;
        add_conn(&pool, 1, "hana", "hana").await;
        add_conn(&pool, 2, "doris", "doris").await;
        add_job(&pool, 10, "sync_kna1", 1, 2, "warehouses").await;
        add_job_table(&pool, 10, "SAPHANADB", "KNA1", "ods_kna1").await;
        add_job_table(&pool, 10, "SAPHANADB", "MATNR", "dwd_matnr").await;

        // 源端：只有表，没有分层
        let src = discover_in(&pool, 1).await.unwrap();
        assert_eq!(
            src,
            vec![
                Discovered {
                    schema: "SAPHANADB".into(),
                    tbl: "KNA1".into(),
                    layer: "".into()
                },
                Discovered {
                    schema: "SAPHANADB".into(),
                    tbl: "MATNR".into(),
                    layer: "".into()
                },
            ]
        );

        // 目标端：schema 取 job.target_db，layer 按前缀推断
        let dst = discover_in(&pool, 2).await.unwrap();
        assert_eq!(
            dst,
            vec![
                Discovered {
                    schema: "warehouses".into(),
                    tbl: "dwd_matnr".into(),
                    layer: "dwd".into()
                },
                Discovered {
                    schema: "warehouses".into(),
                    tbl: "ods_kna1".into(),
                    layer: "ods".into()
                },
            ]
        );

        // 没被任何任务引用的连接：空列表，不报错
        add_conn(&pool, 3, "idle", "mysql").await;
        assert!(discover_in(&pool, 3).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn refresh_counts_added_and_keeps_manual_fields() {
        let pool = test_pool().await;
        add_conn(&pool, 1, "hana", "hana").await;
        add_conn(&pool, 2, "doris", "doris").await;
        add_job(&pool, 10, "sync_kna1", 1, 2, "warehouses").await;
        add_job_table(&pool, 10, "SAPHANADB", "KNA1", "ods_kna1").await;

        // 人工已经先建了一条：owner/tags 不能被刷新覆盖，layer 也已经是人工定的 dwd
        sqlx::query(
            "INSERT INTO `catalog` (`conn_id`, `schema`, `tbl`, `layer`, `owner`, \
             `sensitivity`, `description`, `tags`, `updated_at`) \
             VALUES (2, 'warehouses', 'ods_kna1', 'dwd', '财务', 'confidential', \
             '客户主数据', '核心,pii', '2026-01-01T00:00:00+08:00')",
        )
        .execute(&pool)
        .await
        .unwrap();

        // 发现出 2 张表：源端 (SAPHANADB, KNA1) + 目标端 (warehouses, ods_kna1)，
        // 其中目标端那条已存在 → 新增 1
        let added = refresh_catalog_in(&pool).await.unwrap();
        assert_eq!(added, 1);

        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM `catalog`")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(n, 2);

        // 人工字段原样保留
        let r = sqlx::query(
            "SELECT `layer`, `owner`, `sensitivity`, `description`, `tags`, `updated_at` \
             FROM `catalog` WHERE `conn_id` = 2 AND `schema` = 'warehouses' AND `tbl` = 'ods_kna1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(r.get::<String, _>("layer"), "dwd");
        assert_eq!(r.get::<String, _>("owner"), "财务");
        assert_eq!(r.get::<String, _>("sensitivity"), "confidential");
        assert_eq!(r.get::<String, _>("description"), "客户主数据");
        assert_eq!(r.get::<String, _>("tags"), "核心,pii");
        assert_eq!(
            r.get::<String, _>("updated_at"),
            "2026-01-01T00:00:00+08:00"
        );

        // 源端行 layer 为空（推断不出来），owner 也是空
        let src = sqlx::query(
            "SELECT `layer`, `owner` FROM `catalog` \
             WHERE `conn_id` = 1 AND `schema` = 'SAPHANADB' AND `tbl` = 'KNA1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(src.get::<String, _>("layer"), "");
        assert_eq!(src.get::<String, _>("owner"), "");

        // 幂等：再刷一次不新增、不改人工行
        assert_eq!(refresh_catalog_in(&pool).await.unwrap(), 0);
        let layer: String = sqlx::query_scalar(
            "SELECT `layer` FROM `catalog` \
             WHERE `conn_id` = 2 AND `schema` = 'warehouses' AND `tbl` = 'ods_kna1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(layer, "dwd");
    }

    #[tokio::test]
    async fn table_detail_links_jobs_metrics_and_quality() {
        let pool = test_pool().await;
        add_conn(&pool, 1, "hana", "hana").await;
        add_conn(&pool, 2, "doris", "doris").await;
        add_job(&pool, 10, "sync_kna1", 1, 2, "warehouses").await;
        add_job_table(&pool, 10, "SAPHANADB", "KNA1", "ods_kna1").await;

        sqlx::query(
            "INSERT INTO `run` (`job_id`, `trigger`, `status`, `started_at`) \
             VALUES (10, 'cron', 'FAILED', '2026-12-01T01:00:00+08:00')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO `run` (`job_id`, `trigger`, `status`, `started_at`) \
             VALUES (10, 'cron', 'SUCCEEDED', '2026-12-02T01:00:00+08:00')",
        )
        .execute(&pool)
        .await
        .unwrap();

        // 指标：前缀带库名；另有一条干扰项——只有把表名里的 `_` 当通配符才会命中
        // （odsXkna1 ≈ ods?kna1），转义后不应误配
        sqlx::query(
            "INSERT INTO `metric` (`name`, `title`, `model`, `expr`, `created_at`, `updated_at`) \
             VALUES ('kna1_cnt', '客户数', 'warehouses.ods_kna1', 'COUNT(*)', 't', 't')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO `metric` (`name`, `title`, `model`, `expr`, `created_at`, `updated_at`) \
             VALUES ('other_cnt', '干扰项', 'warehouses.odsXkna1', 'COUNT(*)', 't', 't')",
        )
        .execute(&pool)
        .await
        .unwrap();

        // 质量检查：一条带结果、一条还没跑过；table_name 带库名/不带库名各一种
        sqlx::query(
            "INSERT INTO `quality_check` (`id`, `name`, `kind`, `table_name`, `created_at`, `updated_at`) \
             VALUES (100, 'kna1_rows', 'row_count', 'ods_kna1', 't', 't')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO `quality_check` (`id`, `name`, `kind`, `table_name`, `created_at`, `updated_at`) \
             VALUES (101, 'kna1_nn', 'not_null', 'warehouses.ods_kna1', 't', 't')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO `quality_result` (`check_id`, `at`, `ok`, `value`) \
             VALUES (100, '2026-12-02T02:00:00+08:00', 1, '42')",
        )
        .execute(&pool)
        .await
        .unwrap();

        // 先刷新，让 meta 有目录行
        refresh_catalog_in(&pool).await.unwrap();

        // Doris 端表的详情：任务、指标、质量都该命中
        let v = table_detail_in(&pool, 2, "warehouses", "ods_kna1")
            .await
            .unwrap();
        assert_eq!(v["meta"]["layer"], "ods");
        assert_eq!(v["meta"]["owner"], "");
        let jobs = v["jobs"].as_array().unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0]["name"], "sync_kna1");
        // 最近一次运行按 MAX(id)：SUCCEEDED 那条
        assert_eq!(jobs[0]["last_status"], "SUCCEEDED");
        assert_eq!(jobs[0]["last_at"], "2026-12-02T01:00:00+08:00");

        // ZTBI1X 的干扰项没有被 _ 通配符带进来
        let metrics = v["metrics"].as_array().unwrap();
        assert_eq!(metrics.len(), 1);
        assert_eq!(metrics[0]["name"], "kna1_cnt");

        let quality = v["quality"].as_array().unwrap();
        assert_eq!(quality.len(), 2);
        let with_result = quality.iter().find(|c| c["id"] == 100).unwrap();
        assert_eq!(with_result["last_ok"], true);
        assert_eq!(with_result["last_value"], "42");
        let no_result = quality.iter().find(|c| c["id"] == 101).unwrap();
        assert_eq!(no_result["last_ok"], serde_json::Value::Null);
        assert_eq!(no_result["last_value"], serde_json::Value::Null);

        // HANA 源端表的详情：任务按 (source_schema, source_table) 命中；
        // 源端不推断分层，meta.layer 为空
        let v = table_detail_in(&pool, 1, "SAPHANADB", "KNA1")
            .await
            .unwrap();
        assert_eq!(v["meta"]["layer"], "");
        assert_eq!(v["jobs"].as_array().unwrap().len(), 1);

        // 完全不在目录里的表：meta 为空对象，关联列表为空但不报错
        let v = table_detail_in(&pool, 9, "nope", "nothing").await.unwrap();
        assert_eq!(v["meta"], serde_json::json!({}));
        assert!(v["jobs"].as_array().unwrap().is_empty());
        assert!(v["metrics"].as_array().unwrap().is_empty());
        assert!(v["quality"].as_array().unwrap().is_empty());
    }
}
