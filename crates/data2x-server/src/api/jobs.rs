use crate::api::connections::load_cfg;
use crate::db::now;
use crate::engine::conf::{self, MappedColumn, RenderInput};
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::routing::{get, post};
use axum::{body::Bytes, Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::Row;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct JobTable {
    #[serde(default)]
    pub id: i64,
    pub source_schema: String,
    pub source_table: String,
    pub target_table: String,
    #[serde(default)]
    pub columns: Vec<MappedColumn>,
    #[serde(default)]
    pub all_columns: bool,
    /// 目标表不存在时自动建表。false = 只能选 Doris 里已有的表。
    /// 默认 true：老客户端/老任务没有这个字段，行为要和引入开关之前一致。
    #[serde(default = "default_true")]
    pub create_table: bool,
    pub where_condition: Option<String>,
    #[serde(default = "default_mode")]
    pub load_mode: String,
    pub slice_column: Option<String>,
    #[serde(default = "default_days")]
    pub slice_days: i64,
    /// 单据级同步：写入前先按同一个 WHERE 删掉目标表里的旧行（源端删行/冲销才会生效）
    /// 三态：不传 (=null) 表示「保持原样」—— 界面还没有这个开关，从界面保存任务时
    /// 不能把它悄悄复位成 false，否则单据级同步会静默退化成只 upsert。
    #[serde(default)]
    pub delete_before: Option<bool>,
    /// 关联同步：本表跟着另一张表（`link_table`）的增量走。
    /// 生成的过滤条件是 `link_self IN (SELECT link_col FROM link_table WHERE <那张表的 WHERE>)`，
    /// 所以不需要把主表的键值拿出来再塞回去，也不会撞 IN 的 1024 上限。
    #[serde(default)]
    pub link_table: Option<String>,
    #[serde(default)]
    pub link_col: Option<String>,
    #[serde(default)]
    pub link_self: Option<String>,
    /// 派生列：目标表里多出来的一列，值由源端表达式算出来。
    /// 例：`[{"name":"GJAHR","expr":"SUBSTR(ERDAT,1,4)"}]` —— 分区物化视图必须按
    /// 基表分区列分区，而 `VBAK` 原表没有 `GJAHR`，就在同步时顺手算出来写进去。
    #[serde(default)]
    pub extra_cols: Vec<crate::engine::conf::ExtraCol>,
}

/// 界面上的空字符串等于「没填」
fn blank_to_none(v: &Option<String>) -> Option<String> {
    v.as_ref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn default_true() -> bool {
    true
}

fn default_mode() -> String {
    "full".into()
}
fn default_days() -> i64 {
    2
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct JobIn {
    pub name: String,
    pub source_conn_id: i64,
    pub target_conn_id: i64,
    pub target_db: String,
    pub cron: Option<String>,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_parallelism")]
    pub parallelism: i32,
    #[serde(default)]
    pub verify_rows: bool,
    /// 全量覆盖：每张表写入前先 TRUNCATE 目标表。
    /// 默认 false —— stream load 只做 upsert，源端删掉的行、条件外的旧行都会留在目标表里。
    #[serde(default)]
    pub truncate_before: bool,
    /// NULL/空=跟随全局；fail | all | none
    pub notify: Option<String>,
    /// 单次运行超过这么多分钟就告警（0=不检查）
    #[serde(default)]
    pub sla_minutes: i32,
    /// 连续失败多少次告警
    #[serde(default = "default_alert_after")]
    pub alert_after_fails: i32,
    #[serde(default)]
    pub tables: Vec<JobTable>,
}

fn default_alert_after() -> i32 {
    3
}

fn default_parallelism() -> i32 {
    4
}

#[derive(Debug, Serialize)]
pub struct JobOut {
    pub id: i64,
    pub name: String,
    pub source_conn_id: i64,
    pub target_conn_id: i64,
    pub target_db: String,
    pub cron: Option<String>,
    pub enabled: bool,
    pub parallelism: i32,
    pub verify_rows: bool,
    pub truncate_before: bool,
    pub notify: Option<String>,
    pub sla_minutes: i64,
    pub alert_after_fails: i64,
    /// 非空=这是某个总任务下的子任务
    pub parent_id: Option<i64>,
    pub tables: Vec<JobTable>,
    pub created_at: String,
}

fn table_row(r: &sqlx::sqlite::SqliteRow) -> JobTable {
    let raw: Option<String> = r.get("columns");
    let columns: Vec<MappedColumn> = raw
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    JobTable {
        id: r.get("id"),
        source_schema: r.get("source_schema"),
        source_table: r.get("source_table"),
        target_table: r.get("target_table"),
        columns,
        all_columns: r.get::<Option<bool>, _>("all_columns").unwrap_or(false),
        create_table: r.get::<Option<i64>, _>("create_table").unwrap_or(0) != 0,
        where_condition: r.get("where_condition"),
        load_mode: r.get("load_mode"),
        slice_column: r.get("slice_column"),
        slice_days: r.get("slice_days"),
        delete_before: Some(r.get::<Option<i64>, _>("delete_before").unwrap_or(0) != 0),
        link_table: r.get("link_table"),
        link_col: r.get("link_col"),
        link_self: r.get("link_self"),
        extra_cols: r
            .get::<Option<String>, _>("extra_cols")
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default(),
    }
}

async fn load_job(db: &sqlx::SqlitePool, id: i64) -> ApiResult<JobOut> {
    let r = sqlx::query("SELECT * FROM job WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .api_err()?
        .ok_or_else(|| ApiError::not_found("任务不存在"))?;
    let trows = sqlx::query("SELECT * FROM job_table WHERE job_id = ? ORDER BY id")
        .bind(id)
        .fetch_all(db)
        .await
        .api_err()?;
    Ok(JobOut {
        id: r.get("id"),
        name: r.get("name"),
        source_conn_id: r.get("source_conn_id"),
        target_conn_id: r.get("target_conn_id"),
        target_db: r.get("target_db"),
        cron: r.get("cron"),
        enabled: r.get::<i64, _>("enabled") != 0,
        parallelism: r.get("parallelism"),
        verify_rows: r.get::<Option<i64>, _>("verify_rows").unwrap_or(0) != 0,
        truncate_before: r.get::<Option<i64>, _>("truncate_before").unwrap_or(0) != 0,
        notify: r.get("notify"),
        sla_minutes: r.get::<Option<i64>, _>("sla_minutes").unwrap_or(0),
        alert_after_fails: r.get::<Option<i64>, _>("alert_after_fails").unwrap_or(3),
        parent_id: r.get::<Option<i64>, _>("parent_id"),
        tables: trows.iter().map(table_row).collect(),
        created_at: r.get("created_at"),
    })
}

pub(crate) async fn list(State(st): State<AppState>) -> ApiResult<Json<Vec<JobOut>>> {
    let ids: Vec<i64> = sqlx::query_scalar("SELECT id FROM job ORDER BY id DESC")
        .fetch_all(&st.db)
        .await
        .api_err()?;
    let mut out = Vec::new();
    for id in ids {
        out.push(load_job(&st.db, id).await?);
    }
    Ok(Json(out))
}

pub(crate) async fn get_one(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<JobOut>> {
    Ok(Json(load_job(&st.db, id).await?))
}

async fn save_tables(db: &sqlx::SqlitePool, job_id: i64, tables: &[JobTable]) -> ApiResult<()> {
    let ts = now();
    // 旧行里的 delete_before：请求里没带这一个字段时沿用它
    let old = sqlx::query(
        "SELECT source_table, target_table, delete_before FROM job_table WHERE job_id = ?",
    )
    .bind(job_id)
    .fetch_all(db)
    .await
    .unwrap_or_default();
    let mut keep: std::collections::HashMap<(String, String), bool> =
        std::collections::HashMap::new();
    for r in &old {
        keep.insert(
            (
                r.get::<String, _>("source_table"),
                r.get::<String, _>("target_table"),
            ),
            r.get::<Option<i64>, _>("delete_before").unwrap_or(0) != 0,
        );
    }
    sqlx::query("DELETE FROM job_table WHERE job_id = ?")
        .bind(job_id)
        .execute(db)
        .await
        .api_err()?;
    for t in tables {
        check_extra_cols(t)?;
        let cols = serde_json::to_string(&t.columns).unwrap_or_else(|_| "[]".into());
        let extra = serde_json::to_string(&t.extra_cols).unwrap_or_else(|_| "[]".into());
        sqlx::query(
            "INSERT INTO job_table (job_id, source_schema, source_table, target_table, columns, all_columns, create_table, where_condition, load_mode, slice_column, slice_days, delete_before, link_table, link_col, link_self, extra_cols, created_at, updated_at) \
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(job_id)
        .bind(&t.source_schema)
        .bind(&t.source_table)
        .bind(&t.target_table)
        .bind(cols)
        .bind(t.all_columns as i64)
        .bind(t.create_table as i64)
        .bind(&t.where_condition)
        .bind(&t.load_mode)
        .bind(&t.slice_column)
        .bind(t.slice_days)
        .bind(
            t.delete_before.unwrap_or_else(|| {
                *keep
                    .get(&(t.source_table.clone(), t.target_table.clone()))
                    .unwrap_or(&false)
            }) as i64,
        )
        // 关联三件套：要么三个都填，要么都不填（只填一半会生成注定报错的 SQL）
        .bind(blank_to_none(&t.link_table))
        .bind(blank_to_none(&t.link_col))
        .bind(blank_to_none(&t.link_self))
        .bind(&extra)
        .bind(&ts)
        .bind(&ts)
        .execute(db)
        .await
        .api_err()?;
    }
    Ok(())
}

/// 派生列校验：名字要能当列名、表达式只许「列名/函数/字面量」。
///
/// 表达式是直接拼进 SELECT 的，所以这里必须挡住 `;`、注释符之类的东西，
/// 否则一个任务的配置就能在源库上多跑一句 SQL。
fn check_extra_cols(t: &JobTable) -> ApiResult<()> {
    for e in &t.extra_cols {
        let name = e.name.trim();
        if name.is_empty() {
            return Err(ApiError::bad_request("派生列名不能为空"));
        }
        if name.len() > 64
            || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            || name.chars().next().is_some_and(|c| c.is_ascii_digit())
        {
            return Err(ApiError::bad_request(format!(
                "派生列名只能是字母/数字/下划线且不能以数字开头：{name}"
            )));
        }
        let expr = e.expr.trim();
        if expr.is_empty() {
            return Err(ApiError::bad_request(format!(
                "派生列 {name} 的表达式不能为空"
            )));
        }
        if expr.len() > 512
            || expr.contains(';')
            || expr.contains("--")
            || expr.contains("/*")
            || expr.contains('#')
        {
            return Err(ApiError::bad_request(format!(
                "派生列 {name} 的表达式含有不允许的字符（; -- /* #）"
            )));
        }
        // 和已映射的目标列重名会拼出两列同名，Doris 直接报错
        if t.columns.iter().any(|c| c.dst.eq_ignore_ascii_case(name)) {
            return Err(ApiError::bad_request(format!(
                "派生列 {name} 与已映射的目标列重名"
            )));
        }
    }
    Ok(())
}

/// cron 写错要在保存时就报错，而不是等到调度时静默不跑
fn check_cron(inp: &JobIn) -> ApiResult<()> {
    let c = inp.cron.as_deref().unwrap_or("").trim();
    if c.is_empty() || !inp.enabled {
        return Ok(());
    }
    if crate::engine::scheduler::parse_cron(c).is_none() {
        return Err(ApiError::bad_request(format!(
            "cron 表达式无法解析：{c}（示例：*/10 * * * * 或 0 2 * * *）"
        )));
    }
    Ok(())
}

/// 目标库留空时填成目标连接里配的默认库。
/// 留空会拼出 `/api//表名/_stream_load`（双斜杠），Doris 直接 400；
/// 早期版本又把这条错误盖成「已取消」，表现就是「一直运行中、Doris 没数据」。
async fn fill_target_db(st: &AppState, inp: &mut JobIn) {
    if !inp.target_db.trim().is_empty() {
        return;
    }
    if let Ok(c) = load_cfg(&st.db, inp.target_conn_id).await {
        if let Some(d) = c.database {
            if !d.trim().is_empty() {
                inp.target_db = d;
            }
        }
    }
}

pub(crate) async fn create(
    State(st): State<AppState>,
    Json(mut inp): Json<JobIn>,
) -> ApiResult<Json<JobOut>> {
    check_cron(&inp)?;
    fill_target_db(&st, &mut inp).await;
    let ts = now();
    let res = sqlx::query(
        "INSERT INTO job (name, source_conn_id, target_conn_id, target_db, cron, enabled, parallelism, verify_rows, truncate_before, notify, sla_minutes, alert_after_fails, created_at, updated_at) \
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&inp.name)
    .bind(inp.source_conn_id)
    .bind(inp.target_conn_id)
    .bind(&inp.target_db)
    .bind(&inp.cron)
    .bind(inp.enabled as i64)
    .bind(inp.parallelism)
    .bind(inp.verify_rows as i64)
    .bind(inp.truncate_before as i64)
    .bind(&inp.notify)
    .bind(inp.sla_minutes)
    .bind(inp.alert_after_fails)
    .bind(&ts)
    .bind(&ts)
    .execute(&st.db)
    .await
    .api_err()?;
    let id = res.last_insert_rowid();
    save_tables(&st.db, id, &inp.tables).await?;
    Ok(Json(load_job(&st.db, id).await?))
}

pub(crate) async fn update(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(mut inp): Json<JobIn>,
) -> ApiResult<Json<JobOut>> {
    check_cron(&inp)?;
    fill_target_db(&st, &mut inp).await;
    let ts = now();
    sqlx::query(
        "UPDATE job SET name=?, source_conn_id=?, target_conn_id=?, target_db=?, cron=?, enabled=?, parallelism=?, verify_rows=?, truncate_before=?, notify=?, sla_minutes=?, alert_after_fails=?, updated_at=? WHERE id=?",
    )
    .bind(&inp.name).bind(inp.source_conn_id).bind(inp.target_conn_id).bind(&inp.target_db)
    .bind(&inp.cron).bind(inp.enabled as i64).bind(inp.parallelism)
    .bind(inp.verify_rows as i64).bind(inp.truncate_before as i64).bind(&inp.notify)
    .bind(inp.sla_minutes).bind(inp.alert_after_fails).bind(&ts).bind(id)
    .execute(&st.db).await.api_err()?;
    save_tables(&st.db, id, &inp.tables).await?;
    // 总任务启停联动子任务：否则「停掉总任务」只是停了个空壳
    let _ = sqlx::query("UPDATE job SET enabled = ?, updated_at = ? WHERE parent_id = ?")
        .bind(inp.enabled as i64)
        .bind(&ts)
        .bind(id)
        .execute(&st.db)
        .await;
    Ok(Json(load_job(&st.db, id).await?))
}

pub(crate) async fn remove(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<serde_json::Value>> {
    // 删的是总任务就只解散，不连坐子任务
    let _ = sqlx::query("UPDATE job SET parent_id = NULL WHERE parent_id = ?")
        .bind(id)
        .execute(&st.db)
        .await;
    sqlx::query("DELETE FROM job WHERE id = ?")
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct GroupIn {
    pub name: String,
    #[serde(default)]
    pub ids: Vec<i64>,
}

#[derive(Deserialize)]
pub struct ChildrenIn {
    #[serde(default)]
    pub ids: Vec<i64>,
}

/// 把一批子任务挂到某个总任务下面（覆盖式：先全部摘掉，再挂这批）
async fn assign_children(st: &AppState, parent: i64, ids: &[i64]) -> ApiResult<()> {
    sqlx::query("UPDATE job SET parent_id = NULL WHERE parent_id = ?")
        .bind(parent)
        .execute(&st.db)
        .await
        .api_err()?;
    for cid in ids {
        if *cid == parent {
            continue;
        }
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job WHERE parent_id = ?")
            .bind(cid)
            .fetch_one(&st.db)
            .await
            .unwrap_or(0);
        if n > 0 {
            return Err(ApiError::bad_request(format!(
                "任务 #{cid} 自己是一个总任务，不能再挂到别的总任务下面"
            )));
        }
        sqlx::query("UPDATE job SET parent_id = ?, updated_at = ? WHERE id = ?")
            .bind(parent)
            .bind(now())
            .bind(cid)
            .execute(&st.db)
            .await
            .api_err()?;
    }
    Ok(())
}

/// 建一个「总任务」：它自己不搬数据（tables 为空、cron 为空），
/// 只是把若干子任务收在一起，便于统管（一起启停、一键全部运行）。
async fn create_group(
    State(st): State<AppState>,
    Json(inp): Json<GroupIn>,
) -> ApiResult<Json<JobOut>> {
    let name = inp.name.trim();
    if name.is_empty() {
        return Err(ApiError::bad_request("总任务要有名字"));
    }
    let ids: Vec<i64> = inp.ids.into_iter().filter(|&x| x > 0).collect();
    // 连接信息继承第一个子任务，保证编辑页/建表语句这些按钮点开不会因为空值报错
    let (src, dst, tdb) = if let Some(fid) = ids.first().copied() {
        let r =
            sqlx::query("SELECT source_conn_id, target_conn_id, target_db FROM job WHERE id = ?")
                .bind(fid)
                .fetch_optional(&st.db)
                .await
                .api_err()?
                .ok_or_else(|| ApiError::bad_request("要归组的任务不存在"))?;
        (
            r.get::<i64, _>("source_conn_id"),
            r.get::<i64, _>("target_conn_id"),
            r.get::<String, _>("target_db"),
        )
    } else {
        let d: i64 =
            sqlx::query_scalar("SELECT id FROM conn WHERE kind='doris' ORDER BY id LIMIT 1")
                .fetch_optional(&st.db)
                .await
                .api_err()?
                .ok_or_else(|| ApiError::bad_request("还没有 Doris 连接"))?;
        (d, d, String::new())
    };
    let ts = now();
    let res = sqlx::query(
        "INSERT INTO job (name, source_conn_id, target_conn_id, target_db, cron, enabled, parallelism, verify_rows, truncate_before, notify, created_at, updated_at) \
         VALUES (?,?,?,?,NULL,0,4,0,0,NULL,?,?)",
    )
    .bind(name)
    .bind(src)
    .bind(dst)
    .bind(&tdb)
    .bind(&ts)
    .bind(&ts)
    .execute(&st.db)
    .await
    .map_err(|e| {
        if e.to_string().contains("UNIQUE") {
            ApiError::bad_request(format!("任务名「{name}」已经被占用"))
        } else {
            ApiError::internal(format!("建总任务失败：{e}"))
        }
    })?;
    let id = res.last_insert_rowid();
    assign_children(&st, id, &ids).await?;
    Ok(Json(load_job(&st.db, id).await?))
}

async fn set_children(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(inp): Json<ChildrenIn>,
) -> ApiResult<Json<JobOut>> {
    let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job WHERE id = ?")
        .bind(id)
        .fetch_one(&st.db)
        .await
        .unwrap_or(0);
    if exists == 0 {
        return Err(ApiError::not_found("任务不存在"));
    }
    let ids: Vec<i64> = inp.ids.into_iter().filter(|&x| x > 0).collect();
    assign_children(&st, id, &ids).await?;
    Ok(Json(load_job(&st.db, id).await?))
}

#[derive(Serialize)]
pub struct PreviewOut {
    pub table: String,
    pub config: String,
}

async fn preview(
    State(st): State<AppState>,
    Json(inp): Json<JobIn>,
) -> ApiResult<Json<Vec<PreviewOut>>> {
    let src = load_cfg(&st.db, inp.source_conn_id).await?;
    let dst = load_cfg(&st.db, inp.target_conn_id).await?;
    let run_label = "preview".to_string();
    let mut out = Vec::new();
    for t in &inp.tables {
        let all = t.all_columns;
        let slicing = t.load_mode == "slice";
        let ri = RenderInput {
            job_name: inp.name.clone(),
            run_label: run_label.clone(),
            parallelism: inp.parallelism,
            src_kind: src.kind.clone(),
            src_host: src.host.clone(),
            src_port: src.port,
            src_user: src.username.clone(),
            src_password: src.password.clone(),
            src_schema: t.source_schema.clone(),
            src_table: t.source_table.clone(),
            dst_host: dst.host.clone(),
            dst_port: dst.port,
            dst_http_port: crate::meta::doris_http_port(&dst),
            dst_user: dst.username.clone(),
            dst_password: dst.password.clone(),
            dst_db: inp.target_db.clone(),
            dst_table: t.target_table.clone(),
            columns: t.columns.clone(),
            where_condition: t.where_condition.clone(),
            all_columns: all,
            create_table: t.create_table,
            slice_column: if slicing {
                t.slice_column.clone()
            } else {
                None
            },
            slice_days: t.slice_days,
            extra_cols: t.extra_cols.clone(),
        };
        out.push(PreviewOut {
            table: t.target_table.clone(),
            config: conf::render(&ri),
        });
    }
    Ok(Json(out))
}

#[derive(Serialize)]
pub struct DdlOut {
    pub table: String,
    pub ddl: String,
    pub notes: Vec<String>,
}

/// 一张表的元数据：字段清单 + 主键
type TableMeta = (Vec<crate::meta::ColumnInfo>, Vec<String>);

/// 给设计器里“还没保存”的任务生成建表语句
pub(crate) async fn ddl_preview(
    State(st): State<AppState>,
    Json(inp): Json<JobIn>,
) -> ApiResult<Json<Vec<DdlOut>>> {
    let src = load_cfg(&st.db, inp.source_conn_id).await?;
    // 每张表的元数据读取互相独立，串行做 10 张表要 3 秒；这里并发跑，单表约 150ms
    let mut set: tokio::task::JoinSet<(usize, Result<TableMeta, String>)> =
        tokio::task::JoinSet::new();
    for (i, t) in inp.tables.iter().enumerate() {
        let src = src.clone();
        let schema = t.source_schema.clone();
        let table = t.source_table.clone();
        set.spawn(async move {
            let cols = match crate::meta::columns(&src, &schema, &table).await {
                Ok(c) => c,
                Err(e) => return (i, Err(format!("读取 {schema}.{table} 字段失败: {e:#}"))),
            };
            // meta::columns 已经把主键标在 key 上（HANA 走 columns_with_pk），
            // 只有拿不到时才回退再查一次
            let mut pk: Vec<String> = cols
                .iter()
                .filter(|c| c.key == Some(true))
                .map(|c| c.name.clone())
                .collect();
            if pk.is_empty() {
                pk = crate::meta::primary_key(&src, &schema, &table)
                    .await
                    .unwrap_or_default();
            }
            (i, Ok((cols, pk)))
        });
    }
    let mut loaded: Vec<Option<(Vec<crate::meta::ColumnInfo>, Vec<String>)>> =
        (0..inp.tables.len()).map(|_| None).collect();
    let mut failure: Option<String> = None;
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok((i, Ok(v))) => loaded[i] = Some(v),
            Ok((_, Err(e))) => failure = Some(e),
            Err(e) => failure = Some(format!("元数据读取任务失败: {e}")),
        }
    }
    if let Some(e) = failure {
        return Err(ApiError::bad_request(e));
    }
    let mut out = Vec::new();
    for (t, data) in inp.tables.iter().zip(loaded) {
        let Some((cols, pk)) = data else { continue };
        // 只保留用户勾选的字段（全选时就是全部）
        let picked: Vec<crate::meta::ColumnInfo> = if t.all_columns || t.columns.is_empty() {
            cols
        } else {
            let names: Vec<&str> = t.columns.iter().map(|c| c.dst.as_str()).collect();
            let srcnames: Vec<&str> = t.columns.iter().map(|c| c.src.as_str()).collect();
            cols.into_iter()
                .filter(|c| {
                    names.iter().any(|n| *n == c.name) || srcnames.iter().any(|n| *n == c.name)
                })
                .collect()
        };
        // 派生列也要出现在预览的建表语句里，否则人按预览手工建表会缺列
        let mut picked = picked;
        let mut pos = picked.len() as i32 + 1;
        for e in &t.extra_cols {
            let name = e.name.trim();
            if name.is_empty() {
                continue;
            }
            picked.push(crate::meta::ColumnInfo {
                name: name.to_string(),
                data_type: "VARCHAR".into(),
                nullable: false,
                position: pos,
                length: Some(16),
                scale: None,
                key: None,
                comment: Some("DATA2X 派生列".into()),
            });
            pos += 1;
        }
        let (ddl, notes) = crate::ddl::build(&crate::ddl::DdlInput {
            src_kind: &src.kind,
            target_db: &inp.target_db,
            target_table: &t.target_table,
            columns: &picked,
            key_columns: &pk,
            buckets: 8,
        });
        out.push(DdlOut {
            table: t.target_table.clone(),
            ddl,
            notes,
        });
    }
    Ok(Json(out))
}

/// 给已保存的任务生成建表语句
pub(crate) async fn ddl_for_job(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> ApiResult<Json<Vec<DdlOut>>> {
    let job = load_job(&st.db, id).await?;
    let inp = JobIn {
        name: job.name,
        source_conn_id: job.source_conn_id,
        target_conn_id: job.target_conn_id,
        target_db: job.target_db,
        cron: job.cron,
        enabled: job.enabled,
        parallelism: job.parallelism,
        verify_rows: job.verify_rows,
        truncate_before: job.truncate_before,
        notify: job.notify,
        sla_minutes: job.sla_minutes as i32,
        alert_after_fails: job.alert_after_fails as i32,
        tables: job.tables,
    };
    ddl_preview(State(st), Json(inp)).await
}

/// 手动触发一次运行
#[derive(Deserialize, Default)]
pub struct RunBody {
    /// WHERE 里 :name 的取值：{"docs": ["A","B"]} 或 {"docs": "A"}
    #[serde(default)]
    pub params: Option<serde_json::Value>,
}

/// 立刻跑一次。带 params 时用它渲染 WHERE 里的 :name（变更队列就是这么触发的）。
pub(crate) async fn run_now(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    body: Bytes,
) -> ApiResult<Json<serde_json::Value>> {
    let kids: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job WHERE parent_id = ?")
        .bind(id)
        .fetch_one(&st.db)
        .await
        .unwrap_or(0);
    if kids > 0 {
        return match crate::engine::remote::start_group(&st, id, "manual").await {
            Ok(n) => Ok(Json(serde_json::json!({
                "ok": true, "group": true, "children": n
            }))),
            Err(e) => Err(ApiError::bad_request(format!("{e:#}"))),
        };
    }
    // 请求体可选：脚本 / 页面点「运行」常常不带 body，空 body 是合法的（等价于不带参数）。
    // 2026-11-24 之前这里是 Option<Json<RunBody>>，空 body 被 axum 判成
    // 400「Failed to parse the request body as JSON: EOF while parsing a value at line 1 column 0」，
    // 把真正的原因（「没有可运行的表」「排队中…」）盖掉了——用户只看到一行 HTTP 400。
    let rb: Option<RunBody> = if body.is_empty() {
        None
    } else {
        Some(serde_json::from_slice(&body).map_err(|e| {
            ApiError::bad_request(format!(
                "请求体不是合法 JSON：{e}（不带参数时可以不传 body）"
            ))
        })?)
    };
    let params = rb
        .and_then(|b| b.params)
        .map(|v| crate::engine::params::from_json(&v))
        .filter(|p| !p.is_empty());
    match crate::engine::remote::start_sync(&st, id, "manual", None, params).await {
        Ok(run_id) => Ok(Json(serde_json::json!({ "ok": true, "run_id": run_id }))),
        // 上一次刚跑完的那一瞬间还会有个尾巴：状态已经 SUCCEEDED，
        // 内存里的「在跑」标记晚一步才清。这里等它清干净再重试一次，
        // 免得界面 / 脚本 / 变更队列在同一秒里再点一次就被拒。
        Err(e) if format!("{e:#}").contains("正在运行中") => {
            crate::engine::runner::wait_idle(&st, 0, id).await;
            match crate::engine::remote::start_sync(&st, id, "manual", None, None).await {
                Ok(run_id) => Ok(Json(serde_json::json!({ "ok": true, "run_id": run_id }))),
                Err(e2) => Err(ApiError::bad_request(format!("{e2:#}"))),
            }
        }
        Err(e) => Err(ApiError::bad_request(format!("{e:#}"))),
    }
}

#[derive(serde::Deserialize)]
pub struct EnabledIn {
    pub enabled: bool,
}

/// 单个任务启停（2026-11-17 加）。
///
/// 之前只能进编辑页改 `enabled`，列表上（尤其是总任务卡片里的子任务）没有按钮，
/// 想单独停掉「兜底·BSEG」这种必须开编辑页保存一次——用户反馈后补的这个端点。
/// 总任务调用时连带子任务一起改，行为和保存总任务一致。
pub(crate) async fn set_enabled(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(inp): Json<EnabledIn>,
) -> ApiResult<Json<serde_json::Value>> {
    let ts = now();
    let n = sqlx::query("UPDATE job SET enabled = ?, updated_at = ? WHERE id = ?")
        .bind(inp.enabled as i64)
        .bind(&ts)
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    if n.rows_affected() == 0 {
        return Err(crate::error::ApiError::not_found("任务不存在"));
    }
    let kids = sqlx::query("UPDATE job SET enabled = ?, updated_at = ? WHERE parent_id = ?")
        .bind(inp.enabled as i64)
        .bind(&ts)
        .bind(id)
        .execute(&st.db)
        .await
        .api_err()?;
    Ok(Json(serde_json::json!({
        "ok": true,
        "enabled": inp.enabled,
        "children": kids.rows_affected(),
    })))
}

#[derive(Debug, Deserialize)]
pub struct ColumnMapIn {
    pub source_conn_id: i64,
    pub source_schema: String,
    pub source_table: String,
}

#[derive(Serialize)]
pub struct ColumnMapRow {
    pub name: String,
    pub source_type: String,
    pub doris_type: String,
    pub nullable: bool,
    pub key: bool,
    pub comment: Option<String>,
}

#[derive(Serialize)]
pub struct ColumnMapOut {
    pub columns: Vec<ColumnMapRow>,
    pub key_columns: Vec<String>,
}

/// 设计器里「自动建表」时给字段勾选器用的类型映射预览。
///
/// 一张表的列清单 + 每列的「源类型 → Doris 类型」+ 主键。主键决定建表走 Unique 还是
/// Duplicate 模型，所以字段勾选界面必须能同时看到它，不能只列字段名。
pub(crate) async fn column_map(
    State(st): State<AppState>,
    Json(inp): Json<ColumnMapIn>,
) -> ApiResult<Json<ColumnMapOut>> {
    let cfg = load_cfg(&st.db, inp.source_conn_id).await?;
    let cols = crate::meta::columns(&cfg, &inp.source_schema, &inp.source_table)
        .await
        .map_err(|e| {
            ApiError::bad_request(format!(
                "读取 {}.{} 字段失败: {e:#}",
                inp.source_schema, inp.source_table
            ))
        })?;
    let mut key_columns: Vec<String> = cols
        .iter()
        .filter(|c| c.key == Some(true))
        .map(|c| c.name.clone())
        .collect();
    if key_columns.is_empty() {
        key_columns = crate::meta::primary_key(&cfg, &inp.source_schema, &inp.source_table)
            .await
            .unwrap_or_default();
    }
    let columns = cols
        .into_iter()
        .map(|c| ColumnMapRow {
            doris_type: crate::ddl::doris_type_for(&c, &cfg.kind),
            key: key_columns.iter().any(|k| *k == c.name),
            name: c.name,
            source_type: c.data_type,
            nullable: c.nullable,
            comment: c.comment,
        })
        .collect();
    Ok(Json(ColumnMapOut {
        columns,
        key_columns,
    }))
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/jobs", get(list).post(create))
        .route("/api/jobs/preview", post(preview))
        .route("/api/jobs/column-map", post(column_map))
        .route("/api/jobs/{id}", get(get_one).put(update).delete(remove))
        .route("/api/jobs/{id}/run", post(run_now))
        .route("/api/jobs/{id}/children", axum::routing::put(set_children))
        .route("/api/jobs/{id}/enabled", axum::routing::put(set_enabled))
        .route("/api/jobs/groups", post(create_group))
        .route("/api/jobs/{id}/ddl", get(ddl_for_job))
        .route("/api/jobs/ddl", post(ddl_preview))
}
