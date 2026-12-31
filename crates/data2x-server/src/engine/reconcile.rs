//! 删除对账与订正（P0 / P2）。
//!
//! 为什么需要：Doris 侧的写入是 stream load upsert。源端 DELETE 掉一行之后，
//! 那一行不会再出现在任何后续批次里，于是目标表的旧行**永久残留**。
//! 更常见的是整单删除：单据作废后源端只留下头表的一条标记，明细行直接消失，
//! 增量窗口扫不到、也不报错——报表数字只会虚高。
//!
//! job_table.delete_before 只解决「这张单号又同步了一次」的情况（先删这单再灌），
//! 解决不了「这张单再也不会被同步」。所以必须有键级对账：
//!   1. 拉两端的键集（compare::diff_keys）；
//!   2. 目标端多出来的 → 按主键精确 DELETE（P0）；
//!   3. 目标端少了的   → 用 runner 只重灌这几张表（P2）。
//!
//! 安全线：差集一旦被截断（键数超上限、读取失败、没有主键），本轮**什么都不做**，
//! 只把原因写进 reconcile_log。宁可少删，不能错删。

use crate::api::connections::load_cfg;
use crate::compare::{self, KeyPair, TableSpec};
use crate::engine::conf::MappedColumn;
use crate::meta::{self, ConnCfg};
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use sqlx::Row;

fn d_max_keys() -> usize {
    200_000
}
fn d_batch() -> usize {
    500
}

/// 演练开关的 serde 默认值：缺省即演练
fn d_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
pub struct In {
    /// 只对这几张 job_table 干活；空 = 全部
    #[serde(default)]
    pub tables: Vec<i64>,
    /// 目标端多出来的行：精确删除
    #[serde(default)]
    pub fix_extra: bool,
    /// 目标端缺的行：触发一次单表重灌
    #[serde(default)]
    pub fix_missing: bool,
    /// 只看不做（演练）。哪怕两个 fix 都开了，也不会真的删/灌。
    ///
    /// 这里用 d_true 而不是普通 default：serde 的字段级默认值是 bool 的 false，
    /// 而整结构体的 Default 只在 Rust 侧构造时生效。照抄 #[serde(default)] 的后果是
    /// 接口收到 {} 或 {"fix_extra":true} 就成了「非演练」——和「默认演练」正好相反，
    /// 一次手滑就是生产环境删行。
    #[serde(default = "d_true")]
    pub dry_run: bool,
    #[serde(default = "d_max_keys")]
    pub max_keys: usize,
    /// 单条 DELETE 里拼多少个键。太大容易撞 Doris 的语句长度限制
    #[serde(default = "d_batch")]
    pub batch: usize,
}

impl Default for In {
    fn default() -> Self {
        Self {
            tables: Vec::new(),
            fix_extra: false,
            fix_missing: false,
            dry_run: true,
            max_keys: d_max_keys(),
            batch: d_batch(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TableOut {
    pub job_table_id: i64,
    pub target_table: String,
    /// OK | DIFF | FIXED | QUEUED | RESYNC_QUEUED | RESYNC_SUCCEEDED | RESYNC_FAILED |
    /// RESYNC_STOPPED | DELETE_DONE_RESYNC_FAILED | DELETE_DONE_RESYNC_SKIPPED |
    /// TRUNCATED | SKIPPED | ERROR
    pub status: String,
    pub src_rows: i64,
    pub dst_rows: i64,
    pub missing: i64,
    pub extra: i64,
    pub deleted: i64,
    /// 补数触发的 run id；0 = 没补
    pub resync_run: i64,
    pub sample_extra: Vec<String>,
    pub note: String,
}

impl TableOut {
    fn blank(jt: i64, t: &str) -> Self {
        Self {
            job_table_id: jt,
            target_table: t.to_string(),
            status: "OK".into(),
            src_rows: -1,
            dst_rows: -1,
            missing: 0,
            extra: 0,
            deleted: 0,
            resync_run: 0,
            sample_extra: Vec::new(),
            note: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Out {
    pub job_id: i64,
    pub dry_run: bool,
    pub tables: Vec<TableOut>,
    pub deleted: i64,
    pub resynced: i64,
    pub errors: i64,
}

/// 共享 DB 中该任务的活动运行（RUNNING/PENDING）。查询失败向上返回，调用方 fail-closed。
async fn active_run_for_job(
    state: &AppState,
    job_id: i64,
) -> anyhow::Result<Option<(i64, String)>> {
    Ok(sqlx::query_as(
        "SELECT id, status FROM run WHERE job_id = ? AND status IN ('RUNNING','PENDING') ORDER BY id LIMIT 1",
    )
    .bind(job_id)
    .fetch_optional(&state.db)
    .await?)
}

/// CR-008：`fix_missing` 启动失败时绝不能再报 `FIXED`。
/// 已删行（`deleted > 0`）时为 `DELETE_DONE_RESYNC_FAILED`，否则 `ERROR`。
fn resync_failure_status(deleted: i64) -> &'static str {
    if deleted > 0 {
        "DELETE_DONE_RESYNC_FAILED"
    } else {
        "ERROR"
    }
}

/// CR-008：已删行后补数因活动运行被跳过：不是 FIXED，也不冒充完全无副作用。
fn resync_skipped_status(deleted: i64) -> &'static str {
    if deleted > 0 {
        "DELETE_DONE_RESYNC_SKIPPED"
    } else {
        "SKIPPED"
    }
}

/// 对账结果是否应计入 `Out.errors`（CR-008：补数启动失败/删后未补必须计数）。
fn is_error_status(status: &str) -> bool {
    matches!(status, "ERROR" | "DELETE_DONE_RESYNC_FAILED")
}

/// 跑一轮对账。fix_* 同时为假时就是纯只读体检。
pub async fn run(state: &AppState, job_id: i64, inp: &In) -> anyhow::Result<Out> {
    let job =
        sqlx::query("SELECT id, source_conn_id, target_conn_id, target_db FROM job WHERE id = ?")
            .bind(job_id)
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| anyhow::anyhow!("任务 {job_id} 不存在"))?;
    let target_db: String = job.get("target_db");
    let src = load_cfg(&state.db, job.get::<i64, _>("source_conn_id"))
        .await
        .map_err(|e| anyhow::anyhow!("源连接读取失败：{}", e.message))?;
    let dst = load_cfg(&state.db, job.get::<i64, _>("target_conn_id"))
        .await
        .map_err(|e| anyhow::anyhow!("目标连接读取失败：{}", e.message))?;

    let rows = sqlx::query(
        "SELECT id, source_schema, source_table, target_table, columns, all_columns, where_condition
           FROM job_table WHERE job_id = ? ORDER BY id",
    )
    .bind(job_id)
    .fetch_all(&state.db)
    .await?;

    // BE-02：写模式对账的“运行中检查”查共享 DB（RUNNING + PENDING），不再只看本进程
    // 内存标记——拆分部署下同步跑在 executor，control 的 state.running 恒为空。
    // 有活动运行时整轮只读跳过（0 DELETE / 0 补数），避免边同步边删行。
    if !inp.dry_run && (inp.fix_extra || inp.fix_missing) {
        if let Some((rid, st)) = active_run_for_job(state, job_id).await? {
            let mut out = Out {
                job_id,
                dry_run: inp.dry_run,
                tables: Vec::new(),
                deleted: 0,
                resynced: 0,
                errors: 0,
            };
            for r in &rows {
                let jt: i64 = r.get("id");
                if !inp.tables.is_empty() && !inp.tables.contains(&jt) {
                    continue;
                }
                let tgt: String = r.get("target_table");
                let mut t = TableOut::blank(jt, &tgt);
                t.status = "SKIPPED".into();
                t.note = format!(
                    "任务已有活动运行（run #{rid} {st}），写模式对账跳过（不在同步/排队期间删行或补数）"
                );
                save(state, job_id, &t).await?;
                out.tables.push(t);
            }
            return Ok(out);
        }
    }

    let mut out = Out {
        job_id,
        dry_run: inp.dry_run,
        tables: Vec::new(),
        deleted: 0,
        resynced: 0,
        errors: 0,
    };
    for r in &rows {
        let jt: i64 = r.get("id");
        if !inp.tables.is_empty() && !inp.tables.contains(&jt) {
            continue;
        }
        let tgt: String = r.get("target_table");
        let one = one_table(state, job_id, &src, &dst, &target_db, r, inp).await;
        let t = match one {
            Ok(t) => t,
            Err(e) => {
                // 计数统一交给下面的 status == ERROR 分支：在这里也加一次，
                // 一张失败表会被统计两遍（演练报告上看着像坏了两张）。
                let mut t = TableOut::blank(jt, &tgt);
                t.status = "ERROR".into();
                t.note = format!("{e:#}");
                t
            }
        };
        out.deleted += t.deleted;
        if t.resync_run > 0 {
            out.resynced += 1;
        }
        if is_error_status(&t.status) {
            out.errors += 1;
        }
        save(state, job_id, &t).await?;
        if t.resync_run > 0 {
            spawn_resync_tracker(state.clone(), job_id, t.job_table_id, t.resync_run);
        }
        out.tables.push(t);
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
async fn one_table(
    state: &AppState,
    job_id: i64,
    src: &ConnCfg,
    dst: &ConnCfg,
    target_db: &str,
    r: &sqlx::sqlite::SqliteRow,
    inp: &In,
) -> anyhow::Result<TableOut> {
    let jt: i64 = r.get("id");
    let schema: String = r.get("source_schema");
    let table: String = r.get("source_table");
    let tgt: String = r.get("target_table");
    let all_columns: i64 = r.get("all_columns");
    let mut out = TableOut::blank(jt, &tgt);

    let mapped: Vec<MappedColumn> = serde_json::from_str(
        r.get::<Option<String>, _>("columns")
            .as_deref()
            .unwrap_or("[]"),
    )
    .unwrap_or_default();

    let keys = meta::primary_key(src, &schema, &table).await?;
    if keys.is_empty() {
        out.status = "SKIPPED".into();
        out.note =
            "源表没有主键：无法做键级对账，这类表只能靠行数或业务对账（见预检测 PC104）".into();
        return Ok(out);
    }

    // DUPLICATE KEY 的目标表里同一个键可以有多行。按「键」删会把同键的多行一起带走，
    // 和源端一行对不上——语义不一致时宁可不做，让 PC108 提示去建 UNIQUE/AGGREGATE 表。
    let (tgt_exists, model) = crate::engine::precheck::target_model(dst, target_db, &tgt)
        .await
        .unwrap_or((false, None));
    if tgt_exists && model.as_deref() == Some("duplicate") {
        out.status = "SKIPPED".into();
        out.note = format!(
            "目标表 {target_db}.{tgt} 是 DUPLICATE KEY 模型：同键多行，按主键删会误伤，\
             跳过键级对账（需要的话把目标表改成 UNIQUE/AGGREGATE 模型再对账）"
        );
        return Ok(out);
    }

    // 目标端键名：全字段同步时同名，列映射时按映射改名。
    let mut map: Vec<KeyPair> = if all_columns != 0 || mapped.is_empty() {
        keys.iter()
            .map(|k| KeyPair {
                src: k.clone(),
                dst: k.clone(),
            })
            .collect()
    } else {
        mapped
            .iter()
            .map(|m| KeyPair {
                src: m.src.clone(),
                dst: m.dst.clone(),
            })
            .collect()
    };
    let key_pairs: Vec<KeyPair> = keys
        .iter()
        .map(|k| {
            let d = map
                .iter()
                .find(|p| p.src.eq_ignore_ascii_case(k))
                .map(|p| p.dst.clone())
                .unwrap_or_else(|| k.clone());
            KeyPair {
                src: k.clone(),
                dst: d,
            }
        })
        .collect();
    if key_pairs.iter().all(|p| p.src.eq_ignore_ascii_case(&p.dst)) && map.is_empty() {
        map = key_pairs.clone();
    }

    // WHERE 里带 :name / $ts$ 的，后台对账没有那次运行的参数，展开不了。
    // 硬套一个默认值去比对，比出来的差集会直接拿去删数据——所以这里必须停。
    let raw: Option<String> = r.get("where_condition");
    let filter = match raw.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some(w) => match crate::engine::params::render_at_lenient(
            w,
            &crate::engine::params::Params::new(),
            chrono::Local::now(),
        ) {
            Ok(s) => Some(s),
            Err(e) => {
                out.status = "SKIPPED".into();
                out.note = format!(
                    "WHERE 含运行时参数（:name / $ts$ 之类），后台对账无法展开：用同一参数手工跑一次同步后再对账。原始条件：{w}（{e:#}）"
                );
                return Ok(out);
            }
        },
    };

    let spec = TableSpec {
        source_schema: schema,
        source_table: table,
        target_table: tgt.clone(),
        filter,
        map,
        keys: key_pairs.clone(),
    };
    let d = compare::diff_keys(src, dst, target_db, &spec, inp.max_keys).await;
    out.src_rows = d.src_rows;
    out.dst_rows = d.dst_rows;
    out.missing = d.missing.len() as i64;
    out.extra = d.extra.len() as i64;
    out.sample_extra = d.extra.iter().take(20).map(|r| r.join(" | ")).collect();

    if d.truncated {
        out.status = "TRUNCATED".into();
        out.note = d.note;
        return Ok(out);
    }
    if d.missing.is_empty() && d.extra.is_empty() {
        out.status = "OK".into();
        return Ok(out);
    }
    out.status = "DIFF".into();

    // ── P0：目标端多出来的行，按主键精确删。
    if inp.fix_extra && !d.extra.is_empty() {
        if inp.dry_run {
            out.note = format!("演练：本可删除 {} 行", d.extra.len());
        } else {
            // CR-003：比对可能耗时数十秒；紧邻 DELETE 之前复查共享 DB 的活动运行，
            // 关闭“入口检查后、比对期间 cron/手动/链式/回填入队”的 TOCTOU 窗口。
            match active_run_for_job(state, job_id).await {
                Ok(None) => {
                    let dst_keys: Vec<String> = key_pairs.iter().map(|k| k.dst.clone()).collect();
                    let (del, errs) =
                        delete_keys(dst, target_db, &tgt, &dst_keys, &d.extra, inp.batch).await;
                    out.deleted = del as i64;
                    if !errs.is_empty() {
                        out.note = format!("已删 {del} 行，{} 批失败：{}", errs.len(), errs[0]);
                    } else {
                        out.status = "FIXED".into();
                    }
                }
                Ok(Some((rid, st))) => {
                    out.status = "SKIPPED".into();
                    out.note = format!(
                        "{}；对账比对后检测到活动运行（run #{rid} {st}），已取消删除与补数（0 条 DELETE）",
                        out.note
                    );
                    return Ok(out);
                }
                Err(e) => {
                    out.status = "ERROR".into();
                    out.note = format!("检查活动运行失败，fail-closed 不删除: {e:#}");
                    return Ok(out);
                }
            }
        }
    }

    // ── P2：目标端缺的行，让原本的任务只重灌这张表。
    // 走 runner 而不是自己拼 SQL：切片窗口、列映射、字符集、stream load 参数都复用同一套，
    // 两套写数逻辑迟早对不上。
    if inp.fix_missing && !d.missing.is_empty() {
        if inp.dry_run {
            let n = out.note.is_empty();
            out.note.push_str(if n { "演练：" } else { "；演练：" });
            out.note
                .push_str(&format!("本可补数 {} 行", d.missing.len()));
        } else {
            // CR-003：补数入队前同样复查活动运行，避免与刚入队/刚启动的同步撞车。
            match active_run_for_job(state, job_id).await {
                Ok(None) => {
                    match crate::engine::remote::start_sync(
                        state,
                        job_id,
                        "reconcile",
                        Some(vec![jt]),
                        None,
                    )
                    .await
                    {
                        Ok(run_id) => {
                            out.resync_run = run_id;
                            // BE-10：入队成功只代表 QUEUED，真正补数由 executor 异步执行；
                            // 终态由 spawn_resync_tracker 后台回填 reconcile_log。
                            out.status = if out.deleted > 0 {
                                "RESYNC_QUEUED".into()
                            } else {
                                "QUEUED".into()
                            };
                        }
                        Err(e) => {
                            // CR-008：已删行后补数启动失败（job_active 竞态/executor 不可达）
                            // 不能继续报 FIXED；降级为失败状态并计入 errors。
                            out.status = resync_failure_status(out.deleted).into();
                            out.note = format!("{}补数启动失败（未补数）：{e:#}", out.note);
                        }
                    }
                }
                Ok(Some((rid, st))) => {
                    out.status = resync_skipped_status(out.deleted).into();
                    out.note = format!(
                        "{}；补数入队前检测到活动运行（run #{rid} {st}），本次未补数",
                        out.note
                    );
                }
                Err(e) => {
                    out.status = resync_failure_status(out.deleted).into();
                    out.note = format!("{}检查活动运行失败（未补数）: {e:#}", out.note);
                }
            }
        }
    }
    Ok(out)
}

/// 按主键删行。单列键走 IN，多列键走 OR 拼接；整批失败时降级成逐行删，
/// 这样某一行的非法值不会把整批都带下去。
async fn delete_keys(
    dst: &ConnCfg,
    db: &str,
    table: &str,
    keys: &[String],
    rows: &[Vec<String>],
    batch: usize,
) -> (usize, Vec<String>) {
    let mut done = 0usize;
    let mut errs: Vec<String> = Vec::new();
    if keys.is_empty() {
        return (0, vec!["没有主键，拒绝删除".into()]);
    }
    let q = crate::ddl::quote_ident;
    for chunk in rows.chunks(batch.max(1)) {
        let single = keys.len() == 1;
        let stmt = if single {
            let vals: Vec<String> = chunk
                .iter()
                .filter_map(|r| r.first())
                .map(|v| lit(v))
                .collect();
            format!(
                "DELETE FROM {}.{} WHERE {} IN ({})",
                q(db),
                q(table),
                q(&keys[0]),
                vals.join(",")
            )
        } else {
            let ors: Vec<String> = chunk
                .iter()
                .map(|r| {
                    let cond: Vec<String> = keys
                        .iter()
                        .zip(r.iter())
                        .map(|(k, v)| format!("{} = {}", q(k), lit(v)))
                        .collect();
                    format!("({})", cond.join(" AND "))
                })
                .collect();
            format!(
                "DELETE FROM {}.{} WHERE {}",
                q(db),
                q(table),
                ors.join(" OR ")
            )
        };
        if stmt.len() > 1_000_000 {
            errs.push(format!(
                "单批 DELETE 语句 {:.1} MB 超过 1 MB，调小 batch",
                stmt.len() as f64 / 1_048_576.0
            ));
            continue;
        }
        match meta::mysql::exec(dst, &stmt).await {
            Ok(()) => done += chunk.len(),
            Err(e) => {
                if single {
                    errs.push(format!("{e:#}"));
                    continue;
                }
                for r in chunk {
                    let cond: Vec<String> = keys
                        .iter()
                        .zip(r.iter())
                        .map(|(k, v)| format!("{} = {}", q(k), lit(v)))
                        .collect();
                    let one = format!(
                        "DELETE FROM {}.{} WHERE {}",
                        q(db),
                        q(table),
                        cond.join(" AND ")
                    );
                    match meta::mysql::exec(dst, &one).await {
                        Ok(()) => done += 1,
                        Err(e2) => errs.push(format!("{e2:#}")),
                    }
                }
            }
        }
    }
    (done, errs)
}

/// 字符串字面量。反斜杠按 MySQL/Doris 默认转义，单引号按 SQL 标准翻倍。
/// 键值经过 compare::norm（去尾空格、小数去尾零），CHAR/DECIMAL 键的比较语义不受影响。
fn lit(v: &str) -> String {
    format!("'{}'", v.replace('\\', "\\\\").replace('\'', "''"))
}

async fn save(state: &AppState, job_id: i64, t: &TableOut) -> anyhow::Result<()> {
    sqlx::query(
        "INSERT INTO reconcile_log
           (job_id, job_table_id, target_table, ts, checked_at, src_rows, dst_rows,
            missing, extra, deleted, resync_run, status, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(job_id)
    .bind(t.job_table_id)
    .bind(&t.target_table)
    .bind(chrono::Local::now().timestamp())
    .bind(crate::db::now())
    .bind(t.src_rows)
    .bind(t.dst_rows)
    .bind(t.missing)
    .bind(t.extra)
    .bind(t.deleted)
    .bind(t.resync_run)
    .bind(&t.status)
    .bind(&t.note)
    .execute(&state.db)
    .await?;
    Ok(())
}

/// BE-10：补数只是入队（QUEUED / RESYNC_QUEUED），不应当成已修复。后台等 run 走到
/// 终态后把 reconcile_log 的状态/备注回填成 RESYNC_SUCCEEDED / RESYNC_FAILED 等，
/// 这样对账记录不会长期显示“已修好”而实际失败。最多跟踪 6 小时。
fn spawn_resync_tracker(state: AppState, job_id: i64, job_table_id: i64, run_id: i64) {
    tokio::spawn(async move {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(6 * 3600);
        loop {
            let st: Option<String> = sqlx::query_scalar("SELECT status FROM run WHERE id = ?")
                .bind(run_id)
                .fetch_optional(&state.db)
                .await
                .ok()
                .flatten();
            let terminal = match st.as_deref() {
                Some("SUCCEEDED") | Some("FAILED") | Some("STOPPED") | Some("CANCELED") => {
                    Some(st.unwrap_or_default())
                }
                _ if std::time::Instant::now() >= deadline => None,
                _ => {
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                    continue;
                }
            };
            let (new_status, suffix) = match terminal.as_deref() {
                Some("SUCCEEDED") => (
                    "RESYNC_SUCCEEDED",
                    format!("补数 run #{run_id} 已完成（SUCCEEDED）"),
                ),
                Some("FAILED") => (
                    "RESYNC_FAILED",
                    format!("补数 run #{run_id} 失败（FAILED），详见运行详情"),
                ),
                Some("STOPPED") | Some("CANCELED") => (
                    "RESYNC_STOPPED",
                    format!("补数 run #{run_id} 被停止（STOPPED/CANCELED），补数未完成"),
                ),
                Some(other) => ("RESYNC_QUEUED", format!("补数 run #{run_id} 终态：{other}")),
                None => (
                    "RESYNC_QUEUED",
                    format!("补数 run #{run_id} 6 小时内未到终态，请人工确认"),
                ),
            };
            let _ = sqlx::query(
                "UPDATE reconcile_log SET status = ?, \
                 note = CASE WHEN COALESCE(note,'')='' THEN ? ELSE note || '；' || ? END \
                 WHERE resync_run = ? AND job_id = ? AND job_table_id = ?",
            )
            .bind(new_status)
            .bind(&suffix)
            .bind(&suffix)
            .bind(run_id)
            .bind(job_id)
            .bind(job_table_id)
            .execute(&state.db)
            .await;
            return;
        }
    });
}

/// 自动订正：给配了 reconcile_after=1 的启用任务各跑一轮「删多 + 补缺」。
///
/// 由调度器的维护循环按 DATA2X_RECONCILE_HOURS 周期触发，默认 0 小时 = 关闭。
/// 默认关闭是故意的：这个动作会 DELETE 目标行，必须由人显式打开。
pub async fn sweep(state: &AppState) -> anyhow::Result<usize> {
    let jobs = sqlx::query("SELECT id FROM job WHERE enabled = 1 AND reconcile_after = 1")
        .fetch_all(&state.db)
        .await?;
    let mut n = 0usize;
    for r in &jobs {
        let id: i64 = r.get("id");
        // 正在跑的任务不动它：边同步边删行，结果谁也解释不清。
        // BE-02：查共享 DB 的活动运行（RUNNING/PENDING），拆分部署下同步在 executor。
        let active: Option<i64> = match sqlx::query_scalar(
            "SELECT id FROM run WHERE job_id = ? AND status IN ('RUNNING','PENDING') ORDER BY id LIMIT 1",
        )
        .bind(id)
        .fetch_optional(&state.db)
        .await
        {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!("任务 {id} 自动订正检查活动运行失败（fail-closed 跳过）: {e:#}");
                continue;
            }
        };
        if active.is_some() || state.running.lock().await.contains(&id) {
            continue;
        }
        let inp = In {
            fix_extra: true,
            fix_missing: true,
            dry_run: false,
            ..In::default()
        };
        match run(state, id, &inp).await {
            Ok(o) => {
                if o.deleted > 0 || o.resynced > 0 {
                    tracing::info!(
                        "任务 {id} 自动订正：删 {} 行，补 {} 张表",
                        o.deleted,
                        o.resynced
                    );
                }
                n += 1;
            }
            Err(e) => tracing::warn!("任务 {id} 自动订正失败: {e:#}"),
        }
    }
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lit_escapes_quote_and_backslash() {
        assert_eq!(lit("a'b"), "'a''b'");
        assert_eq!(lit(r"a\b"), r"'a\\b'");
    }

    #[test]
    fn default_is_dry_run() {
        let i = In::default();
        assert!(i.dry_run, "默认必须是演练，不能一调就删数据");
        assert!(!i.fix_extra && !i.fix_missing);
        assert_eq!(i.batch, 500);
    }

    /// 接口层收 JSON，走的是 serde 的字段级默认值，不是 In::default()。
    /// 曾经因为照抄 #[serde(default)] 让 `{}` 变成「非演练」——这个测试专门守这条。
    #[test]
    fn json_without_dry_run_still_drills() {
        let empty: In = serde_json::from_str("{}").unwrap();
        assert!(empty.dry_run, "空 body 必须是演练");
        let fix: In = serde_json::from_str(r#"{"fix_extra":true}"#).unwrap();
        assert!(
            fix.dry_run,
            "只开 fix_extra 也还是演练，想真删必须显式 dry_run=false"
        );
        assert!(fix.fix_extra);
        let real: In = serde_json::from_str(r#"{"dry_run":false,"fix_extra":true}"#).unwrap();
        assert!(!real.dry_run, "显式关掉演练要能生效");
    }

    /// CR-008：补数启动失败/删后未补的状态绝不能仍是 FIXED，且要计入 errors。
    #[test]
    fn cr008_resync_failures_are_error_states_never_fixed() {
        assert_eq!(resync_failure_status(0), "ERROR");
        assert_eq!(resync_failure_status(37), "DELETE_DONE_RESYNC_FAILED");
        assert!(is_error_status(&resync_failure_status(0)));
        assert!(is_error_status(&resync_failure_status(37)));
        assert!(!is_error_status("FIXED"));
        assert!(!is_error_status("QUEUED"));
        assert!(!is_error_status("RESYNC_QUEUED"));
        assert_eq!(resync_skipped_status(0), "SKIPPED");
        assert_eq!(resync_skipped_status(5), "DELETE_DONE_RESYNC_SKIPPED");
        assert!(!is_error_status("DELETE_DONE_RESYNC_SKIPPED"));
        assert_ne!(resync_failure_status(5), "FIXED");
        assert_ne!(resync_skipped_status(5), "FIXED");
    }

    #[cfg(all(feature = "svc_executor", feature = "svc_dataapi"))]
    fn cr_state(db: sqlx::SqlitePool) -> AppState {
        use crate::state::Settings;
        use std::sync::Arc;
        AppState {
            db,
            st: crate::engine::seatunnel::StClient::new("http://127.0.0.1:1".to_string()),
            native: Arc::new(crate::engine::native::Hub::new()),
            running: Default::default(),
            sem: Arc::new(tokio::sync::Semaphore::new(1)),
            gate: Arc::new(crate::engine::resource::Gate::new()),
            limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
            cfg: Arc::new(Settings {
                engine: "native".into(),
                st_url: "http://127.0.0.1:1".into(),
                work_dir: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../../../data/_testtmp/be-queue-tests")
                    .join("work")
                    .to_string_lossy()
                    .to_string(),
                retries: 0,
                poll_ms: 50,
                webhook: None,
                webhook_kind: "dingtalk".into(),
                webhook_on: "fail".into(),
                max_runs: 1,
                role: "control".into(),
                internal_token: "test-token-0123456789abcdef0123456789abcdef".into(),
                executor_url: None,
                notify_url: None,
                deps: vec![],
                auth_on: false,
                session_hours: 1,
            }),
        }
    }

    /// CR-003：入口检查时无活动运行，但“比对期间”同一 job 新入队 PENDING 后，
    /// 紧邻破坏性操作前调用同一复查函数必须能检出并让写模式对账 0 DELETE / SKIPPED。
    #[cfg(all(feature = "svc_executor", feature = "svc_dataapi"))]
    #[tokio::test]
    async fn cr003_active_run_appearing_during_compare_is_detected_before_delete() {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../data/_testtmp/be-queue-tests");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join(format!("reconcile-cr003-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let db = crate::db::open(path.to_str().unwrap()).await.unwrap();
        let ts = crate::db::now();
        for (id, name, kind, host, port, database) in [
            (1i64, "src-rc", "hana", "127.0.0.1", 1i64, "T"),
            (2i64, "dst-rc", "doris", "192.0.2.1", 3306i64, "ODS"),
        ] {
            sqlx::query(
                "INSERT INTO conn (id, name, kind, host, port, database, username, password, created_at, updated_at) \
                 VALUES (?,?,?,?,?,?, 'u', '', ?, ?)",
            )
            .bind(id)
            .bind(name)
            .bind(kind)
            .bind(host)
            .bind(port)
            .bind(database)
            .bind(&ts)
            .bind(&ts)
            .execute(&db)
            .await
            .unwrap();
        }
        let job: i64 = sqlx::query_scalar(
            "INSERT INTO job (name, source_conn_id, target_conn_id, target_db, created_at, updated_at) \
             VALUES ('j-reconcile-cr003', 1, 2, 'ODS', ?, ?) RETURNING id",
        )
        .bind(&ts)
        .bind(&ts)
        .fetch_one(&db)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO job_table (job_id, source_schema, source_table, target_table, load_mode, created_at, updated_at) \
             VALUES (?, 'S', 'T', 'TT', 'full', ?, ?)",
        )
        .bind(job)
        .bind(&ts)
        .bind(&ts)
        .execute(&db)
        .await
        .unwrap();
        let state = cr_state(db.clone());

        // 入口检查时没有活动运行。
        assert!(active_run_for_job(&state, job).await.unwrap().is_none());
        // 模拟 compare::diff_keys 挂起期间 cron/手动/链式入队了 PENDING run。
        let pending: i64 = sqlx::query_scalar(
            "INSERT INTO run (job_id, trigger, status, total_tables, started_at, queued_at) \
             VALUES (?, 'cron', 'PENDING', 1, ?, ?) RETURNING id",
        )
        .bind(job)
        .bind(&ts)
        .bind(&ts)
        .fetch_one(&db)
        .await
        .unwrap();
        let found = active_run_for_job(&state, job).await.unwrap();
        assert_eq!(
            found,
            Some((pending, "PENDING".to_string())),
            "紧邻 DELETE 前的复查必须发现新入队的活动运行"
        );

        // 写模式对账（入口即命中）→ 整轮 SKIPPED、0 DELETE、0 errors、0 补数。
        let inp = In {
            fix_extra: true,
            fix_missing: true,
            dry_run: false,
            ..In::default()
        };
        let out = run(&state, job, &inp).await.expect("对账应正常返回");
        assert_eq!(out.deleted, 0, "有活动运行时不得删除任何行");
        assert_eq!(out.resynced, 0);
        assert_eq!(out.errors, 0);
        assert_eq!(out.tables.len(), 1);
        assert_eq!(out.tables[0].status, "SKIPPED");
        assert!(
            out.tables[0].note.contains("活动运行"),
            "{}",
            out.tables[0].note
        );
        let log_status: String = sqlx::query_scalar(
            "SELECT status FROM reconcile_log WHERE job_id = ? ORDER BY id DESC LIMIT 1",
        )
        .bind(job)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(log_status, "SKIPPED");
        let _ = std::fs::remove_file(&path);
    }
}
