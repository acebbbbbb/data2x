use crate::api::connections::load_cfg;
use crate::db::{event, now};
use crate::engine::conf::{self, MappedColumn, RenderInput};
use crate::engine::seatunnel::JobState;
use crate::state::AppState;
use anyhow::{anyhow, bail};
use serde_json::json;
use sqlx::Row;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

struct Item {
    run_table_id: i64,
    job_table_id: i64,
    target: String,
    st_job_id: Option<String>,
    /// 原生引擎的任务 key（= run_table.id）
    native_key: Option<i64>,
    status: String,
    attempt: u32,
    /// 切片/过滤条件下源端行数不可比，就不做校验
    verifiable: bool,
}

/// 停止/失锁时等待底层原生线程退出的上限（秒）。默认 30，可用
/// `DATA2X_STOP_WAIT_SECS` 覆盖（测试用短等待）。
fn stop_wait_secs() -> u64 {
    std::env::var("DATA2X_STOP_WAIT_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(30)
        .clamp(0, 3600)
}

/// 等这些原生句柄真正 done（有界等待）。返回 `true` = 全部已确认退出。
async fn wait_native_done(state: &AppState, keys: &[i64], max_wait: Duration) -> bool {
    let deadline = std::time::Instant::now() + max_wait;
    loop {
        let mut all_done = true;
        for key in keys {
            if let Some(handle) = state.native.get(*key).await {
                if !handle.status().0 {
                    all_done = false;
                    break;
                }
            }
        }
        if all_done {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Lease loss / user stop: cancel native readers/uploaders (and SeaTunnel jobs)
/// and wait (bounded) until the underlying threads actually finish. Returns
/// `true` only when every native handle is confirmed done. SeaTunnel has no
/// local cancel, so ask its API to stop as well (best effort).
async fn abort_orphan_work(state: &AppState, items: &[Item]) -> bool {
    let native_keys: Vec<i64> = items
        .iter()
        .filter(|it| it.status == "RUNNING")
        .filter_map(|it| it.native_key)
        .collect();
    for key in &native_keys {
        state.native.cancel(*key).await;
    }
    for sid in items
        .iter()
        .filter(|it| it.status == "RUNNING")
        .filter_map(|it| it.st_job_id.as_deref())
    {
        let _ = state.st.stop(sid).await;
    }
    wait_native_done(state, &native_keys, Duration::from_secs(stop_wait_secs())).await
}

/// execute 收到用户停止指令、已下发 cancel，但有限等待内仍有原生线程未退出。
/// 外层必须继续持有 gate / resource_lease / 并发 permit / running 标记，直到句柄
/// 真正 done 才释放并派发下一任务（BE-01）。
#[derive(Debug)]
struct StopUnconfirmed {
    keys: Vec<i64>,
}

impl std::fmt::Display for StopUnconfirmed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "停止指令已下发，但底层原生线程尚未退出（等待的句柄：{:?}）",
            self.keys
        )
    }
}

impl std::error::Error for StopUnconfirmed {}

type TableRow = (
    i64,
    String,
    String,
    String,
    Vec<MappedColumn>,
    bool,
    bool,
    Option<String>,
    String,
    Option<String>,
    i64,
    bool,
    Option<String>,
    Option<String>,
    Option<String>,
    Vec<crate::engine::conf::ExtraCol>,
);

/// 解析 JSON 字段（BE-08 fail-closed）。
///
/// 只有 SQL `NULL`（或历史遗留的空串）表示「未配置」；**非空但非法**的 JSON 一律报错，
/// 绝不静默降级成「全表 / 全列 / 无派生列」——那会把只刷一张表/只同步部分列的任务
/// 放大成整任务全量同步。
fn parse_json_field<T: serde::de::DeserializeOwned>(
    raw: Option<String>,
    target: &str,
    field: &str,
) -> Result<Option<T>, String> {
    match raw {
        None => Ok(None),
        Some(s) if s.trim().is_empty() => Ok(None),
        Some(s) => match serde_json::from_str::<T>(&s) {
            Ok(v) => Ok(Some(v)),
            Err(e) => Err(format!(
                "目标表 {target} 的字段 {field} 不是合法 JSON（{e}），已拒绝本次同步（不会降级为全表/全列）"
            )),
        },
    }
}

fn table_of(r: &sqlx::sqlite::SqliteRow) -> Result<TableRow, String> {
    let target: String = r.get("target_table");
    let cols: Vec<MappedColumn> = parse_json_field::<Vec<MappedColumn>>(
        r.get::<Option<String>, _>("columns"),
        &target,
        "columns",
    )?
    .unwrap_or_default();
    let extra: Vec<crate::engine::conf::ExtraCol> =
        parse_json_field::<Vec<crate::engine::conf::ExtraCol>>(
            r.get::<Option<String>, _>("extra_cols"),
            &target,
            "extra_cols",
        )?
        .unwrap_or_default();
    Ok((
        r.get("id"),
        r.get("source_schema"),
        r.get("source_table"),
        target,
        cols,
        r.get::<Option<bool>, _>("all_columns").unwrap_or(false),
        r.get::<Option<i64>, _>("create_table").unwrap_or(1) != 0,
        r.get("where_condition"),
        r.get("load_mode"),
        r.get("slice_column"),
        r.get("slice_days"),
        r.get::<Option<i64>, _>("delete_before").unwrap_or(0) != 0,
        r.get::<Option<String>, _>("link_table"),
        r.get::<Option<String>, _>("link_col"),
        r.get::<Option<String>, _>("link_self"),
        extra,
    ))
}

/// HANA 的标识符加双引号（内部双引号翻倍）
fn hq(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

/// 把「关联同步」拼成一句 WHERE：
/// `本表键 IN (SELECT 主表键 FROM 主表 WHERE 主表这次的条件)`。
///
/// 为什么不把主表的键值取回内存再 IN 进去：Doris 的 IN 最多 1 024 个元素，
/// HANA 塞几千个字面量会报 `cannot use parameter variable`；用子查询则完全不受
/// 批量大小限制，两张表在源端自己就对齐了。
/// 预渲染结果：表名（大写）→（源 schema、目标表名、渲染后的 WHERE）。
/// 目标表名也要记住：删除语句在 Doris 上跑，关联子查询必须引用目标侧主表。
type RenderedWhere =
    std::collections::HashMap<String, (String, String, Result<Option<String>, String>)>;

fn compose_link(
    self_col: &str,
    parent_schema: &str,
    parent_table: &str,
    parent_col: &str,
    parent_where: Option<&str>,
    own_where: Option<&str>,
) -> String {
    let pw = parent_where
        .map(|w| w.trim())
        .filter(|w| !w.is_empty())
        .unwrap_or("1 = 1");
    let sub = format!(
        "{} IN (SELECT {} FROM {}.{} WHERE {})",
        hq(self_col),
        hq(parent_col),
        hq(parent_schema),
        hq(parent_table),
        pw
    );
    match own_where.map(|w| w.trim()).filter(|w| !w.is_empty()) {
        Some(w) => format!("({sub}) AND ({w})"),
        None => sub,
    }
}

/// 一张表在「还没开始搬数据」的阶段就失败（WHERE 渲染不出来、关联配置不对）：
/// 记一条 FAILED 的 run_table + 一条事件，然后由调用方 continue。
async fn fail_table(
    db: &sqlx::SqlitePool,
    run_id: i64,
    jtid: i64,
    target: &str,
    msg: &str,
) -> anyhow::Result<()> {
    sqlx::query(
        "INSERT INTO run_table (run_id, job_table_id, target_table, status, message, started_at, finished_at) \
         VALUES (?,?,?,?,?,?,?)",
    )
    .bind(run_id)
    .bind(jtid)
    .bind(target)
    .bind("FAILED")
    .bind(msg)
    .bind(now())
    .bind(now())
    .execute(db)
    .await?;
    event(db, run_id, "error", Some(target), msg).await;
    Ok(())
}

pub async fn start(state: AppState, job_id: i64, trigger: &str) -> anyhow::Result<i64> {
    // 配了执行器地址就走 HTTP（拆服务后控制面的定时器只负责「决定要跑」）。
    crate::engine::remote::start_sync(&state, job_id, trigger, None, None).await
}

/// tables: Some(job_table.id 列表) 时只跑这几张表（用于失败单表重跑）
/// params: WHERE 里的 :name 占位符取值（按单号同步时由变更队列注入）
pub async fn start_with(
    state: AppState,
    job_id: i64,
    trigger: &str,
    tables: Option<Vec<i64>>,
    params: Option<crate::engine::params::Params>,
) -> anyhow::Result<i64> {
    start_with_priority(
        state,
        job_id,
        trigger,
        tables,
        params,
        crate::engine::queue::PRIO_NORMAL,
    )
    .await
}

static DISPATCH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// 入队后非阻塞唤醒派发循环（BE-05：HTTP handler 不再内联跑完整 dispatch）。
static DISPATCH_NOTIFY: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// 本进程是否有资格真正执行同步（抢租约 / `launch_run`）。
///
/// 拆分部署里 control / notify / dataapi / modeling 只负责入队并通知 executor；
/// 配了 `executor_url` 的进程也不在本地执行（否则 control 会把全局 PENDING 抢到
/// 自己的容器里跑，BE-02）。单体 `all` 与 `executor`（无 executor_url）返回 true。
pub fn local_execution_allowed(state: &AppState) -> bool {
    crate::engine::lease::is_reclaim_role(&state.cfg.role) && state.cfg.executor_url.is_none()
}

/// 非阻塞唤醒派发器：本地可执行就 notify 后台循环；否则通知远端 executor。
pub async fn wake_dispatch(state: &AppState) {
    if local_execution_allowed(state) {
        DISPATCH_NOTIFY.notify_one();
        return;
    }
    if state.cfg.executor_url.is_some() {
        if let Err(e) = crate::engine::remote::wake_executor(state).await {
            tracing::debug!("唤醒执行器失败（执行器后台轮询会兜底）：{e:#}");
        }
    }
}

/// 派发器等待：被唤醒或最多 1 秒轮询一次。
async fn wait_for_dispatch_tick() {
    let sleep = tokio::time::sleep(Duration::from_secs(1));
    tokio::select! {
        _ = DISPATCH_NOTIFY.notified() => {}
        _ = sleep => {}
    }
}

/// 入队结果：新建 PENDING，或撞上已有活动运行。
enum EnqueueOutcome {
    Created(i64),
    Active { run_id: i64, status: String },
}

/// 跨进程原子入队（BE-03 / BE-06）：`查 active + 统计表数 + INSERT` 全部放在同一个
/// `BEGIN IMMEDIATE` 写事务里，由 SQLite 的跨进程写锁串行化；不再依赖只覆盖本进程的
/// `ENQUEUE_LOCK`。撞到活动运行时**不修改原 run 的任何字段**，返回结构化冲突。
async fn enqueue_pending_run(
    state: &AppState,
    job_id: i64,
    trigger: &str,
    tables: Option<&[i64]>,
    params: Option<&crate::engine::params::Params>,
    priority: i64,
) -> anyhow::Result<EnqueueOutcome> {
    let tables_json = tables
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| anyhow!("序列化本次表清单失败: {e}"))?;
    let mut conn = state.db.acquire().await?;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *conn)
        .await
        .map_err(|e| anyhow!("无法取得入队写锁（{e}）"))?;
    let result: anyhow::Result<EnqueueOutcome> = async {
        // 同一任务已有未结束的运行（RUNNING/PENDING）→ 本次触发返回结构化冲突。
        let active: Option<(i64, String)> = sqlx::query_as(
            "SELECT id, status FROM run WHERE job_id = ? AND status IN ('RUNNING','PENDING') ORDER BY id LIMIT 1",
        )
        .bind(job_id)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some((id, st)) = active {
            return Ok(EnqueueOutcome::Active {
                run_id: id,
                status: st,
            });
        }
        let total: i64 = match tables {
            Some(ids) => {
                let mut n = 0i64;
                for id in ids {
                    let c: i64 = sqlx::query_scalar(
                        "SELECT COUNT(*) FROM job_table WHERE id = ? AND job_id = ?",
                    )
                    .bind(id)
                    .bind(job_id)
                    .fetch_one(&mut *conn)
                    .await?;
                    n += c;
                }
                n
            }
            None => {
                sqlx::query_scalar("SELECT COUNT(*) FROM job_table WHERE job_id = ?")
                    .bind(job_id)
                    .fetch_one(&mut *conn)
                    .await?
            }
        };
        if total == 0 {
            bail!("没有可运行的表");
        }
        let ts = now();
        // BE-10：入队写 queued_at（并先把 started_at 也写成入队时刻以满足旧版 NOT NULL
        // 与旧读端），promote 为 RUNNING 时由 lease::acquire_and_start 覆盖成真实开始时间。
        let res = sqlx::query(
            "INSERT INTO run (job_id, trigger, status, total_tables, ok_tables, failed_tables, params, started_at, queued_at, priority, tables) \
             VALUES (?,?, 'PENDING', ?,0,0,?,?,?,?,?)",
        )
        .bind(job_id)
        .bind(trigger)
        .bind(total)
        .bind(params.map(crate::engine::params::to_json))
        .bind(&ts)
        .bind(&ts)
        .bind(priority)
        .bind(tables_json)
        .execute(&mut *conn)
        .await?;
        Ok(EnqueueOutcome::Created(res.last_insert_rowid()))
    }
    .await;
    match result {
        Ok(outcome) => {
            sqlx::query("COMMIT").execute(&mut *conn).await?;
            Ok(outcome)
        }
        Err(e) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Err(e)
        }
    }
}

/// 触发一次运行：资源被占时不再直接抛「排队中…本次跳过」，而是落一条
/// `run(status='PENDING')` 进持久化队列并返回 run_id；队列由 `dispatch_pending`
/// 按 `priority DESC, id ASC` 在资源空闲时派发。`priority >= PRIO_HIGH`（补数/刷新）
/// 在维护窗口内也优先放行。
pub async fn start_with_priority(
    state: AppState,
    job_id: i64,
    trigger: &str,
    tables: Option<Vec<i64>>,
    params: Option<crate::engine::params::Params>,
    priority: i64,
) -> anyhow::Result<i64> {
    // 预检：配置有 ERROR 就别进队列——排到前面再失败只会白占一个位置。
    if let Some(why) = crate::engine::precheck::gate(&state, job_id).await? {
        bail!("{why}");
    }
    let priority = priority.clamp(0, 1000);
    // 资源锁计算失败 fail-closed（真正抢锁在派发时按当时配置重算）
    match crate::engine::resource::keys_of(&state.db, job_id).await {
        Ok(k) if !k.is_empty() => {}
        Ok(_) => bail!("资源锁计算失败：任务没有可锁定资源，本次运行已取消（不启动）"),
        Err(e) => bail!("资源锁计算失败，本次运行已取消（不启动）：{e:#}"),
    }
    // 跨进程原子去重入队；撞到活动运行时不抬旧行优先级、不改旧行 tables/params（BE-03）。
    let run_id = match enqueue_pending_run(
        &state,
        job_id,
        trigger,
        tables.as_deref(),
        params.as_ref(),
        priority,
    )
    .await?
    {
        EnqueueOutcome::Created(id) => id,
        EnqueueOutcome::Active { run_id: id, status } => {
            return Err(crate::engine::queue::StartError::job_active(id, &status).into());
        }
    };
    event(
        &state.db,
        run_id,
        "info",
        None,
        &format!(
            "已进入资源队列（{}；触发方式：{}）",
            if priority >= crate::engine::queue::PRIO_HIGH {
                "维护/补数优先级"
            } else {
                "普通优先级"
            },
            trig_label(trigger)
        ),
    )
    .await;
    // 只入队 + 非阻塞唤醒后台派发循环（BE-05）：HTTP handler 不再内联同步跑完整
    // dispatch，避免执行器/锁忙时请求超时留下「幽灵 PENDING」。
    wake_dispatch(&state).await;
    Ok(run_id)
}

/// 后台派发器：boot 在 all/executor 角色拉起；每秒扫一次持久化队列，
/// 进程重启后 PENDING 的运行仍会继续被派发。
pub fn spawn_dispatcher(state: AppState) {
    if !local_execution_allowed(&state) {
        tracing::info!(
            "[{}] 非本地执行角色（或已配置 executor_url）：不启动队列派发器，只入队并通知执行器",
            state.cfg.role
        );
        return;
    }
    tokio::spawn(async move {
        loop {
            dispatch_pending(&state).await;
            wait_for_dispatch_tick().await;
        }
    });
}

async fn fail_queued(db: &sqlx::SqlitePool, run_id: i64, msg: &str) {
    let _ = sqlx::query(
        "UPDATE run SET status='FAILED', finished_at=?, message=? WHERE id=? AND status='PENDING'",
    )
    .bind(now())
    .bind(msg)
    .bind(run_id)
    .execute(db)
    .await;
    event(db, run_id, "error", None, msg).await;
}

/// 解析 `run.tables`（BE-08）：只有 SQL `NULL` 表示「整任务全表」；非空但非法的
/// JSON、空串、空数组都是损坏记录，必须 fail-closed 把该 run 标 FAILED，
/// 绝不能 `.ok()` 折成 `None`（那会把单表补数放大成全表覆盖）。
fn parse_run_tables(raw: Option<String>) -> Result<Option<Vec<i64>>, String> {
    match raw {
        None => Ok(None),
        Some(s) => {
            let t = s.trim();
            if t.is_empty() {
                return Err("run.tables 为空串（只有 SQL NULL 才表示全表），已拒绝执行".to_string());
            }
            let ids: Vec<i64> = serde_json::from_str(t).map_err(|e| {
                format!(
                    "run.tables 不是合法 JSON 数组（{e}），已拒绝执行（不会降级为全表）：{:.120}",
                    s
                )
            })?;
            if ids.is_empty() {
                return Err(
                    "run.tables 为空数组（只有 SQL NULL 才表示全表），已拒绝执行".to_string(),
                );
            }
            Ok(Some(ids))
        }
    }
}

/// 每页扫描的候选数（BE-05 keyset 分页，不再 LIMIT 50 后停止）。
const DISPATCH_PAGE: i64 = 200;

/// 派发队列：同进程用 DISPATCH_LOCK 串行；跨进程靠 resource_lease 原子抢占。
/// 维护窗口内只放行补数/刷新类运行，普通定时任务继续留在 PENDING。
///
/// BE-05：按 `priority DESC, id ASC` keyset 分页扫完整个 PENDING 队列，
/// 前 50 条被窗口拦截/资源忙跳过时仍会继续看后面的维护任务或空闲资源任务。
/// BE-02：非本地执行角色直接返回，不抢租约、不 launch_run。
pub async fn dispatch_pending(state: &AppState) {
    dispatch_pending_with(state, crate::engine::queue::reserved_window_active()).await;
}

/// 带显式维护窗口状态的派发（测试可用固定窗口；生产由 [`dispatch_pending`] 取当前时钟）。
pub(crate) async fn dispatch_pending_with(state: &AppState, reserved: bool) {
    if !local_execution_allowed(state) {
        return;
    }
    let _guard = DISPATCH_LOCK.lock().await;
    'outer: loop {
        let permit = match state.sem.clone().try_acquire_owned() {
            Ok(p) => p,
            Err(_) => break,
        };
        let mut cursor: Option<(i64, i64)> = None;
        loop {
            let fetched = match cursor {
                Some((prio, id)) => sqlx::query(
                    "SELECT r.id, r.job_id, r.priority, r.tables, r.trigger, COALESCE(j.name,'') AS job_name \
                     FROM run r LEFT JOIN job j ON j.id = r.job_id \
                     WHERE r.status = 'PENDING' \
                       AND NOT EXISTS (SELECT 1 FROM run x WHERE x.job_id = r.job_id AND x.status = 'RUNNING') \
                       AND (r.priority < ? OR (r.priority = ? AND r.id > ?)) \
                     ORDER BY r.priority DESC, r.id ASC LIMIT ?",
                )
                .bind(prio)
                .bind(prio)
                .bind(id)
                .bind(DISPATCH_PAGE)
                .fetch_all(&state.db)
                .await,
                None => sqlx::query(
                    "SELECT r.id, r.job_id, r.priority, r.tables, r.trigger, COALESCE(j.name,'') AS job_name \
                     FROM run r LEFT JOIN job j ON j.id = r.job_id \
                     WHERE r.status = 'PENDING' \
                       AND NOT EXISTS (SELECT 1 FROM run x WHERE x.job_id = r.job_id AND x.status = 'RUNNING') \
                     ORDER BY r.priority DESC, r.id ASC LIMIT ?",
                )
                .bind(DISPATCH_PAGE)
                .fetch_all(&state.db)
                .await,
            };
            let rows = match fetched {
                Ok(r) => r,
                Err(e) => {
                    tracing::warn!("读取资源队列失败: {e:#}");
                    break;
                }
            };
            let page_len = rows.len();
            if page_len == 0 {
                break;
            }
            let mut last: Option<(i64, i64)> = None;
            for r in rows {
                let run_id: i64 = r.get("id");
                let job_id: i64 = r.get("job_id");
                let priority: i64 = r.get("priority");
                let job_name: String = r.get("job_name");
                last = Some((priority, run_id));
                // 窗口内普通任务留在队列；继续扫描后面的维护任务/其它资源任务。
                if reserved && !crate::engine::queue::allowed_during_reserved(priority, &job_name) {
                    continue;
                }
                // BE-08：tables 损坏的 run 立即失败并写明原因，绝不降级为全表。
                let tables_vec = match parse_run_tables(r.get::<Option<String>, _>("tables")) {
                    Ok(t) => t,
                    Err(msg) => {
                        fail_queued(&state.db, run_id, &msg).await;
                        continue;
                    }
                };
                if state.running.lock().await.contains(&job_id) {
                    continue;
                }
                let keys = match crate::engine::resource::keys_of(&state.db, job_id).await {
                    Ok(k) if !k.is_empty() => k,
                    Ok(_) => {
                        fail_queued(
                            &state.db,
                            run_id,
                            "资源锁计算失败：任务没有可锁定资源，排队中取消",
                        )
                        .await;
                        continue;
                    }
                    Err(e) => {
                        fail_queued(
                            &state.db,
                            run_id,
                            &format!("资源锁计算失败，已从队列移除（不启动）：{e:#}"),
                        )
                        .await;
                        continue;
                    }
                };
                if keys.iter().any(|k| state.gate.holder(k).is_some()) {
                    continue;
                }
                let owner = crate::engine::lease::instance_id();
                let lease_ms = crate::engine::lease::run_lease_ms();
                let hb_ms = crate::engine::lease::heartbeat_ms();
                // 抢租约 + PENDING→RUNNING 必须在同一个事务里完成，避免中间态被 reaper
                // 当成孤儿租约删掉（acquire_resources 与状态更新分属两个事务会有这个窗口）。
                match crate::engine::lease::acquire_and_start(
                    &state.db, &keys, run_id, &owner, lease_ms,
                )
                .await
                {
                    Ok(crate::engine::lease::StartOutcome::Started) => {}
                    Ok(crate::engine::lease::StartOutcome::Busy { .. })
                    | Ok(crate::engine::lease::StartOutcome::NotPending) => continue,
                    Err(e) => {
                        tracing::warn!("run #{run_id} 抢占资源租约并启动失败，留在队列: {e:#}");
                        continue;
                    }
                }
                let mut held: Vec<crate::engine::resource::ResKey> = Vec::new();
                let mut gate_ok = true;
                for k in &keys {
                    if state.gate.try_acquire(k.clone(), run_id) {
                        held.push(k.clone());
                    } else {
                        gate_ok = false;
                        break;
                    }
                }
                if !gate_ok {
                    for k in &held {
                        state.gate.release(k);
                    }
                    let _ = crate::engine::lease::release_run(&state.db, run_id, &owner).await;
                    let _ = sqlx::query(
                        "UPDATE run SET status='PENDING', owner=NULL, heartbeat_at=NULL, lease_until=NULL, \
                         started_at=COALESCE(queued_at, started_at) WHERE id=? AND status='RUNNING'",
                    )
                    .bind(run_id)
                    .execute(&state.db)
                    .await;
                    continue;
                }
                state.running.lock().await.insert(job_id);
                if !keys.is_empty() {
                    event(
                        &state.db,
                        run_id,
                        "info",
                        None,
                        &format!("占用资源：{}", crate::engine::resource::describe(&keys)),
                    )
                    .await;
                }
                event(
                    &state.db,
                    run_id,
                    "info",
                    None,
                    &format!(
                        "运行开始（触发方式：{}；{}）",
                        trig_label(&r.get::<String, _>("trigger")),
                        if crate::engine::queue::allowed_during_reserved(priority, &job_name) {
                            "维护/补数"
                        } else {
                            "普通"
                        }
                    ),
                )
                .await;
                launch_run(
                    state.clone(),
                    job_id,
                    run_id,
                    tables_vec,
                    owner,
                    keys,
                    held,
                    permit,
                    hb_ms,
                    lease_ms,
                );
                continue 'outer;
            }
            if page_len < DISPATCH_PAGE as usize {
                break;
            }
            cursor = last;
            if cursor.is_none() {
                break;
            }
        }
        // 整轮扫描完毕没有任何可启动项：释放 permit 并退出。
        drop(permit);
        break;
    }
}

#[allow(clippy::too_many_arguments)]
fn launch_run(
    state: AppState,
    job_id: i64,
    run_id: i64,
    tables: Option<Vec<i64>>,
    owner: String,
    keys: Vec<crate::engine::resource::ResKey>,
    held: Vec<crate::engine::resource::ResKey>,
    permit: tokio::sync::OwnedSemaphorePermit,
    hb_ms: i64,
    lease_ms: i64,
) {
    tokio::spawn(async move {
        let lost = Arc::new(AtomicBool::new(false));
        // 心跳任务：按 DATA2X_HEARTBEAT_SECS 续租 run lease + 资源租约。
        // 若发现租约已不属于本 owner（被回收/丢锁），置 lost=true，执行循环在下一张表前中止。
        let hb = {
            let db = state.db.clone();
            let owner_hb = owner.clone();
            let lost_hb = lost.clone();
            let res_count = keys.len();
            tokio::spawn(async move {
                let mut ticker =
                    tokio::time::interval(Duration::from_millis(hb_ms.max(100) as u64));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                ticker.tick().await; // 跳过立即返回的第一拍
                loop {
                    ticker.tick().await;
                    match crate::engine::lease::heartbeat_run(
                        &db, run_id, &owner_hb, lease_ms, res_count,
                    )
                    .await
                    {
                        Ok(true) => {}
                        Ok(false) => {
                            lost_hb.store(true, Ordering::SeqCst);
                            tracing::error!(
                                "run {run_id} 的租约已失效（owner={owner_hb}）：可能已被回收，停止续租并中止执行"
                            );
                            event(
                                &db,
                                run_id,
                                "error",
                                None,
                                "执行器租约已失效（可能已被回收），本次运行中止且结果不再回写",
                            )
                            .await;
                            break;
                        }
                        Err(e) => {
                            tracing::warn!("run {run_id} 心跳续租失败（下次重试）：{e:#}");
                        }
                    }
                }
            })
        };
        // execute 放进独立 task 再 await：万一它 panic，外层拿到的是 JoinError，
        // 清理代码仍然会跑。否则 panic-unwind 会跳过下面的 running.remove，
        // 这个 job 就被永久锁死在「运行中」，之后每次触发都被跳过，只能重启进程。
        let inner = {
            let st2 = state.clone();
            let owner2 = owner.clone();
            let lost2 = lost.clone();
            tokio::spawn(async move { execute(st2, job_id, run_id, tables, owner2, lost2).await })
        };
        let res = match inner.await {
            Ok(r) => r,
            Err(e) => Err(anyhow!("运行任务异常中止（{e}）")),
        };
        // 用户停止但底层线程尚未确认退出：这不是失败，不能走 finalize/释放资源。
        let unconfirmed: Option<Vec<i64>> = match &res {
            Err(e) => e.downcast_ref::<StopUnconfirmed>().map(|u| u.keys.clone()),
            Ok(()) => None,
        };
        if let Err(e) = &res {
            if unconfirmed.is_none() {
                let msg = format!("{e:#}");
                tracing::error!("run {run_id} failed: {msg}");
                event(
                    &state.db,
                    run_id,
                    "error",
                    None,
                    &format!("运行异常中止：{msg}"),
                )
                .await;
                // finalize 带 owner guard：若该 run 已被租约回收（状态已非 RUNNING，
                // 或 owner 已被改），这里不会用旧结果覆盖，也不会误发成功通知。
                finalize(&state, run_id, Some(&msg), &owner).await;
            }
        }
        hb.abort();
        // BE-01：手动停止后若底层原生线程仍未退出（慢上传/慢读取），继续持有 gate、
        // resource_lease、permit 和 running 标记，直到句柄 done 才允许下一任务启动。
        if let Some(keys) = unconfirmed {
            tracing::warn!(
                "run {run_id}: 停止指令已下发，但仍有原生线程未退出；继续持有资源租约与并发位直到确认退出"
            );
            event(
                &state.db,
                run_id,
                "warn",
                None,
                "停止指令已下发，底层原生线程尚未退出；资源租约与并发位继续保留，待线程退出后释放",
            )
            .await;
            let mut next_warn = std::time::Instant::now() + Duration::from_secs(30);
            // CR-004：普通心跳只续 RUNNING，停止后已失效；等待原生线程退出期间由本循环
            // 按心跳间隔显式续租 resource_lease / run.lease_until，避免默认 120s 到期后
            // 被 reaper 回收、让其他 executor 抢占同资源继续写盘。
            let refresh_every = Duration::from_millis(hb_ms.clamp(500, 30_000) as u64);
            let mut next_refresh = std::time::Instant::now();
            loop {
                let now_i = std::time::Instant::now();
                if now_i >= next_refresh {
                    match crate::engine::lease::refresh_stopped_lease(
                        &state.db,
                        run_id,
                        &owner,
                        lease_ms,
                        keys.len(),
                    )
                    .await
                    {
                        Ok(true) => {}
                        Ok(false) => {
                            tracing::error!(
                                "run {run_id}: 等待原生线程退出期间续租失败（租约已不归本 owner/数量不匹配，owner={owner}）；继续持有本进程 gate 并等待"
                            );
                        }
                        Err(e) => {
                            tracing::warn!(
                                "run {run_id}: 等待原生线程退出期间续租异常（下次重试）: {e:#}"
                            );
                        }
                    }
                    next_refresh = now_i + refresh_every;
                }
                let mut all_done = true;
                for k in &keys {
                    if let Some(h) = state.native.get(*k).await {
                        if !h.status().0 {
                            all_done = false;
                            break;
                        }
                    }
                }
                if all_done {
                    break;
                }
                if std::time::Instant::now() >= next_warn {
                    tracing::error!(
                        "run {run_id}: 原生线程仍未退出（owner={owner}）；继续续租并保留资源租约与并发位，下一任务不会被派发"
                    );
                    event(
                        &state.db,
                        run_id,
                        "error",
                        None,
                        "原生线程仍未退出：继续保留资源租约与并发位，下一任务不会被派发",
                    )
                    .await;
                    next_warn = std::time::Instant::now() + Duration::from_secs(30);
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            tracing::info!("run {run_id}: 已确认全部原生线程退出，释放资源租约并继续派发");
        }
        // 先 done、再清在跑标记。
        state.native.done(run_id).await;
        state.running.lock().await.remove(&job_id);
        for k in &held {
            state.gate.release(k);
        }
        // 结束后释放资源租约（只删本 run/owner 的，不误删接管者的锁）。
        if let Err(e) = crate::engine::lease::release_run(&state.db, run_id, &owner).await {
            tracing::warn!("run {run_id} 释放资源租约失败（将由过期回收兜底）：{e:#}");
        }
        // 顺手清掉已结束的传输句柄，不然 native 引擎的句柄表会随运行次数无限增长
        state.native.prune().await;
        drop(permit);
        // 立刻尝试派发下一条，正常路径不用等后台 1 秒轮询
        dispatch_pending(&state).await;
    });
}

/// 总任务（分组）运行：按 id 顺序逐个跑子任务，前一个跑完再跑下一个。
/// 不建「父运行」记录——每个子任务本来就有自己的 run 记录，
/// 界面按 job.parent_id 归组展示即可，Runs 页与单表重跑逻辑一行都不用改。
/// 串行是必须的：实测三张表同时灌数时每张速率掉到 40–170 行/秒。
pub async fn start_group(state: AppState, parent_id: i64, trigger: &str) -> anyhow::Result<usize> {
    let children: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM job WHERE parent_id = ? ORDER BY id")
            .bind(parent_id)
            .fetch_all(&state.db)
            .await?;
    if children.is_empty() {
        bail!("这个总任务下面还没有子任务");
    }
    let n = children.len();
    let trig = trigger.to_string();
    tokio::spawn(async move {
        for cid in children {
            match crate::engine::remote::start_sync(&state, cid, &trig, None, None).await {
                Ok(run_id) => {
                    // 等它真正结束，避免子任务互相抢源端链路
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                        let s: Option<String> =
                            sqlx::query_scalar("SELECT status FROM run WHERE id = ?")
                                .bind(run_id)
                                .fetch_optional(&state.db)
                                .await
                                .ok()
                                .flatten();
                        match s.as_deref() {
                            Some("RUNNING") | Some("PENDING") | Some("WAITING") => continue,
                            _ => break,
                        }
                    }
                }
                Err(e) => {
                    tracing::warn!("总任务 {parent_id} 的子任务 {cid} 没能启动：{e:#}");
                }
            }
        }
        tracing::info!("总任务 {parent_id} 的子任务已全部执行完（共 {n} 个）");
    });
    Ok(n)
}

/// 这个错误重试有没有意义。配置/结构类问题（列名、表结构、目标库、数据不合 schema）
/// 重试一百次也是同一个结果，只会把日志弄乱、把失败时间翻倍。
fn retryable(msg: &str) -> bool {
    let m = msg.to_lowercase();
    const FATAL: [&str; 10] = [
        "invalid column name",
        "unknown column",
        "已拒绝写入",
        "目标库没填",
        "[data_quality_error]",
        "table not found",
        "doesn't exist",
        "sql state: 42",
        "清空目标表失败",
        "无法确认目标表",
    ];
    !FATAL.iter().any(|k| m.contains(k))
}

fn trig_label(t: &str) -> &str {
    match t {
        "cron" => "定时",
        "manual" => "手动",
        "retry" => "重跑",
        _ => t,
    }
}

/// CR-007：`delete_before` 拼 Doris DELETE 条件时的方言处理。
///
/// 只有 HANA 源需要把 WHERE 从 HANA 方言翻译成 Doris 方言（`||`→`CONCAT`、
/// `TO_TIMESTAMP`→`STR_TO_DATE`、双引号标识符→反引号、去 `"SAPHANADB".` 前缀）。
/// MySQL/Doris/StarRocks 源的 WHERE 本身就是 MySQL 方言：`||` 默认是逻辑 OR、
/// 双引号是字符串字面量，不能再按 HANA 规则改写，否则会改变过滤/删除语义。
fn where_for_doris_delete(src_kind: &str, cond: &str) -> String {
    if crate::engine::source::is_hana(src_kind) {
        crate::engine::params::to_doris(cond)
    } else {
        cond.to_string()
    }
}

pub async fn execute(
    state: AppState,
    job_id: i64,
    run_id: i64,
    tables: Option<Vec<i64>>,
    owner: String,
    lost: Arc<AtomicBool>,
) -> anyhow::Result<()> {
    let job = sqlx::query("SELECT * FROM job WHERE id = ?")
        .bind(job_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| anyhow!("任务不存在"))?;
    let job_name: String = job.get("name");
    let src_id: i64 = job.get("source_conn_id");
    let dst_id: i64 = job.get("target_conn_id");
    let target_db: String = job.get("target_db");
    let parallelism: i32 = job.get("parallelism");
    let verify_rows: bool = job.get::<Option<i64>, _>("verify_rows").unwrap_or(0) == 1;
    // 全量覆盖：Doris 的 stream load 只做 upsert，源端删掉的行、条件外的旧行都会留在表里。
    // 打开这个开关，每张表写入前先 TRUNCATE。「全量同步」才真的等于「目标表 = 源端这批数据」。
    let truncate_before: bool = job.get::<Option<i64>, _>("truncate_before").unwrap_or(0) == 1;
    // 本次运行的参数：变更队列（chain）注入的单号就落在这里。
    // WHERE 里的 :docs 用它渲染成 ('A','B',…)；没传参数时原样不动。
    // 时间基准只取一次：WHERE 里的 :yesterday/:pkey 在首跑和重试里必须是同一个值，
    // 否则 23:59 起跑、00:01 重试就会换一天，窗口对不上。
    let at = chrono::Local::now();
    let run_params: crate::engine::params::Params =
        sqlx::query_scalar::<_, Option<String>>("SELECT params FROM run WHERE id = ?")
            .bind(run_id)
            .fetch_optional(&state.db)
            .await?
            .flatten()
            .map(|s| crate::engine::params::from_json_str(&s))
            .unwrap_or_default();
    if !run_params.is_empty() {
        let names = run_params
            .iter()
            .map(|(k, v)| format!("{k}={}", v.len()))
            .collect::<Vec<_>>()
            .join(", ");
        event(
            &state.db,
            run_id,
            "info",
            None,
            &format!("运行参数：{names}"),
        )
        .await;
    }

    let src = load_cfg(&state.db, src_id)
        .await
        .map_err(|e| anyhow!("读取源连接失败: {}", e.message))?;
    let dst = load_cfg(&state.db, dst_id)
        .await
        .map_err(|e| anyhow!("读取目标连接失败: {}", e.message))?;
    // 目标库：任务里没填就退回连接里配的默认库。之前留空会拼出
    // `/api//BUT000/_stream_load`（双斜杠），Doris 直接 400，而错误又被「已取消」盖住。
    let target_db = if target_db.trim().is_empty() {
        dst.database.clone().unwrap_or_default().trim().to_string()
    } else {
        target_db.trim().to_string()
    };
    if target_db.is_empty() {
        bail!(
            "目标库没填：任务里没填，目标连接（{}:{}）里也没配默认库。\
             请在任务里写上目标库（例如 {}）后再运行。",
            dst.host,
            dst.port,
            crate::meta::DEFAULT_DORIS_DB
        );
    }
    let dst_http_port = crate::meta::doris_http_port(&dst);
    // Source literal escaping must match the source dialect. HANA treats
    // backslash as an ordinary character; MySQL/Doris do not.
    let mysql_like = !crate::engine::source::is_hana(&src.kind);

    let rows = match &tables {
        Some(ids) if !ids.is_empty() => {
            let mut out = Vec::new();
            for id in ids {
                if let Some(r) = sqlx::query("SELECT * FROM job_table WHERE job_id = ? AND id = ?")
                    .bind(job_id)
                    .bind(id)
                    .fetch_optional(&state.db)
                    .await?
                {
                    out.push(r);
                }
            }
            out
        }
        _ => {
            sqlx::query("SELECT * FROM job_table WHERE job_id = ? ORDER BY id")
                .bind(job_id)
                .fetch_all(&state.db)
                .await?
        }
    };
    if rows.is_empty() {
        bail!("任务没有任何表");
    }

    let dir = PathBuf::from(&state.cfg.work_dir).join(format!("run-{run_id}"));
    std::fs::create_dir_all(&dir).ok();

    let label = format!("r{run_id}");
    let mut items: Vec<Item> = Vec::new();

    // 关联同步要引用「主表这次真正要发的 WHERE」，所以先把所有表的 WHERE 统一渲染一遍，
    // 结果按下表名（大写）索引。渲染失败的表在后面各自走原来的失败路径。
    // 值里同时记住这张表的源 schema 与**目标表名**：删除语句是在 Doris 上执行的，
    // 关联子查询必须引用目标侧的主表，否则会报 Database [SAPHANADB] does not exist。
    let mut rendered_where: RenderedWhere = std::collections::HashMap::new();
    let context_rows = sqlx::query("SELECT * FROM job_table WHERE job_id = ? ORDER BY id")
        .bind(job_id)
        .fetch_all(&state.db)
        .await?;
    for r in &context_rows {
        // 这里只预渲染主表的 WHERE；不解析 columns/extra_cols（损坏记录由主循环
        // 走 fail_table 报错，不能在这里被静默吞掉后影响关联表判断）。
        let sch: String = r.get("source_schema");
        let tbl: String = r.get("source_table");
        let tgt: String = r.get("target_table");
        let wh: Option<String> = r.get("where_condition");
        let lt: Option<String> = r.get("link_table");
        let lc: Option<String> = r.get("link_col");
        let ls: Option<String> = r.get("link_self");
        // 配了关联的表：它自己的 WHERE 通常只有 `"MANDT" = '800'`，`:docs` 是用在
        // 主表那半句上的，所以这一层要宽松渲染，否则会报「没有用到任何参数」。
        let lenient = lt.is_some() && lc.is_some() && ls.is_some();
        let res = match wh {
            Some(w) if !w.trim().is_empty() => {
                let r = match (mysql_like, lenient) {
                    (true, true) => {
                        crate::engine::params::render_at_lenient_mysql(&w, &run_params, at)
                    }
                    (true, false) => crate::engine::params::render_at_mysql(&w, &run_params, at),
                    (false, true) => crate::engine::params::render_at_lenient(&w, &run_params, at),
                    (false, false) => crate::engine::params::render_at(&w, &run_params, at),
                };
                r.map(Some).map_err(|e| format!("{e:#}"))
            }
            other => Ok(other),
        };
        rendered_where.insert(tbl.to_uppercase(), (sch, tgt, res));
    }

    for r in &rows {
        // P1-07：执行器租约已被回收/丢失时，在下一张表开始前中止，避免旧执行器继续
        // 与新执行器并发写同一批目标表；已被回收的 run 不会由旧执行器回写结果。
        if lost.load(Ordering::SeqCst) {
            abort_orphan_work(&state, &items).await;
            bail!("执行器租约已失效（owner={owner}），本次运行中止，不再继续同步");
        }
        let jtid_pre: i64 = r.get("id");
        let target_pre: String = r.get("target_table");
        let (
            jtid,
            schema,
            table,
            target,
            cols,
            all_cols,
            create_table,
            wh,
            mode,
            slice_col,
            slice_days,
            del_first,
            link_table,
            link_col,
            link_self,
            extra_cols,
        ) = match table_of(r) {
            Ok(t) => t,
            Err(msg) => {
                // BE-08：columns / extra_cols 非空但非法 JSON → 该表 FAILED 并写明原因，
                // 不再静默降级成「全列 / 无派生列」继续同步。
                fail_table(&state.db, run_id, jtid_pre, &target_pre, &msg).await?;
                continue;
            }
        };
        // WHERE 里的 :name 先用本次运行的参数渲染掉，后面所有地方（生成的 SQL、落库的
        // src_where、日志）看到的都是「这次真正要发的那句话」。
        // 这个表自己的 WHERE（预渲染阶段已经算过）
        let own: Option<String> = match rendered_where.get(&table.to_uppercase()) {
            Some((_, _, Ok(v))) => v.clone(),
            Some((_, _, Err(e))) => {
                let msg = format!("目标表 {target} 的 WHERE 参数渲染失败：{e}");
                fail_table(&state.db, run_id, jtid, &target, &msg).await?;
                continue;
            }
            None => wh.clone(),
        };
        // 关联同步：本表跟着某张主表的增量走
        let link = match (
            link_table.as_deref(),
            link_col.as_deref(),
            link_self.as_deref(),
        ) {
            (Some(lt), Some(lc), Some(ls)) => {
                let lt = lt.trim().to_string();
                let lc = lc.trim().to_string();
                let ls = ls.trim().to_string();
                if lt.is_empty() || lc.is_empty() || ls.is_empty() {
                    None
                } else {
                    Some((lt, lc, ls))
                }
            }
            _ => None,
        };
        let wh: Option<String> = match &link {
            // 删除条件（wh_del）还要再用一次 own，所以这里只克隆。
            None => own.clone(),
            Some((lt, lc, ls)) => {
                let parent = rendered_where.get(&lt.to_uppercase());
                let (psch, _ptgt, pw) = match parent {
                    None => {
                        let msg = format!(
                            "目标表 {target} 配置了关联主表 {lt}，但本任务里没有这张表（关联只能指向同任务内的表）"
                        );
                        fail_table(&state.db, run_id, jtid, &target, &msg).await?;
                        continue;
                    }
                    Some((_, _, Err(e))) => {
                        let msg = format!("关联主表 {lt} 的 WHERE 参数渲染失败：{e}");
                        fail_table(&state.db, run_id, jtid, &target, &msg).await?;
                        continue;
                    }
                    Some((psch, ptgt, Ok(v))) => (psch.clone(), ptgt.clone(), v.clone()),
                };
                Some(compose_link(
                    ls,
                    &psch,
                    lt,
                    lc,
                    pw.as_deref(),
                    own.as_deref(),
                ))
            }
        };
        // 删除语句跑在 Doris 上，所以关联子查询必须指向**目标侧**的主表；
        // 主表 WHERE 里如果还残留源库名（"SAPHANADB".），也一并换成目标库，
        // 否则会报 `Database [SAPHANADB] does not exist`（2026-11-17 实测）。
        let wh_del: Option<String> = match &link {
            None => wh.clone(),
            Some((lt, lc, ls)) => match rendered_where.get(&lt.to_uppercase()) {
                Some((_, ptgt, Ok(v))) => Some(
                    compose_link(ls, &target_db, ptgt, lc, v.as_deref(), own.as_deref())
                        .replace(&format!("\"{schema}\""), &format!("`{target_db}`")),
                ),
                _ => wh.clone(),
            },
        };
        // 目标表必须已经存在。Doris 的 stream load 遇到不存在的表会**自动建表**：
        // 列名取 CSV 表头、类型靠猜（实测把 CLIENT 猜成 varchar(9)），
        // 一次手滑就在仓库里留一张没人认识的垃圾表，还显示「成功」。
        // 平台一直主张「不自动建表」，所以这里直接拒绝，让人先建表。
        let exists = crate::meta::table_exists(&dst, &target_db, &target)
            .await
            .map_err(|e| {
                anyhow!("检查目标表 {target_db}.{target} 是否存在失败，已停止清空和写入：{e:#}")
            })?;
        // 没勾「自动建表」才拦：勾了的话交给 native_spec 按源字段建表（字段类型走 ddl 映射）
        if !exists && !create_table {
            let msg = format!(
                "目标表 {}.{} 不存在，已拒绝写入（Doris 会自动建表、字段类型靠猜）。\
                 先用「生成建表语句」建好表再跑。",
                target_db, target
            );
            let res = sqlx::query(
                "INSERT INTO run_table (run_id, job_table_id, target_table, status, message, started_at, finished_at) \
                 VALUES (?,?,?,?,?,?,?)",
            )
            .bind(run_id)
            .bind(jtid)
            .bind(&target)
            .bind("FAILED")
            .bind(&msg)
            .bind(now())
            .bind(now())
            .execute(&state.db)
            .await?;
            let _ = res.last_insert_rowid();
            event(&state.db, run_id, "error", Some(&target), &msg).await;
            continue;
        }
        // 切片条件的日期字面量取决于列类型（CHAR(8) 用 yyyyMMdd，DATE 用 yyyy-MM-dd）。
        // 全选列的任务里 columns 是空的，这里补一次元数据，否则日期列会被写成 yyyyMMdd。
        let mut cols = cols;
        if all_cols && cols.is_empty() && mode == "slice" && slice_col.is_some() {
            if let Ok(mc) = crate::meta::columns(&src, &schema, &table).await {
                cols = mc
                    .iter()
                    .map(|c| MappedColumn {
                        src: c.name.clone(),
                        dst: c.name.clone(),
                        data_type: Some(c.data_type.clone()),
                    })
                    .collect();
            }
        }
        let res = sqlx::query(
            "INSERT INTO run_table (run_id, job_table_id, target_table, status, started_at) VALUES (?,?,?,?,?)",
        )
        .bind(run_id)
        .bind(jtid)
        .bind(&target)
        .bind("PENDING")
        .bind(now())
        .execute(&state.db)
        .await?;
        let rt_id = res.last_insert_rowid();

        let ri = RenderInput {
            job_name: job_name.clone(),
            run_label: label.clone(),
            parallelism,
            src_kind: src.kind.clone(),
            src_host: src.host.clone(),
            src_port: src.port,
            src_user: src.username.clone(),
            src_password: src.password.clone(),
            src_schema: schema.clone(),
            src_table: table.clone(),
            dst_host: dst.host.clone(),
            dst_port: dst.port,
            dst_http_port,
            dst_user: dst.username.clone(),
            dst_password: dst.password.clone(),
            dst_db: target_db.clone(),
            dst_table: target.clone(),
            columns: cols,
            create_table,
            where_condition: wh.clone(),
            all_columns: all_cols,
            slice_column: if mode == "slice" {
                slice_col.clone()
            } else {
                None
            },
            slice_days,
            extra_cols: extra_cols.clone(),
        };
        // 记下这次真正发出去的源端条件：切片是按「今天」算的，事后对账重算会漂，
        // 想核对「这次那 100 条」必须用当时那条 WHERE。
        let src_where = conf::where_clause(&ri);
        if let Err(e) = sqlx::query("UPDATE run_table SET src_where = ? WHERE id = ?")
            .bind(&src_where)
            .bind(rt_id)
            .execute(&state.db)
            .await
        {
            // 不中止同步：这条记录只用于事后对账，但失败必须留痕，否则对账口径会悄悄变
            tracing::warn!("run {run_id}: 记录源端条件失败（{target}）：{e:#}");
        }
        let hocon = conf::render(&ri);
        let path = dir.join(format!("{}.conf", target));
        if let Err(e) = std::fs::write(&path, hocon) {
            tracing::warn!("run {run_id}: 落盘 {} 失败：{e:#}", path.display());
        }

        let native_mode = state.cfg.engine == "native";
        // Complete source-key validation, target-schema preparation, and MV
        // dependency checks before any destructive full-load operation.
        let prepared_spec = if native_mode {
            Some(native_spec(&state, &ri, run_id, rt_id, src_id, dst_id).await?)
        } else {
            None
        };
        // 全量覆盖：先清空目标表。放在 launch 之前 —— 清空前不能有任何写入，
        // 清空失败就直接把这表标 FAILED，别让它带着旧数据「成功」。
        //
        // 例外：落盘目录里有上次没做完的分片（断点续灌）时**不能清**。断点续灌的语义是
        // 「接着上一轮往下写」，上一轮已 ack 的分片早已进 Doris、但盘上不再保留；这时候
        // TRUNCATE 会把那部分抹掉，重跑只重放没 ack 的 part，最终行数少一截。
        let spool_state = if native_mode && truncate_before && mode != "slice" {
            crate::engine::native::spool_dir_for(
                Some(src_id),
                Some(dst_id),
                &ri.src_schema,
                &ri.src_table,
                &ri.dst_db,
                &ri.dst_table,
            )
            .map(|d| {
                prepared_spec.as_ref().is_some_and(|spec| {
                    crate::engine::native::spool_has_resumable_state(
                        &d,
                        &crate::engine::native::spool_sig(spec),
                    )
                })
            })
            .unwrap_or(false)
        } else {
            false
        };
        if spool_state {
            tracing::warn!(
                "run {run_id}: {target} 上次已完整读完源端、仍有未上传分片，跳过清空并只重放分片"
            );
            event(
                &state.db,
                run_id,
                "warn",
                Some(&target),
                "断点续灌：上次已完整读完源端，只重放尚未确认的分片，跳过清空目标表",
            )
            .await;
        }
        if truncate_before && mode != "slice" && exists && !spool_state {
            let stmt = format!(
                "TRUNCATE TABLE {}.{}",
                crate::ddl::quote_ident(&target_db),
                crate::ddl::quote_ident(&target)
            );
            match crate::meta::mysql::exec(&dst, &stmt).await {
                Ok(()) => {
                    event(
                        &state.db,
                        run_id,
                        "info",
                        Some(&target),
                        "全量覆盖：已清空目标表",
                    )
                    .await;
                }
                Err(e) => {
                    let msg = format!("清空目标表失败：{e:#}");
                    sqlx::query(
                        "UPDATE run_table SET status='FAILED', message=?, finished_at=? WHERE id=?",
                    )
                    .bind(&msg)
                    .bind(now())
                    .bind(rt_id)
                    .execute(&state.db)
                    .await?;
                    event(&state.db, run_id, "error", Some(&target), &msg).await;
                    items.push(Item {
                        run_table_id: rt_id,
                        job_table_id: jtid,
                        target,
                        st_job_id: None,
                        native_key: None,
                        status: "FAILED".into(),
                        attempt: 0,
                        verifiable: false,
                    });
                    continue;
                }
            }
        }
        // 单据级同步：写入前先按同一个 WHERE 把目标表里这批单号的旧行删掉。
        // stream load 只做 upsert，源端被删掉的明细行、被冲销的行不会自己消失；
        // 不先删就会出现「单据改小数量，Doris 里还是老数量」的假数据。
        if del_first && !truncate_before && mode != "slice" {
            let raw = wh_del
                .as_deref()
                .map(|s| s.trim().trim_end_matches(';').trim().to_string())
                .unwrap_or_default();
            let empty_where = raw.is_empty();
            // 关联同步拼出来的是 `"VBELN" IN (SELECT …)`，它是精确条件，不该被
            // 「含子查询」这条防风控的规则挡掉；没有配关联的表仍然拒绝子查询，
            // 免得有人把 `DELETE … WHERE EXISTS (SELECT 1)` 这种写进来。
            let cond =
                if empty_where || (link.is_none() && raw.to_ascii_lowercase().contains("select")) {
                    None
                } else {
                    Some(raw)
                };
            match cond {
                None if empty_where => {
                    // WHERE 为空 + 「先删除再写入」= 全量覆盖：清空目标表后整表重灌。
                    // 以前这里直接判失败（还给了 HANA 专用的 :docs 示例），可全量同步本来
                    // 就没有单号条件，用户勾这项就是想和目标表保持一致。
                    let spooling = crate::engine::native::spool_dir_for(
                        Some(src_id),
                        Some(dst_id),
                        &ri.src_schema,
                        &ri.src_table,
                        &ri.dst_db,
                        &ri.dst_table,
                    )
                    .map(|d| {
                        prepared_spec.as_ref().is_some_and(|spec| {
                            crate::engine::native::spool_has_resumable_state(
                                &d,
                                &crate::engine::native::spool_sig(spec),
                            )
                        })
                    })
                    .unwrap_or(false);
                    if spooling {
                        tracing::warn!(
                            "run {run_id}: {target} 上次已完整读完源端、仍有未上传分片，跳过清空并只重放分片"
                        );
                        event(
                            &state.db,
                            run_id,
                            "warn",
                            Some(&target),
                            "断点续灌：上次已完整读完源端，只重放尚未确认的分片，跳过清空目标表",
                        )
                        .await;
                    } else if exists {
                        let stmt = format!(
                            "TRUNCATE TABLE {}.{}",
                            crate::ddl::quote_ident(&target_db),
                            crate::ddl::quote_ident(&target)
                        );
                        match crate::meta::mysql::exec(&dst, &stmt).await {
                            Ok(()) => {
                                event(
                                    &state.db,
                                    run_id,
                                    "info",
                                    Some(&target),
                                    "先删除再写入：该表没有 WHERE，按全量覆盖处理，已清空目标表",
                                )
                                .await;
                            }
                            Err(e) => {
                                let msg = format!("先删除再写入：清空目标表失败：{e:#}");
                                sqlx::query(
                                    "UPDATE run_table SET status='FAILED', message=?, finished_at=? WHERE id=?",
                                )
                                .bind(&msg)
                                .bind(now())
                                .bind(rt_id)
                                .execute(&state.db)
                                .await?;
                                event(&state.db, run_id, "error", Some(&target), &msg).await;
                                items.push(Item {
                                    run_table_id: rt_id,
                                    job_table_id: jtid,
                                    target,
                                    st_job_id: None,
                                    native_key: None,
                                    status: "FAILED".into(),
                                    attempt: 0,
                                    verifiable: false,
                                });
                                continue;
                            }
                        }
                    } else {
                        // 首次运行 + 自动建表：目标表还没建，没有旧行可删，跳过即可。
                        event(
                            &state.db,
                            run_id,
                            "info",
                            Some(&target),
                            "先删除再写入：目标表还不存在（本表勾了自动建表，稍后建表），跳过清空",
                        )
                        .await;
                    }
                }
                None => {
                    let msg = "开了「先删除再写入」，但 WHERE 含子查询，拼不出安全的删除条件；\
                         只允许本表范围的简单条件，或把 WHERE 清空走全量覆盖"
                        .to_string();
                    sqlx::query(
                        "UPDATE run_table SET status='FAILED', message=?, finished_at=? WHERE id=?",
                    )
                    .bind(&msg)
                    .bind(now())
                    .bind(rt_id)
                    .execute(&state.db)
                    .await?;
                    event(&state.db, run_id, "error", Some(&target), &msg).await;
                    items.push(Item {
                        run_table_id: rt_id,
                        job_table_id: jtid,
                        target,
                        st_job_id: None,
                        native_key: None,
                        status: "FAILED".into(),
                        attempt: 0,
                        verifiable: false,
                    });
                    continue;
                }
                Some(c) if exists => {
                    let c = if c.to_ascii_uppercase().starts_with("WHERE ") {
                        c[6..].trim().to_string()
                    } else {
                        c
                    };
                    let stmt = format!(
                        "DELETE FROM {}.{} WHERE {}",
                        crate::ddl::quote_ident(&target_db),
                        crate::ddl::quote_ident(&target),
                        where_for_doris_delete(&src.kind, &c)
                    );
                    match crate::meta::mysql::exec(&dst, &stmt).await {
                        Ok(()) => {
                            event(
                                &state.db,
                                run_id,
                                "info",
                                Some(&target),
                                &format!("单据级同步：已删除目标表里这批旧行（{}）", short(&c)),
                            )
                            .await;
                        }
                        Err(e) => {
                            let msg = format!("先删除旧行失败：{e:#}");
                            sqlx::query(
                                "UPDATE run_table SET status='FAILED', message=?, finished_at=? WHERE id=?",
                            )
                            .bind(&msg)
                            .bind(now())
                            .bind(rt_id)
                            .execute(&state.db)
                            .await?;
                            event(&state.db, run_id, "error", Some(&target), &msg).await;
                            // 故意不 push 到 items：重试队列只看 items，
                            // 删不掉旧行就绝不能写新行（DUPLICATE 表会直接叠成两倍）。
                            continue;
                        }
                    }
                }
                Some(_) => {
                    // 首次运行 + 自动建表：目标表还没建，删除语句无从执行，跳过。
                    event(
                        &state.db,
                        run_id,
                        "info",
                        Some(&target),
                        "先删除再写入：目标表还不存在（本表勾了自动建表，稍后建表），跳过删除",
                    )
                    .await;
                }
            }
        }
        event(
            &state.db,
            run_id,
            "info",
            Some(&target),
            &format!(
                "提交{}（{}）",
                if native_mode {
                    "原生直连同步"
                } else {
                    " SeaTunnel 作业"
                },
                conf_summary(&ri)
            ),
        )
        .await;

        match launch(
            &state,
            &ri,
            run_id,
            rt_id,
            src_id,
            dst_id,
            &format!("{job_name}_{label}_{target}"),
            prepared_spec,
        )
        .await
        {
            Ok((st_id, nk)) => {
                sqlx::query("UPDATE run_table SET status='RUNNING', st_job_id=? WHERE id=?")
                    .bind(st_id.clone())
                    .bind(rt_id)
                    .execute(&state.db)
                    .await?;
                event(
                    &state.db,
                    run_id,
                    "info",
                    Some(&target),
                    match &st_id {
                        Some(id) => format!("已提交，jobId={id}"),
                        None => "已启动原生同步".to_string(),
                    }
                    .as_str(),
                )
                .await;
                items.push(Item {
                    run_table_id: rt_id,
                    job_table_id: jtid,
                    target,
                    st_job_id: st_id,
                    native_key: nk,
                    status: "RUNNING".into(),
                    attempt: 0,
                    verifiable: mode != "slice" && wh.is_none(),
                });
            }
            Err(e) => {
                let msg = format!("{e:#}");
                sqlx::query(
                    "UPDATE run_table SET status='FAILED', message=?, finished_at=? WHERE id=?",
                )
                .bind(&msg)
                .bind(now())
                .bind(rt_id)
                .execute(&state.db)
                .await?;
                event(
                    &state.db,
                    run_id,
                    "error",
                    Some(&target),
                    &format!("提交失败：{msg}"),
                )
                .await;
                items.push(Item {
                    run_table_id: rt_id,
                    job_table_id: jtid,
                    target,
                    st_job_id: None,
                    native_key: None,
                    status: "FAILED".into(),
                    attempt: 0,
                    verifiable: false,
                });
            }
        }
    }

    let mut stopped_by_user = false;
    for round in 0..=(state.cfg.retries) {
        if round > 0 {
            let names: Vec<String> = items
                .iter()
                .filter(|i| i.status == "FAILED")
                .map(|i| i.target.clone())
                .collect();
            if !names.is_empty() {
                event(
                    &state.db,
                    run_id,
                    "warn",
                    None,
                    &format!("第 {round} 轮重试：{}", names.join(", ")),
                )
                .await;
            }
        }
        loop {
            if lost.load(Ordering::SeqCst) {
                abort_orphan_work(&state, &items).await;
                bail!("执行器租约已失效（owner={owner}），停止轮询并禁止重试");
            }
            // 用户点了“停止”：把还在跑的 SeaTunnel 作业一起停掉
            let run_status: Option<String> =
                sqlx::query_scalar("SELECT status FROM run WHERE id = ?")
                    .bind(run_id)
                    .fetch_optional(&state.db)
                    .await
                    .ok()
                    .flatten();
            if run_status.as_deref() == Some("STOPPED") {
                // BE-01：先下发 cancel/stop 并有界等待底层原生线程 done，再写 STOPPED。
                // 线程未确认退出时向上返回 StopUnconfirmed，由 launch_run 继续持有
                // gate / resource_lease / permit / running 标记，绝不提前派发同资源任务。
                let native_keys: Vec<i64> = items
                    .iter()
                    .filter(|i| i.status == "RUNNING")
                    .filter_map(|i| i.native_key)
                    .collect();
                let all_done = abort_orphan_work(&state, &items).await;
                for it in items.iter_mut().filter(|i| i.status == "RUNNING") {
                    if let Some(k) = it.native_key {
                        // 把停之前已经写进 Doris 的行数落库，别显示 0
                        if let Some(h) = state.native.get(k).await {
                            let (_, _, (_, loaded, _, _)) = h.status();
                            sqlx::query("UPDATE run_table SET rows_written=? WHERE id=?")
                                .bind(loaded as i64)
                                .bind(it.run_table_id)
                                .execute(&state.db)
                                .await
                                .ok();
                        }
                    }
                    it.status = "STOPPED".into();
                    sqlx::query(
                        "UPDATE run_table SET status='STOPPED', finished_at=?, \
                         message=COALESCE(NULLIF(message,''),'人工停止') WHERE id=?",
                    )
                    .bind(now())
                    .bind(it.run_table_id)
                    .execute(&state.db)
                    .await
                    .ok();
                }
                if !all_done {
                    let mut remaining: Vec<i64> = Vec::new();
                    for k in &native_keys {
                        if let Some(h) = state.native.get(*k).await {
                            if !h.status().0 {
                                remaining.push(*k);
                            }
                        }
                    }
                    let keys = if remaining.is_empty() {
                        native_keys
                    } else {
                        remaining
                    };
                    event(
                        &state.db,
                        run_id,
                        "warn",
                        None,
                        "收到停止指令；底层原生线程尚未退出，继续保留资源租约直到确认退出",
                    )
                    .await;
                    return Err(StopUnconfirmed { keys }.into());
                }
                event(
                    &state.db,
                    run_id,
                    "warn",
                    None,
                    "收到停止指令，已终止同步并确认底层线程退出",
                )
                .await;
                stopped_by_user = true;
                break;
            }

            let mut pending = 0;
            let mut lost_during_poll = false;
            for it in items.iter_mut() {
                if lost.load(Ordering::SeqCst) {
                    lost_during_poll = true;
                    break;
                }
                if it.status != "RUNNING" {
                    continue;
                }
                // 原生引擎：直接查进程内任务状态
                if let Some(k) = it.native_key {
                    let Some(h) = state.native.get(k).await else {
                        it.status = "FAILED".into();
                        sqlx::query(
                            "UPDATE run_table SET status='FAILED', message=?, finished_at=? WHERE id=?",
                        )
                        .bind("任务句柄丢失（服务可能重启过）")
                        .bind(now())
                        .bind(it.run_table_id)
                        .execute(&state.db)
                        .await?;
                        event(
                            &state.db,
                            run_id,
                            "error",
                            Some(&it.target),
                            "任务句柄丢失（服务可能重启过），本次执行无法继续",
                        )
                        .await;
                        continue;
                    };
                    let (done, err, (read, loaded, bytes, _batches)) = h.status();
                    if !done {
                        pending += 1;
                        // 进度落到库里，界面能实时看到
                        sqlx::query("UPDATE run_table SET rows_written=? WHERE id=?")
                            .bind(loaded as i64)
                            .bind(it.run_table_id)
                            .execute(&state.db)
                            .await
                            .ok();
                        continue;
                    }
                    state.native.remove(k).await;
                    match err {
                        Some(m) => {
                            it.status = "FAILED".into();
                            sqlx::query("UPDATE run_table SET status='FAILED', message=?, rows_written=?, finished_at=? WHERE id=?")
                                .bind(&m)
                                .bind(loaded as i64)
                                .bind(now())
                                .bind(it.run_table_id)
                                .execute(&state.db)
                                .await?;
                            event(&state.db, run_id, "error", Some(&it.target), &m).await;
                            // 留一条到现场的线索：这次实际执行的配置（最终 SQL、字段映射、切片条件）就在这个文件里
                            let conf_path = dir.join(format!("{}.conf", it.target));
                            event(
                                &state.db,
                                run_id,
                                "error",
                                Some(&it.target),
                                &format!("本次执行的配置：{}", conf_path.display()),
                            )
                            .await;
                        }
                        None => {
                            let secs = loaded as f64;
                            it.status = "SUCCEEDED".into();
                            let changed = sqlx::query("UPDATE run_table SET status='SUCCEEDED', rows_written=?, finished_at=? WHERE id=? AND EXISTS (SELECT 1 FROM run r WHERE r.id=run_table.run_id AND r.owner=? AND r.status='RUNNING' AND r.lease_until>?)")
                                .bind(loaded as i64)
                                .bind(now())
                                .bind(it.run_table_id)
                                .bind(&owner)
                                .bind(crate::engine::lease::now_ms())
                                .execute(&state.db)
                                .await?.rows_affected();
                            if changed != 1 {
                                bail!("租约失效，拒绝写入运行表成功状态");
                            }
                            let _ = secs;
                            let mb = bytes as f64 / 1e6;
                            event(
                                &state.db,
                                run_id,
                                "info",
                                Some(&it.target),
                                &format!(
                                    "同步完成：写入 {loaded} 行（源读取 {read} 行，{mb:.1} MB）"
                                ),
                            )
                            .await;
                        }
                    }
                    continue;
                }
                let Some(sid) = it.st_job_id.clone() else {
                    continue;
                };
                match state.st.info(&sid).await {
                    Ok(info) => match info.state {
                        JobState::Running | JobState::Unknown(_) => pending += 1,
                        JobState::Succeeded => {
                            it.status = "SUCCEEDED".into();
                            sqlx::query(
                                "UPDATE run_table SET status='SUCCEEDED', rows_written=?, finished_at=? WHERE id=? AND EXISTS (SELECT 1 FROM run r WHERE r.id=run_table.run_id AND r.owner=? AND r.status='RUNNING' AND r.lease_until>?)",
                            )
                            .bind(info.rows)
                            .bind(now())
                            .bind(it.run_table_id)
                            .bind(&owner)
                            .bind(crate::engine::lease::now_ms())
                            .execute(&state.db)
                            .await?;
                            event(
                                &state.db,
                                run_id,
                                "info",
                                Some(&it.target),
                                &format!("同步完成，写入 {} 行", info.rows.unwrap_or(0)),
                            )
                            .await;
                        }
                        JobState::Failed(m) => {
                            it.status = "FAILED".into();
                            let msg = if m.is_empty() {
                                "SeaTunnel 作业失败".to_string()
                            } else {
                                m
                            };
                            sqlx::query("UPDATE run_table SET status='FAILED', message=?, finished_at=? WHERE id=?")
                                .bind(&msg)
                                .bind(now())
                                .bind(it.run_table_id)
                                .execute(&state.db)
                                .await?;
                            event(&state.db, run_id, "error", Some(&it.target), &msg).await;
                        }
                        JobState::Canceled => {
                            it.status = "STOPPED".into();
                            sqlx::query(
                                "UPDATE run_table SET status='STOPPED', finished_at=? WHERE id=?",
                            )
                            .bind(now())
                            .bind(it.run_table_id)
                            .execute(&state.db)
                            .await?;
                            event(&state.db, run_id, "warn", Some(&it.target), "作业被取消").await;
                        }
                    },
                    Err(e) => {
                        // A single failed status poll does not prove the job failed.
                        // Marking FAILED would enter the retry loop and submit a
                        // second job while the first is still running. Keep the
                        // existing job and poll again; only the user can stop it.
                        pending += 1;
                        let msg = format!("查询作业状态失败（继续等待原作业）: {e:#}");
                        sqlx::query(
                            "UPDATE run_table SET message=? WHERE id=? AND status='RUNNING'",
                        )
                        .bind(&msg)
                        .bind(it.run_table_id)
                        .execute(&state.db)
                        .await?;
                        tracing::warn!(run_id, table = %it.target, "{msg}");
                    }
                }
            }
            if lost_during_poll {
                abort_orphan_work(&state, &items).await;
                bail!("执行器租约已失效（owner={owner}），停止更新表状态");
            }
            if pending == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(state.cfg.poll_ms)).await;
        }
        if stopped_by_user {
            // User stop is terminal: never re-launch a previously FAILED table
            // on the next retry round (escalating a stop into orphaned workers).
            break;
        }
        if lost.load(Ordering::SeqCst) {
            abort_orphan_work(&state, &items).await;
            bail!("执行器租约已失效（owner={owner}），停止轮询并禁止重试");
        }

        // 有些错误重试多少次都一样：配置/结构问题（列名不存在、目标表不存在、数据不合表结构、
        // 目标库没填）。以前一律重试一次，失败日志里就多出一段一模一样的「已取消」，
        // 既浪费时间又让人以为是两次不同的故障。
        let mut retry: Vec<usize> = Vec::new();
        for (i, it) in items.iter().enumerate() {
            if it.status != "FAILED" || it.attempt >= state.cfg.retries {
                continue;
            }
            let msg: Option<String> =
                sqlx::query_scalar("SELECT message FROM run_table WHERE id = ?")
                    .bind(it.run_table_id)
                    .fetch_optional(&state.db)
                    .await
                    .unwrap_or(None);
            let msg = msg.unwrap_or_default();
            if !retryable(&msg) {
                event(
                    &state.db,
                    run_id,
                    "warn",
                    Some(&it.target),
                    &format!("不重试：这类错误重试也没用（{msg}）"),
                )
                .await;
                continue;
            }
            retry.push(i);
        }
        if retry.is_empty() {
            break;
        }
        for i in retry {
            let target = items[i].target.clone();
            let jt = items[i].job_table_id;
            items[i].attempt += 1;
            let attempt = items[i].attempt;
            sqlx::query("UPDATE run_table SET status='PENDING', message=NULL WHERE id=?")
                .bind(items[i].run_table_id)
                .execute(&state.db)
                .await?;
            let ri = render_input(&state, job_id, jt, &label, attempt, &run_params, at).await?;
            event(
                &state.db,
                run_id,
                "warn",
                Some(&target),
                &format!("第 {attempt} 次重试提交"),
            )
            .await;
            match launch(
                &state,
                &ri,
                run_id,
                items[i].run_table_id,
                src_id,
                dst_id,
                &format!("{job_name}_{label}_{target}_{attempt}"),
                None,
            )
            .await
            {
                Ok((sid, nk)) => {
                    items[i].st_job_id = sid.clone();
                    items[i].native_key = nk;
                    items[i].status = "RUNNING".into();
                    sqlx::query("UPDATE run_table SET status='RUNNING', st_job_id=? WHERE id=?")
                        .bind(&sid)
                        .bind(items[i].run_table_id)
                        .execute(&state.db)
                        .await?;
                }
                Err(e) => {
                    items[i].status = "FAILED".into();
                    let msg = format!("重试提交失败: {e:#}");
                    sqlx::query(
                        "UPDATE run_table SET status='FAILED', message=?, finished_at=? WHERE id=?",
                    )
                    .bind(&msg)
                    .bind(now())
                    .bind(items[i].run_table_id)
                    .execute(&state.db)
                    .await?;
                    event(&state.db, run_id, "error", Some(&target), &msg).await;
                }
            }
        }
    }

    // 行数校验：只对“整表、无过滤”的表做，因为切片/过滤下源端行数不可比
    if verify_rows {
        for it in items
            .iter()
            .filter(|i| i.status == "SUCCEEDED" && i.verifiable)
        {
            let row = sqlx::query("SELECT source_schema, source_table FROM job_table WHERE id = ?")
                .bind(it.job_table_id)
                .fetch_optional(&state.db)
                .await
                .ok()
                .flatten();
            let Some(row) = row else { continue };
            let schema: String = row.get("source_schema");
            let table: String = row.get("source_table");
            let src_cnt = crate::meta::count_rows(&src, &schema, &table, None).await;
            let dst_cnt = crate::meta::count_rows(&dst, &target_db, &it.target, None).await;
            match (src_cnt, dst_cnt) {
                (Ok(s), Ok(d)) => {
                    sqlx::query("UPDATE run_table SET src_rows=?, dst_rows=? WHERE id=?")
                        .bind(s)
                        .bind(d)
                        .bind(it.run_table_id)
                        .execute(&state.db)
                        .await?;
                    if s == d {
                        event(
                            &state.db,
                            run_id,
                            "info",
                            Some(&it.target),
                            &format!("行数校验通过：源 {s} 行 / 目标 {d} 行"),
                        )
                        .await;
                    } else {
                        event(
                            &state.db,
                            run_id,
                            "warn",
                            Some(&it.target),
                            &format!("行数不一致：源 {s} 行 / 目标 {d} 行（Unique Key 去重或同步期间源端有变更都会导致差异）"),
                        )
                        .await;
                    }
                }
                (a, b) => {
                    let msg = format!(
                        "行数校验失败：{}",
                        [
                            a.err().map(|e| format!("{e:#}")),
                            b.err().map(|e| format!("{e:#}"))
                        ]
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>()
                        .join(" / ")
                    );
                    event(&state.db, run_id, "warn", Some(&it.target), &msg).await;
                }
            }
        }
    }

    if !finalize(&state, run_id, None, &owner).await {
        // 租约已丢失 / run 已被回收：不能再用本执行器的结果覆盖状态或触发通知。
        tracing::warn!("run {run_id}: 租约已失效，跳过成功收尾与质量门禁（owner={owner}）");
        return Ok(());
    }

    // 质量门禁放在 finalize 之后：同步本身成功了才值得检查数据对不对；
    // 检查失败只往 run 上追加提示，不改写运行状态（数据可能只是延迟，不是错）。
    if let Err(e) = crate::engine::quality::run_for_job(&state, job_id, run_id).await {
        tracing::warn!("run {run_id}: 质量门禁执行失败：{e:#}");
        event(
            &state.db,
            run_id,
            "warn",
            None,
            &format!("质量门禁执行失败：{e:#}"),
        )
        .await;
    }

    Ok(())
}

/// 日志里截断长条件，别让几百个单号把事件流刷爆
fn short(s: &str) -> String {
    let n = 120usize;
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

fn conf_summary(ri: &RenderInput) -> String {
    let mode = match (&ri.slice_column, ri.where_condition.is_some()) {
        (Some(_), _) => "切片增量",
        (None, true) => "带过滤",
        _ => "全表",
    };
    let coltxt = if ri.all_columns {
        "全部列".to_string()
    } else {
        format!("{} 列", ri.columns.len())
    };
    format!(
        "{}.{} → {}.{}，{}，{}",
        ri.src_schema, ri.src_table, ri.dst_db, ri.dst_table, mode, coltxt
    )
}

/// 把任务+表还原成渲染输入（原生引擎与 SeaTunnel 配置共用同一份逻辑）
async fn render_input(
    state: &AppState,
    job_id: i64,
    job_table_id: i64,
    label: &str,
    attempt: u32,
    run_params: &crate::engine::params::Params,
    at: chrono::DateTime<chrono::Local>,
) -> anyhow::Result<RenderInput> {
    let job = sqlx::query("SELECT * FROM job WHERE id = ?")
        .bind(job_id)
        .fetch_one(&state.db)
        .await?;
    let job_name: String = job.get("name");
    let src = load_cfg(&state.db, job.get::<i64, _>("source_conn_id"))
        .await
        .map_err(|e| anyhow!(e.message))?;
    let dst = load_cfg(&state.db, job.get::<i64, _>("target_conn_id"))
        .await
        .map_err(|e| anyhow!(e.message))?;
    let mysql_like = !crate::engine::source::is_hana(&src.kind);
    let raw_target_db: String = job.get("target_db");
    let target_db = if raw_target_db.trim().is_empty() {
        dst.database.clone().unwrap_or_default().trim().to_string()
    } else {
        raw_target_db.trim().to_string()
    };
    let parallelism: i32 = job.get("parallelism");
    let r = sqlx::query("SELECT * FROM job_table WHERE id = ?")
        .bind(job_table_id)
        .fetch_one(&state.db)
        .await?;
    let (
        _,
        schema,
        table,
        tgt,
        mut cols,
        all_cols,
        create_table,
        wh,
        mode,
        slice_col,
        slice_days,
        _del,
        link_table,
        link_col,
        link_self,
        extra_cols,
    ) = table_of(&r).map_err(|msg| anyhow!("{msg}"))?;
    // 全选列时重试也要补一次列元数据，切片日期列才不会被当成普通字符串
    // 写成 yyyyMMdd（首次提交已经有这段，重试此前漏了）。
    if all_cols && cols.is_empty() && mode == "slice" && slice_col.is_some() {
        if let Ok(mc) = crate::meta::columns(&src, &schema, &table).await {
            cols = mc
                .iter()
                .map(|c| MappedColumn {
                    src: c.name.clone(),
                    dst: c.name.clone(),
                    data_type: Some(c.data_type.clone()),
                })
                .collect();
        }
    }
    // 和首次提交走同一条渲染路径；重试时若还发原始占位符，HANA 会报
    // `cannot use parameter variable: YESTERDAY`（2026-11-15 实测 5 次失败）
    let has_link = [
        link_table.as_deref(),
        link_col.as_deref(),
        link_self.as_deref(),
    ]
    .iter()
    .all(|v| v.map(str::trim).is_some_and(|s| !s.is_empty()));
    let own: Option<String> = match wh {
        Some(w) if !w.trim().is_empty() => Some(match (mysql_like, has_link) {
            (true, true) => crate::engine::params::render_at_lenient_mysql(&w, run_params, at)?,
            (true, false) => crate::engine::params::render_at_mysql(&w, run_params, at)?,
            (false, true) => crate::engine::params::render_at_lenient(&w, run_params, at)?,
            (false, false) => crate::engine::params::render_at(&w, run_params, at)?,
        }),
        other => other,
    };
    // 关联同步：重试时也要重新拼一次子查询，否则子表会退化成「只按自己的过滤条件同步」
    let wh: Option<String> = match (
        link_table
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        link_col.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        link_self
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        (Some(lt), Some(lc), Some(ls)) => {
            let p = sqlx::query(
                "SELECT * FROM job_table WHERE job_id = ? AND upper(source_table) = upper(?)",
            )
            .bind(job_id)
            .bind(lt)
            .fetch_optional(&state.db)
            .await?;
            let p = p.ok_or_else(|| anyhow!("关联主表 {lt} 在本任务里不存在"))?;
            let (_, psch, _, _, _, _, _, pwh, _, _, _, _, _, _, _, _) =
                table_of(&p).map_err(|msg| anyhow!("{msg}"))?;
            let pw = match pwh {
                Some(w) if !w.trim().is_empty() => Some(if mysql_like {
                    crate::engine::params::render_at_mysql(&w, run_params, at)?
                } else {
                    crate::engine::params::render_at(&w, run_params, at)?
                }),
                other => other,
            };
            Some(compose_link(
                ls,
                &psch,
                lt,
                lc,
                pw.as_deref(),
                own.as_deref(),
            ))
        }
        _ => own,
    };
    let ri = RenderInput {
        job_name,
        run_label: format!("{label}_{attempt}"),
        parallelism,
        src_kind: src.kind.clone(),
        src_host: src.host.clone(),
        src_port: src.port,
        src_user: src.username.clone(),
        src_password: src.password.clone(),
        src_schema: schema,
        src_table: table,
        dst_host: dst.host.clone(),
        dst_port: dst.port,
        dst_http_port: crate::meta::doris_http_port(&dst),
        dst_user: dst.username.clone(),
        dst_password: dst.password.clone(),
        dst_db: target_db,
        dst_table: tgt,
        columns: cols,
        where_condition: wh,
        all_columns: all_cols,
        create_table,
        slice_column: if mode == "slice" { slice_col } else { None },
        slice_days,
        extra_cols: extra_cols.clone(),
    };
    Ok(ri)
}

/// 目标表已存在时的自动补列：源表新增字段 → `ALTER TABLE ... ADD COLUMN`。
///
/// 安全边界：
/// - 只做加法（新列一律 `NULL`，无默认值），不改已有列类型、不删列、不动 key；
/// - 新增的是源主键列时 `ddl::plan_add_columns` 直接拒绝（Doris 不能在线加 KEY 列）；
/// - 目标表若被「分区物化视图」引用的基表，拒绝自动 ALTER（加列会让 MV 进入
///   `SCHEMA_CHANGE` 且不自愈，2026-12-05 有前车之鉴），并把 MV 名字写进运行事件；
///   普通 MV 只记 warn 提醒刷新；
/// - 每个 ALTER 后如果报错，会重读目标列判断是否并发运行已补上（幂等），否则带
///   表名/列名/Doris 原文报错并中止本次同步，不会带着缺列继续 stream load。
#[allow(clippy::too_many_arguments)]
async fn ensure_target_columns(
    state: &AppState,
    dst: &crate::meta::ConnCfg,
    src_kind: &str,
    target_db: &str,
    target_table: &str,
    desired: &[(String, crate::meta::ColumnInfo)],
    key_columns: &[String],
    run_id: i64,
) -> anyhow::Result<()> {
    let target = format!("{target_db}.{target_table}");
    let target_cols = crate::meta::columns(dst, target_db, target_table)
        .await
        .map_err(|e| anyhow!("读取目标表 {target} 字段失败，无法检查源表新增字段：{e:#}"))?;
    let existing: Vec<String> = target_cols.into_iter().map(|c| c.name).collect();
    let plan = crate::ddl::plan_add_columns(
        src_kind,
        target_db,
        target_table,
        desired,
        &existing,
        key_columns,
    )
    .map_err(|e| anyhow!(e))?;
    if plan.is_empty() {
        return Ok(());
    }

    // 分区 MV 保护：依赖元数据不可读时停止自动 ALTER，避免静默绕过保护。
    let esc_db = crate::sql_literal::mysql_escape(target_db);
    let esc_tbl = crate::sql_literal::mysql_escape(target_table);
    let mv_sql = format!(
        r#"SELECT Name, MvPartitionInfo, QuerySql FROM mv_infos("database"="{esc_db}") WHERE QuerySql LIKE '%{esc_tbl}%'"#
    );
    let rows = crate::meta::mysql::query_rows(dst, &mv_sql)
        .await
        .map_err(|e| {
            anyhow!("无法确认目标表 {target} 的物化视图依赖，已停止自动加列以保护数据：{e:#}")
        })?;
    {
        let mut blocking: Vec<String> = Vec::new();
        let mut others: Vec<String> = Vec::new();
        for r in &rows {
            let Some(name) = r.first().cloned().filter(|s| !s.trim().is_empty()) else {
                continue;
            };
            let Some(query_sql) = r.get(2) else {
                anyhow::bail!("物化视图 {name} 缺少 QuerySql，无法确认其是否引用目标表 {target}");
            };
            let normalized_query = query_sql.to_ascii_lowercase();
            let normalized_table = target_table.to_ascii_lowercase();
            let exact_table =
                normalized_query
                    .match_indices(&normalized_table)
                    .any(|(start, found)| {
                        let before = normalized_query[..start].chars().next_back();
                        let after = normalized_query[start + found.len()..].chars().next();
                        let identifier = |c: Option<char>| {
                            c.is_some_and(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '$')
                        };
                        !identifier(before) && !identifier(after)
                    });
            if !exact_table {
                continue;
            }
            if r.get(1)
                .map(|p| p.contains("FOLLOW_BASE_TABLE"))
                .unwrap_or(false)
            {
                blocking.push(name);
            } else {
                others.push(name);
            }
        }
        if !blocking.is_empty() {
            let msg = format!(
                "目标表 {target} 是分区物化视图 {} 的基表：自动加列会让这些 MV 进入 SCHEMA_CHANGE 且不会自愈；\
                 本次已停止自动加列。请先处理这些 MV（停用/重建），或手工执行 ALTER 后再运行。",
                blocking.join("、")
            );
            event(&state.db, run_id, "error", Some(&target), &msg).await;
            anyhow::bail!(msg);
        }
        if !others.is_empty() {
            let msg = format!(
                "目标表 {target} 检测到物化视图 {}；自动加列完成后请刷新并确认 State=NORMAL。",
                others.join("、")
            );
            tracing::warn!("{msg}");
        }
    }

    let mut added: Vec<String> = Vec::new();
    for (name, sql) in &plan {
        match crate::meta::mysql::exec(dst, sql).await {
            Ok(_) => {
                // Doris 的 ADD COLUMN 是 schema change，DDL 返回成功不等于列已对 stream load 可见
                // （轻量 schema change 通常 1–2 秒完成，也可能排队）。等新列在 information_schema
                // 出现后再继续，否则紧接的 stream load 可能报 unknown column。
                let deadline = std::time::Instant::now() + Duration::from_secs(60);
                loop {
                    let now = crate::meta::columns(dst, target_db, target_table)
                        .await
                        .map_err(|e| {
                            anyhow!("读取目标表 {target} 的 Schema Change 状态失败：{e:#}")
                        })?;
                    if now.iter().any(|c| c.name.eq_ignore_ascii_case(name)) {
                        break;
                    }
                    if std::time::Instant::now() >= deadline {
                        let msg = format!(
                            "目标表 {target} 已执行 ADD COLUMN `{name}`，但 60 秒内目标表仍未出现该列\
                             （可能仍在后台 Schema Change）；请稍后重试，重试会幂等跳过已存在的列。"
                        );
                        event(&state.db, run_id, "error", Some(&target), &msg).await;
                        anyhow::bail!(msg);
                    }
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                tracing::info!(run_id, "目标表 {target} 自动加列 `{name}` 已生效");
                added.push(name.clone());
            }
            Err(e) => {
                // 两个运行并发补同一列时，后到者会收到 duplicate column；重读确认已存在即视为成功。
                let now = crate::meta::columns(dst, target_db, target_table)
                    .await
                    .map_err(|check| anyhow!("自动加列报错后无法确认目标表 {target} 的列状态（原始错误：{e:#}，核验错误：{check:#}）"))?;
                if now.iter().any(|c| c.name.eq_ignore_ascii_case(name)) {
                    tracing::info!(
                        run_id,
                        "目标表 {target} 的 `{name}` 已由并发运行补上，按成功处理"
                    );
                    added.push(name.clone());
                    continue;
                }
                let msg = format!("目标表 {target} 自动加列 `{name}` 失败：{e:#}");
                event(&state.db, run_id, "error", Some(&target), &msg).await;
                anyhow::bail!(msg);
            }
        }
    }
    let names = added
        .iter()
        .map(|n| format!("`{n}`"))
        .collect::<Vec<_>>()
        .join("、");
    let msg = format!(
        "源表新增字段 → 目标表 {target} 已自动加列 {names}（仅新增可空列，不改已有列类型、不删列）"
    );
    tracing::info!(run_id, "{msg}");
    event(&state.db, run_id, "info", Some(&target), &msg).await;
    if let Ok(rows) = crate::meta::mysql::query_rows(dst, &mv_sql).await {
        let others: Vec<String> = rows
            .iter()
            .filter_map(|r| r.first().cloned())
            .filter(|n| !n.trim().is_empty())
            .collect();
        if !others.is_empty() {
            event(
                &state.db,
                run_id,
                "warn",
                Some(&target),
                &format!(
                    "目标表 {target} 检测到物化视图 {}；请刷新并确认 State=NORMAL。",
                    others.join("、")
                ),
            )
            .await;
        }
    }
    Ok(())
}

/// 原生引擎的一次表级任务：按勾选字段建目标表（IF NOT EXISTS）+ 组装 Spec
async fn native_spec(
    state: &AppState,
    ri: &RenderInput,
    run_id: i64,
    run_table_id: i64,
    src_conn_id: i64,
    dst_conn_id: i64,
) -> anyhow::Result<crate::engine::native::Spec> {
    use crate::engine::native::{default_chunk_bytes, default_uploaders, Spec};
    let src = crate::api::connections::load_cfg(&state.db, src_conn_id)
        .await
        .map_err(|e| anyhow!(e.message))?;
    let dst = crate::api::connections::load_cfg(&state.db, dst_conn_id)
        .await
        .map_err(|e| anyhow!(e.message))?;

    let all = crate::meta::columns(&src, &ri.src_schema, &ri.src_table).await?;
    let (src_cols, mut dst_cols, ddl_cols): (
        Vec<String>,
        Vec<String>,
        Vec<crate::meta::ColumnInfo>,
    ) = if ri.all_columns || ri.columns.is_empty() {
        let names = all.iter().map(|c| c.name.clone()).collect::<Vec<_>>();
        (names.clone(), names, all.clone())
    } else {
        let mut picked = Vec::new();
        for c in &ri.columns {
            if let Some(ci) = all.iter().find(|x| x.name == c.src) {
                let mut target = ci.clone();
                target.name = c.dst.clone();
                picked.push(target);
            }
        }
        if picked.len() != ri.columns.len() {
            anyhow::bail!("字段映射引用了源表中不存在的列，已停止建表和写入，请刷新字段映射");
        }
        (
            ri.columns.iter().map(|c| c.src.clone()).collect(),
            ri.columns.iter().map(|c| c.dst.clone()).collect(),
            picked,
        )
    };
    if src_cols.is_empty() {
        anyhow::bail!("没有可同步的字段");
    }

    // 派生列：CSV 列序 = 源列 + 派生列，所以目标列名、建表列、源端表达式三处
    // 都要按同样的顺序补齐；任何一处漏了，stream load 的列数就对不上。
    let mut extra_exprs: Vec<(String, String)> = Vec::new();
    let mut ddl_cols = ddl_cols;
    for e in &ri.extra_cols {
        let name = e.name.trim().to_string();
        let expr = e.expr.trim().to_string();
        if name.is_empty() || expr.is_empty() {
            continue;
        }
        if dst_cols.iter().any(|c| c.eq_ignore_ascii_case(&name)) {
            anyhow::bail!("派生列 {name} 与源表已有列重名");
        }
        dst_cols.push(name.clone());
        extra_exprs.push((name.clone(), expr));
        let pos = ddl_cols.len() as i32 + 1;
        ddl_cols.push(crate::meta::ColumnInfo {
            name,
            data_type: "VARCHAR".into(),
            nullable: false,
            position: pos,
            length: Some(16),
            scale: None,
            key: None,
            comment: Some("DATA2X 派生列".into()),
        });
    }

    let pk = crate::meta::primary_key(&src, &ri.src_schema, &ri.src_table)
        .await
        .map_err(|e| anyhow!("读取源表主键失败，已停止建表和写入：{e:#}"))?;
    let selected: std::collections::HashSet<String> =
        src_cols.iter().map(|s| s.to_ascii_lowercase()).collect();
    let missing: Vec<&String> = pk
        .iter()
        .filter(|k| !selected.contains(&k.to_ascii_lowercase()))
        .collect();
    if !missing.is_empty() {
        anyhow::bail!(
            "字段映射未包含源表完整主键：{}；已停止写入",
            missing
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join("、")
        );
    }
    // 自动补列：把「这次实际会同步的目标列」和源列元数据一一对齐。
    // - all_columns（常见默认）→ 源表所有列 + 派生列；源表新增的字段会自动出现在这里。
    // - 手工选列 → 只补映射里选中的目标列；不会擅自把没勾的源表新字段加进目标表。
    let mut desired: Vec<(String, crate::meta::ColumnInfo)> = Vec::new();
    if ri.all_columns || ri.columns.is_empty() {
        for c in &all {
            desired.push((c.name.clone(), c.clone()));
        }
    } else {
        for c in &ri.columns {
            if let Some(ci) = all.iter().find(|x| x.name == c.src) {
                let mut target = ci.clone();
                target.name = c.dst.clone();
                desired.push((c.dst.clone(), target));
            }
        }
    }
    let derived_start = ddl_cols.len().saturating_sub(extra_exprs.len());
    for (j, (name, _)) in extra_exprs.iter().enumerate() {
        if let Some(ci) = ddl_cols.get(derived_start + j) {
            desired.push((name.clone(), ci.clone()));
        }
    }
    let key_dst: Vec<String> = desired
        .iter()
        .filter(|(_, c)| c.key == Some(true) || pk.iter().any(|k| k.eq_ignore_ascii_case(&c.name)))
        .map(|(name, _)| name.clone())
        .collect();
    let (ddl, _notes) = crate::ddl::build(&crate::ddl::DdlInput {
        src_kind: &src.kind,
        target_db: &ri.dst_db,
        target_table: &ri.dst_table,
        columns: &ddl_cols,
        key_columns: &pk
            .iter()
            .map(|k| {
                ri.columns
                    .iter()
                    .find(|m| m.src.eq_ignore_ascii_case(k))
                    .map(|m| m.dst.clone())
                    .unwrap_or_else(|| k.clone())
            })
            .collect::<Vec<_>>(),
        buckets: 8,
    });
    if ddl.trim().is_empty() {
        anyhow::bail!("字段映射无法生成安全的目标表结构，已停止创建和写入");
    }
    // 目标表不存在就建：等价 SeaTunnel 的 CREATE_SCHEMA_WHEN_NOT_EXIST。
    //
    // 为什么必须先查存在性、而不是直接甩 `CREATE TABLE IF NOT EXISTS`：
    // Doris 会先**校验语法与 key 列类型**，再判断表是否存在。源端换个类型（比如 SAP 把
    // MATDOC.KEY1 从 varchar 改成 VARBINARY）之后，生成出来的 DDL 本身就非法
    // （`String Type should not be used in key column[KEY1]`），对已存在的表照样报错，
    // 于是每一次同步都死在「建表」这一步——表明明是好的，数据一行都进不去。
    let exists = crate::meta::table_exists(&dst, &ri.dst_db, &ri.dst_table)
        .await
        .map_err(|e| {
            anyhow!(
                "检查目标表 {}.{} 是否存在失败，已停止建表和写入：{e:#}",
                ri.dst_db,
                ri.dst_table
            )
        })?;
    if !exists && !ri.create_table {
        anyhow::bail!(
            "目标表 {}.{} 不存在，且本表未勾选「自动建表」；
             先建表或勾上自动建表再跑",
            ri.dst_db,
            ri.dst_table
        );
    }
    if exists {
        // 自动建表模式下，目标表以后由任务管理：源表新增字段 → 目标表自动补可空列。
        // 「写入已有表」不自动 ALTER（那是外部管理的表）；手工选列时只补选中但目标表缺的列。
        if ri.create_table {
            if desired.len() != dst_cols.len() {
                anyhow::bail!(
                    "字段映射与源表当前字段不一致：有 {} 个映射列在源表已不存在，\
                     无法核对目标列；请先在任务里刷新字段映射后再运行（不会自动删列）",
                    dst_cols.len().saturating_sub(desired.len())
                );
            }
            ensure_target_columns(
                state,
                &dst,
                &src.kind,
                &ri.dst_db,
                &ri.dst_table,
                &desired,
                &key_dst,
                run_id,
            )
            .await?;
        }
        tracing::debug!("目标表 {}.{} 已存在，跳过建表", ri.dst_db, ri.dst_table);
    } else {
        for stmt in ddl.split(';').map(|s| s.trim()).filter(|s| !s.is_empty()) {
            crate::meta::mysql::exec(&dst, stmt)
                .await
                .map_err(|e| anyhow!("建表失败：{e:#}"))?;
        }
    }

    // ---- 落盘缓冲 + 并发切片 ----
    //
    // 落盘目录按「源表 → 目标表」固定（不含 run_id）：进程崩了以后，下一次运行
    // 还能在这个目录里找到没 ack 的 part，重放给 Doris，不必回 HANA 重拉。
    let spool_dir = crate::engine::native::spool_dir_for(
        Some(src_conn_id),
        Some(dst_conn_id),
        &ri.src_schema,
        &ri.src_table,
        &ri.dst_db,
        &ri.dst_table,
    );

    // 并发切片只在「整表同步」时做：带 WHERE 的任务数据量本来就被窗口切小了，
    // 再按年份切一遍只会让每个 reader 重复扫同一批分区。
    let mut slices: Vec<crate::engine::native::Slice> = Vec::new();
    let full_load = ri
        .where_condition
        .as_ref()
        .map(|w| w.trim().is_empty())
        .unwrap_or(true);
    if spool_dir.is_some()
        && full_load
        && crate::engine::native::readers() > 1
        && crate::engine::source::is_hana(&src.kind)
    {
        let cfg = src.clone();
        let (sch, tab) = (ri.src_schema.clone(), ri.src_table.clone());
        let found =
            tokio::task::spawn_blocking(move || crate::meta::hana::slice_plan(&cfg, &sch, &tab))
                .await
                .unwrap_or(Ok(None));
        if let Ok(Some(plan)) = found {
            for it in plan.items {
                slices.push(crate::engine::native::Slice {
                    label: it.label,
                    predicate: it.predicate,
                });
            }
            tracing::info!(
                "[{}.{}] 按 {} 切成 {} 个并发切片",
                ri.src_schema,
                ri.src_table,
                plan.label,
                slices.len()
            );
        }
    }

    Ok(Spec {
        run_id,
        run_table_id,
        src_conn_id: Some(src_conn_id),
        dst_conn_id: Some(dst_conn_id),
        src,
        dst: crate::engine::doris::DorisTarget {
            host: dst.host.clone(),
            port: crate::meta::doris_http_port(&dst),
            user: dst.username.clone(),
            password: dst.password.clone(),
            db: ri.dst_db.clone(),
            tls: crate::engine::doris::DorisTls::from_parts(
                dst.doris_scheme.as_deref(),
                dst.doris_tls_verify,
                dst.doris_be_hosts.as_deref(),
                dst.doris_ca_pem.as_deref(),
            ),
        },
        src_schema: ri.src_schema.clone(),
        src_table: ri.src_table.clone(),
        dst_table: ri.dst_table.clone(),
        src_columns: src_cols,
        dst_columns: dst_cols,
        where_condition: conf::where_clause(ri),
        uploaders: default_uploaders(ri.parallelism),
        chunk_bytes: default_chunk_bytes(),
        spool_dir,
        slices,
        readers: crate::engine::native::readers(),
        extra_exprs,
    })
}

/// 按当前引擎提交一张表：原生返回 run_table.id 作为 key，SeaTunnel 返回 jobId
#[allow(clippy::too_many_arguments)]
async fn launch(
    state: &AppState,
    ri: &RenderInput,
    run_id: i64,
    run_table_id: i64,
    src_conn_id: i64,
    dst_conn_id: i64,
    st_name: &str,
    prepared: Option<crate::engine::native::Spec>,
) -> anyhow::Result<(Option<String>, Option<i64>)> {
    if state.cfg.engine == "native" {
        let spec = match prepared {
            Some(spec) => spec,
            None => native_spec(state, ri, run_id, run_table_id, src_conn_id, dst_conn_id).await?,
        };
        let h = state.native.start(spec).await;
        Ok((None, Some(h.key)))
    } else {
        if !ri.extra_cols.is_empty() {
            anyhow::bail!(
                "派生列只在原生引擎（native）上支持，当前引擎是 {}；请把 DATA2X_ENGINE 改成 native",
                state.cfg.engine
            );
        }
        let cfgv = conf::build(ri);
        let sid = state.st.submit(st_name, &cfgv).await?;
        Ok((Some(sid), None))
    }
}

async fn finalize(state: &AppState, run_id: i64, err: Option<&str>, owner: &str) -> bool {
    let rows =
        sqlx::query("SELECT status, COUNT(*) AS c FROM run_table WHERE run_id = ? GROUP BY status")
            .bind(run_id)
            .fetch_all(&state.db)
            .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(e) => {
            tracing::error!("run {run_id} finalize 状态汇总失败：{e:#}");
            return false;
        }
    };
    let expected: i64 = match sqlx::query_scalar("SELECT total_tables FROM run WHERE id = ?")
        .bind(run_id)
        .fetch_optional(&state.db)
        .await
    {
        Ok(Some(n)) => n,
        Ok(None) => return false,
        Err(e) => {
            tracing::error!("run {run_id} finalize 读取预期表数失败：{e:#}");
            return false;
        }
    };
    let mut ok = 0i64;
    let mut failed = 0i64;
    let mut stopped = 0i64;
    for r in &rows {
        let s: String = r.get("status");
        let c: i64 = r.get("c");
        match s.as_str() {
            "SUCCEEDED" => ok = c,
            "FAILED" => failed = c,
            "STOPPED" => stopped = c,
            "PENDING" | "RUNNING" => failed += c,
            _ => {}
        }
    }
    if ok + failed + stopped != expected || expected <= 0 {
        tracing::error!(
            "run {run_id} finalize 表数不完整：预期 {expected}，终态统计 {}",
            ok + failed + stopped
        );
        return false;
    }
    let status = if err.is_some() || failed > 0 {
        "FAILED"
    } else if stopped > 0 {
        "STOPPED"
    } else {
        "SUCCEEDED"
    };
    // 运行级也要留一句人话：列表页只有 run 这一行，message 空着就只剩「失败」两个字，
    // 得点进去才知道为什么。这里取第一张失败表的原因（截断，详情看表级 message）。
    let summary: Option<String> = match err {
        Some(e) => Some(e.to_string()),
        None if failed > 0 => sqlx::query_scalar::<_, String>(
            "SELECT COALESCE(NULLIF(TRIM(message),''), target_table) FROM run_table \
             WHERE run_id = ? AND status = 'FAILED' ORDER BY id LIMIT 1",
        )
        .bind(run_id)
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None)
        .map(|m| {
            let one = m.replace(['\r', '\n'], " ");
            if one.chars().count() > 240 {
                let t: String = one.chars().take(240).collect();
                format!("{t}…")
            } else {
                one
            }
        }),
        None => None,
    };
    // P1-07 fencing：只有当前 owner 且仍为 RUNNING 时才允许落最终状态；
    // 被租约回收接管（或状态已被回收者改成 FAILED）的 run 不会被旧执行器覆盖。
    let updated = sqlx::query(
        "UPDATE run SET status=?, ok_tables=?, failed_tables=?, finished_at=?, message=?, lease_until=0 \
         WHERE id=? AND owner=? AND status='RUNNING'",
    )
    .bind(status)
    .bind(ok)
    .bind(failed)
    .bind(now())
    .bind(&summary)
    .bind(run_id)
    .bind(owner)
    .execute(&state.db)
    .await;
    match updated {
        Ok(r) if r.rows_affected() == 1 => {}
        Ok(_) => {
            tracing::warn!(
                "run {run_id} finalize 被 fencing 拒绝：owner 不匹配或已不再 RUNNING（owner={owner}）"
            );
            return false;
        }
        Err(e) => {
            tracing::error!("run {run_id} finalize 写入失败：{e:#}");
            return false;
        }
    }

    event(
        &state.db,
        run_id,
        if status == "SUCCEEDED" {
            "info"
        } else {
            "warn"
        },
        None,
        &format!("运行结束：{status}（成功 {ok} / 失败 {failed} / 停止 {stopped}）"),
    )
    .await;

    alert(state, run_id, status).await;
    // 推送通知（企业微信等）：自己 spawn，失败只写日志，绝不影响运行结果
    crate::notify_client::after_run(state.clone(), run_id);
    true
}

async fn alert(state: &AppState, run_id: i64, status: &str) {
    let Some(url) = state.cfg.webhook.clone() else {
        return;
    };
    let row = sqlx::query(
        "SELECT r.job_id, j.name, j.notify FROM run r JOIN job j ON j.id = r.job_id WHERE r.id = ?",
    )
    .bind(run_id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();
    let Some(row) = row else { return };
    let name: String = row.get("name");
    let job_notify: Option<String> = row.get("notify");

    // 任务级配置优先，其次看全局 DATA2X_WEBHOOK_ON
    let policy = job_notify
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| state.cfg.webhook_on.clone());
    let send = match policy.trim().to_ascii_lowercase().as_str() {
        "none" | "off" | "never" => false,
        // 兼容 all / always 两种写法（界面用 all，环境变量习惯写 always）
        "all" | "always" | "both" => true,
        _ => status == "FAILED",
    };
    if !send {
        return;
    }

    let mut text = format!(
        "【Data2X】任务「{name}」{}({})\n",
        if status == "FAILED" {
            "运行失败"
        } else {
            "运行完成"
        },
        status
    );
    let bad: Vec<String> = sqlx::query_scalar(
        "SELECT target_table || ': ' || COALESCE(message,'失败') FROM run_table WHERE run_id=? AND status='FAILED'",
    )
    .bind(run_id)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    if !bad.is_empty() {
        text.push_str(&bad.join("\n"));
    } else {
        let n: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(rows_written),0) FROM run_table WHERE run_id=?",
        )
        .bind(run_id)
        .fetch_one(&state.db)
        .await
        .unwrap_or(0);
        text.push_str(&format!("写入 {n} 行"));
    }
    let body = if state.cfg.webhook_kind == "dingtalk" {
        json!({ "msgtype": "text", "text": { "content": text } })
    } else if state.cfg.webhook_kind == "feishu" {
        json!({ "msg_type": "text", "content": { "text": text } })
    } else {
        json!({ "text": text })
    };
    let cli = web_cli();
    match cli
        .post(&url)
        .json(&body)
        .timeout(Duration::from_secs(10))
        .send()
        .await
    {
        Ok(_) => {
            event(&state.db, run_id, "info", None, "已发送运行告警").await;
        }
        Err(e) => {
            event(
                &state.db,
                run_id,
                "warn",
                None,
                &format!("告警发送失败: {e:#}"),
            )
            .await;
        }
    }
}

/// 告警用的 HTTP 客户端。每次 new 一个会丢掉连接池和 TLS 会话缓存，
/// 连续几十次告警时开销明显；Client 内部是 Arc，clone 很便宜。
fn web_cli() -> reqwest::Client {
    static C: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    C.get_or_init(reqwest::Client::new).clone()
}

/// 供 API 使用：等这条运行真正结束（`run` 不再是 RUNNING/PENDING）且本进程引擎已清掉
/// 在跑标记（BE-04）。
///
/// 为什么不能只看 `state.running`：拆分部署下同步实际跑在 executor，control 的内存
/// 标记恒为空，只看内存会立即返回、然后再次撞上 job_active。这里同时查共享 DB 的
/// `run` 状态（`run_id > 0` 时按该 run，另按 job 查活动运行兜底）与本进程 running 标记。
pub async fn wait_idle(state: &AppState, run_id: i64, job_id: i64) {
    wait_idle_for(state, run_id, job_id, Duration::from_secs(60)).await;
}

/// 带超时的 `wait_idle`（CR-002：`run_now` 只对 RUNNING 尾部竞态做 ≤5s 短等待）。
pub async fn wait_idle_for(state: &AppState, run_id: i64, job_id: i64, max_wait: Duration) {
    let deadline = std::time::Instant::now() + max_wait;
    loop {
        if !run_is_active(state, run_id, job_id).await {
            return;
        }
        if std::time::Instant::now() >= deadline {
            return;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// 共享 DB 中该 run / 该 job 是否仍有 RUNNING/PENDING 运行，或本进程仍持有在跑标记。
pub async fn run_is_active(state: &AppState, run_id: i64, job_id: i64) -> bool {
    let active: i64 = if run_id > 0 {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM run WHERE (id = ? AND status IN ('RUNNING','PENDING')) \
             OR (job_id = ? AND status IN ('RUNNING','PENDING'))",
        )
        .bind(run_id)
        .bind(job_id)
        .fetch_one(&state.db)
        .await
        .unwrap_or(1)
    } else {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM run WHERE job_id = ? AND status IN ('RUNNING','PENDING')",
        )
        .bind(job_id)
        .fetch_one(&state.db)
        .await
        .unwrap_or(1)
    };
    let mem = state.running.lock().await.contains(&job_id);
    active > 0 || mem
}

/// 供 API 使用：拿一条运行里失败的 job_table id
pub async fn failed_table_ids(db: &sqlx::SqlitePool, run_id: i64) -> anyhow::Result<Vec<i64>> {
    let rows: Vec<i64> = sqlx::query_scalar(
        "SELECT job_table_id FROM run_table WHERE run_id = ? AND status IN ('FAILED','STOPPED')",
    )
    .bind(run_id)
    .fetch_all(db)
    .await?;
    Ok(rows)
}

#[cfg(all(
    test,
    feature = "svc_control",
    feature = "svc_dataapi",
    feature = "svc_executor"
))]
mod tests {
    use super::*;
    use crate::state::Settings;
    use std::sync::Arc;

    fn precheck_off() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| std::env::set_var("DATA2X_PRECHECK", "off"));
    }

    fn settings(role: &str, executor_url: Option<&str>) -> Arc<Settings> {
        Arc::new(Settings {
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
            role: role.into(),
            internal_token: "test-token-0123456789abcdef0123456789abcdef".into(),
            executor_url: executor_url.map(str::to_string),
            notify_url: None,
            deps: vec![],
            auth_on: false,
            session_hours: 1,
        })
    }

    fn build_state(db: sqlx::SqlitePool, role: &str, executor_url: Option<&str>) -> AppState {
        precheck_off();
        AppState {
            db,
            st: crate::engine::seatunnel::StClient::new("http://127.0.0.1:1".to_string()),
            native: Arc::new(crate::engine::native::Hub::new()),
            running: Default::default(),
            sem: Arc::new(tokio::sync::Semaphore::new(1)),
            gate: Arc::new(crate::engine::resource::Gate::new()),
            limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
            cfg: settings(role, executor_url),
        }
    }

    async fn fresh_db(tag: &str) -> (sqlx::SqlitePool, String) {
        // 用工作区内的临时目录，避免受限环境中 TEMP 短路径导致 SQLite 打不开文件。
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../data/_testtmp/be-queue-tests");
        std::fs::create_dir_all(&dir).ok();
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let path = dir.join(format!("{}-{}-{}.db", tag, std::process::id(), n));
        let _ = std::fs::remove_file(&path);
        let p = path.to_string_lossy().to_string();
        let db = crate::db::open(&p).await.expect("open test db");
        (db, p)
    }

    /// 固定一组共享资源：源 hana://127.0.0.1:1/t → 目标 doris://192.0.2.1:3306/ods。
    /// 目标地址用不可路由的 TEST-NET-1，保证测试里被派发的 execute 不会真的写库/快速失败
    /// 干扰“已启动”断言。
    async fn seed_conns(db: &sqlx::SqlitePool) {
        let ts = crate::db::now();
        for (id, name, kind, host, port, database) in [
            (1i64, "src-be", "hana", "127.0.0.1", 1i64, "T"),
            (2i64, "dst-be", "doris", "192.0.2.1", 3306i64, "ODS"),
        ] {
            sqlx::query(
                "INSERT OR IGNORE INTO conn (id, name, kind, host, port, database, username, password, created_at, updated_at) \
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
            .execute(db)
            .await
            .expect("seed conn");
        }
    }

    async fn seed_job(db: &sqlx::SqlitePool, name: &str) -> (i64, i64) {
        seed_conns(db).await;
        let ts = crate::db::now();
        let job_id: i64 = sqlx::query_scalar(
            "INSERT INTO job (name, source_conn_id, target_conn_id, target_db, created_at, updated_at) \
             VALUES (?, 1, 2, 'ODS', ?, ?) RETURNING id",
        )
        .bind(name)
        .bind(&ts)
        .bind(&ts)
        .fetch_one(db)
        .await
        .expect("seed job");
        let jt: i64 = sqlx::query_scalar(
            "INSERT INTO job_table (job_id, source_schema, source_table, target_table, load_mode, created_at, updated_at) \
             VALUES (?, 'S', 'T', 'TT', 'full', ?, ?) RETURNING id",
        )
        .bind(job_id)
        .bind(&ts)
        .bind(&ts)
        .fetch_one(db)
        .await
        .expect("seed job_table");
        (job_id, jt)
    }

    async fn insert_run(
        db: &sqlx::SqlitePool,
        job_id: i64,
        status: &str,
        priority: i64,
        tables: Option<&str>,
        queued_at: &str,
        owner: Option<&str>,
    ) -> i64 {
        sqlx::query_scalar(
            "INSERT INTO run (job_id, trigger, status, total_tables, ok_tables, failed_tables, params, started_at, queued_at, priority, tables, owner) \
             VALUES (?, 'manual', ?, 1, 0, 0, NULL, ?, ?, ?, ?, ?) RETURNING id",
        )
        .bind(job_id)
        .bind(status)
        .bind(queued_at)
        .bind(queued_at)
        .bind(priority)
        .bind(tables)
        .bind(owner)
        .fetch_one(db)
        .await
        .expect("insert run")
    }

    async fn run_status(db: &sqlx::SqlitePool, run_id: i64) -> String {
        sqlx::query_scalar("SELECT status FROM run WHERE id = ?")
            .bind(run_id)
            .fetch_one(db)
            .await
            .expect("read run status")
    }

    /// BE-03：撞上已有 PENDING 时绝不修改旧行 priority/tables，返回结构化 job_active；
    /// 维护窗口内旧行仍按原优先级留在队列，不会被提前派发。
    #[tokio::test]
    async fn be03_conflict_never_bumps_or_rewrites_existing_pending_run() {
        let (db, _path) = fresh_db("be03").await;
        let (job, jt) = seed_job(&db, "j-be03").await;
        let old = insert_run(
            &db,
            job,
            "PENDING",
            0,
            None,
            "2026-01-01T00:00:00+08:00",
            None,
        )
        .await;
        let state = build_state(db.clone(), "executor", None);

        let err = start_with_priority(state.clone(), job, "manual", Some(vec![jt]), None, 100)
            .await
            .expect_err("撞上 PENDING 必须返回冲突");
        let se = crate::engine::queue::start_error(&err).expect("必须是结构化 StartError");
        assert!(se.is_job_active(), "code 应为 job_active: {se:?}");
        assert_eq!(se.existing_run_id, Some(old));
        assert_eq!(se.existing_status.as_deref(), Some("PENDING"));

        // 旧行未被篡改：priority 仍 0、tables 仍 NULL、状态仍 PENDING、没有新增 run。
        let (prio, tables): (i64, Option<String>) =
            sqlx::query_as("SELECT priority, tables FROM run WHERE id = ?")
                .bind(old)
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!(prio, 0, "不得把旧 PENDING 抬到维护优先级");
        assert_eq!(tables, None, "不得改写旧 run 的 tables");
        let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM run WHERE job_id = ?")
            .bind(job)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(total, 1, "冲突不得插入新 run");
        assert_eq!(run_status(&db, old).await, "PENDING");

        // 结构化 HTTP 映射：409 + code=job_active + existing_run_id。
        let api = crate::engine::queue::start_error_to_api(err);
        assert_eq!(api.status, axum::http::StatusCode::CONFLICT);
        assert_eq!(api.code.as_deref(), Some("job_active"));
        assert_eq!(api.existing_run_id, Some(old));

        // 维护窗口内：priority=0 的旧行不得被派发。
        dispatch_pending_with(&state, true).await;
        assert_eq!(run_status(&db, old).await, "PENDING");
        assert!(state.running.try_lock().unwrap().is_empty());
        let leases: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM resource_lease")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(leases, 0);
    }

    /// BE-06：两个独立连接池/AppState 同时触发同一 job，只能产生 1 条活动 run，
    /// 失败方拿到结构化 job_active 且 existing_run_id 指向成功方。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn be06_concurrent_enqueue_from_two_pools_creates_single_active_run() {
        let (db, path) = fresh_db("be06").await;
        let (job, _jt) = seed_job(&db, "j-be06").await;
        let db2 = crate::db::open(&path).await.expect("second pool");
        let s1 = build_state(db.clone(), "executor", None);
        let s2 = build_state(db2, "executor", None);

        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let f1 = {
            let s = s1.clone();
            let b = barrier.clone();
            async move {
                b.wait().await;
                start_with_priority(s, job, "manual", None, None, 0).await
            }
        };
        let f2 = {
            let s = s2.clone();
            let b = barrier.clone();
            async move {
                b.wait().await;
                start_with_priority(s, job, "manual", None, None, 0).await
            }
        };
        let (r1, r2) = tokio::join!(f1, f2);
        let ok: Vec<i64> = [&r1, &r2]
            .iter()
            .filter_map(|r| r.as_ref().ok().copied())
            .collect();
        let errs: Vec<&anyhow::Error> =
            [&r1, &r2].iter().filter_map(|r| r.as_ref().err()).collect();
        assert_eq!(ok.len(), 1, "只能有一个成功: r1={r1:?} r2={r2:?}");
        assert_eq!(errs.len(), 1, "另一个必须是冲突: r1={r1:?} r2={r2:?}");
        let se = crate::engine::queue::start_error(errs[0]).expect("结构化 StartError");
        assert!(se.is_job_active());
        assert_eq!(se.existing_run_id, Some(ok[0]), "冲突必须带成功者 run_id");

        let active: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM run WHERE job_id = ? AND status IN ('RUNNING','PENDING')",
        )
        .bind(job)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(active, 1, "库中最多 1 条活动 run");
        assert_eq!(run_status(&db, ok[0]).await, "PENDING");
    }

    /// BE-01 + BE-10：STOPPED 运行未确认退出前其资源租约不被 reconcile 提前删除，
    /// 同资源 PENDING 不被派发；确认退出并释放租约后才可启动，且 promote 时写真实开始时间。
    #[tokio::test(flavor = "current_thread")]
    async fn be01_stopped_run_keeps_lease_until_confirmed_and_blocks_same_resource() {
        let (db, _path) = fresh_db("be01").await;
        let (job_old, _jt1) = seed_job(&db, "j-old").await;
        let (job_new, _jt2) = seed_job(&db, "j-new").await;
        let keys = crate::engine::resource::keys_of(&db, job_old)
            .await
            .unwrap();
        assert_eq!(keys.len(), 1);

        let stopped = insert_run(
            &db,
            job_old,
            "STOPPED",
            0,
            None,
            "2026-01-01T00:00:00+08:00",
            Some("old-exec"),
        )
        .await;
        let until = crate::engine::lease::now_ms() + 60_000;
        sqlx::query(
            "INSERT INTO resource_lease (res_key, run_id, owner, lease_until, acquired_at) VALUES (?,?,?,?,?)",
        )
        .bind(keys[0].storage_key())
        .bind(stopped)
        .bind("old-exec")
        .bind(until)
        .bind(crate::engine::lease::now_ms())
        .execute(&db)
        .await
        .unwrap();

        let pending = insert_run(
            &db,
            job_new,
            "PENDING",
            0,
            None,
            "2026-01-02T00:00:00+08:00",
            None,
        )
        .await;
        let state = build_state(db.clone(), "executor", None);

        dispatch_pending_with(&state, false).await;
        assert_eq!(
            run_status(&db, pending).await,
            "PENDING",
            "STOPPED 未确认退出前同资源 PENDING 不得被派发"
        );
        let holder: i64 = sqlx::query_scalar("SELECT run_id FROM resource_lease WHERE res_key = ?")
            .bind(keys[0].storage_key())
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(holder, stopped, "STOPPED 的租约必须保留到确认退出/过期");
        assert!(state.running.try_lock().unwrap().is_empty());

        // 模拟底层线程确认退出后的 release_run：租约删除、下一任务可派发。
        crate::engine::lease::release_run(&db, stopped, "old-exec")
            .await
            .unwrap();
        dispatch_pending_with(&state, false).await;

        assert_eq!(run_status(&db, pending).await, "RUNNING");
        let running = state.running.try_lock().unwrap();
        assert!(running.contains(&job_new), "释放后同资源 PENDING 应被启动");
        drop(running);

        // BE-10：queued_at 保留入队时间，started_at 在 promote 时写成真实开始时间。
        let (queued, started): (Option<String>, String) =
            sqlx::query_as("SELECT queued_at, started_at FROM run WHERE id = ?")
                .bind(pending)
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!(
            queued.as_deref(),
            Some("2026-01-02T00:00:00+08:00"),
            "queued_at 不得被 promote 覆盖"
        );
        assert_ne!(
            started, "2026-01-02T00:00:00+08:00",
            "RUNNING 后 started_at 应为真实开始时间"
        );
    }

    /// BE-08：run.tables 非法 JSON / 空数组一律 fail-closed 标 FAILED，不派发、不降级全表。
    #[tokio::test(flavor = "current_thread")]
    async fn be08_corrupt_run_tables_fails_run_without_acquiring_lease() {
        assert!(
            parse_run_tables(None).unwrap().is_none(),
            "只有 SQL NULL 表示全表"
        );
        assert!(parse_run_tables(Some("null".into())).is_err());
        assert!(parse_run_tables(Some("[]".into())).is_err());
        assert!(parse_run_tables(Some("".into())).is_err());
        assert!(parse_run_tables(Some("[\"bad\"".into())).is_err());
        assert_eq!(
            parse_run_tables(Some("[3,1]".into())).unwrap(),
            Some(vec![3, 1])
        );

        let (db, _path) = fresh_db("be08-tables").await;
        let (job, _jt) = seed_job(&db, "j-be08-tables").await;
        let bad = insert_run(
            &db,
            job,
            "PENDING",
            0,
            Some("[\"bad\""),
            "2026-01-01T00:00:00+08:00",
            None,
        )
        .await;
        let state = build_state(db.clone(), "executor", None);
        dispatch_pending_with(&state, false).await;
        assert_eq!(run_status(&db, bad).await, "FAILED");
        let msg: Option<String> = sqlx::query_scalar("SELECT message FROM run WHERE id = ?")
            .bind(bad)
            .fetch_one(&db)
            .await
            .unwrap();
        assert!(
            msg.as_deref().unwrap_or("").contains("run.tables"),
            "FAILED 原因应写明 run.tables: {msg:?}"
        );
        let leases: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM resource_lease")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(leases, 0, "损坏的 run 不得抢租约");
        assert!(state.running.try_lock().unwrap().is_empty());
    }

    /// BE-08：columns 非空但非法 JSON → 该表 immediately FAILED（0 源/目标查询），
    /// 不再按“全列”同步。
    #[tokio::test]
    async fn be08_invalid_columns_fails_table_before_any_source_or_target_io() {
        let (db, _path) = fresh_db("be08-cols").await;
        let (job, jt) = seed_job(&db, "j-be08-cols").await;
        sqlx::query("UPDATE job_table SET columns = ? WHERE id = ?")
            .bind("[\"bad\"")
            .bind(jt)
            .execute(&db)
            .await
            .unwrap();
        let ts = "2026-01-01T00:00:00+08:00";
        let run_id = insert_run(&db, job, "RUNNING", 0, None, ts, Some("test-owner")).await;
        let state = build_state(db.clone(), "executor", None);
        let lost = Arc::new(AtomicBool::new(false));
        execute(state.clone(), job, run_id, None, "test-owner".into(), lost)
            .await
            .expect("execute 应把表标 FAILED 后正常收尾");

        let (st, msg): (String, Option<String>) = sqlx::query_as(
            "SELECT status, message FROM run_table WHERE run_id = ? ORDER BY id LIMIT 1",
        )
        .bind(run_id)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(st, "FAILED");
        assert!(
            msg.as_deref().unwrap_or("").contains("columns"),
            "失败原因应指向 columns 字段: {msg:?}"
        );
        assert_eq!(
            run_status(&db, run_id).await,
            "FAILED",
            "run 应汇总为 FAILED"
        );
    }

    /// BE-02：非本地执行角色（control，即使没配 executor_url）调用 dispatch_pending
    /// 直接返回：不抢租约、不启动、不消费全局 PENDING。
    #[tokio::test(flavor = "current_thread")]
    async fn be02_control_role_never_dispatches_global_pending_locally() {
        for (role, url) in [
            ("control", Some("http://127.0.0.1:1")),
            ("control", None),
            ("notify", None),
            ("dataapi", None),
        ] {
            let (db, _path) = fresh_db("be02").await;
            let (job, _jt) = seed_job(&db, "j-be02").await;
            let p = insert_run(
                &db,
                job,
                "PENDING",
                100,
                None,
                "2026-01-01T00:00:00+08:00",
                None,
            )
            .await;
            let state = build_state(db.clone(), role, url);
            assert!(!local_execution_allowed(&state));
            dispatch_pending_with(&state, false).await;
            assert_eq!(run_status(&db, p).await, "PENDING", "{role} 不得本地派发");
            assert!(state.running.try_lock().unwrap().is_empty());
            let leases: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM resource_lease")
                .fetch_one(&db)
                .await
                .unwrap();
            assert_eq!(leases, 0, "{role} 不得抢租约");
        }
    }

    /// BE-05：前 50 条普通 PENDING 在维护窗口内被拦，第 51 条 `刷新·*` 维护任务
    /// 必须被 keyset 扫描发现并启动（旧 LIMIT 50 + !started break 会确定性饥饿）。
    #[tokio::test(flavor = "current_thread")]
    async fn be05_51st_maintenance_run_behind_50_blocked_pending_is_dispatched() {
        let (db, _path) = fresh_db("be05").await;
        seed_conns(&db).await;
        let mut runs: Vec<(i64, i64)> = Vec::new();
        for i in 0..50 {
            let (job, _jt) = seed_job(&db, &format!("底表-{i}")).await;
            let r = insert_run(
                &db,
                job,
                "PENDING",
                0,
                None,
                "2026-01-01T00:00:00+08:00",
                None,
            )
            .await;
            runs.push((job, r));
        }
        let (job_b, _jtb) = seed_job(&db, "刷新·B").await;
        let run_b = insert_run(
            &db,
            job_b,
            "PENDING",
            0,
            None,
            "2026-01-01T00:00:00+08:00",
            None,
        )
        .await;
        let state = build_state(db.clone(), "executor", None);
        dispatch_pending_with(&state, true).await;

        // 第 51 条必须已启动（RUNNING + running 标记 + 租约）；前 50 条保持 PENDING。
        assert_eq!(
            run_status(&db, run_b).await,
            "RUNNING",
            "第 51 条维护任务应被派发"
        );
        {
            let running = state.running.try_lock().unwrap();
            assert!(running.contains(&job_b), "第 51 条任务应持有在跑标记");
        }
        for (job, r) in &runs {
            assert_eq!(
                run_status(&db, *r).await,
                "PENDING",
                "普通任务应留在队列等待窗口结束"
            );
            assert!(!state.running.try_lock().unwrap().contains(job));
        }
    }

    /// CR-004：STOPPED 等待底层线程退出期间，续租把租约延长到原到期时刻之后；
    /// 另一执行器（新 AppState/连接池）派发同资源 PENDING 仍被挡住，reaper 不回收。
    #[tokio::test(flavor = "current_thread")]
    async fn cr004_refreshed_stopped_lease_blocks_other_executor_dispatch() {
        let (db, path) = fresh_db("cr004").await;
        let (job_old, _jt1) = seed_job(&db, "j-cr004-old").await;
        let (job_new, _jt2) = seed_job(&db, "j-cr004-new").await;
        let keys = crate::engine::resource::keys_of(&db, job_old)
            .await
            .unwrap();
        let now = crate::engine::lease::now_ms();
        let stopped = insert_run(
            &db,
            job_old,
            "STOPPED",
            0,
            None,
            "2026-01-01T00:00:00+08:00",
            Some("exec-a"),
        )
        .await;
        // 初始租约只到 now+1s：不续租的话很快就会过期被 reaper 回收。
        sqlx::query(
            "INSERT INTO resource_lease (res_key, run_id, owner, lease_until, acquired_at) VALUES (?,?,?,?,?)",
        )
        .bind(keys[0].storage_key())
        .bind(stopped)
        .bind("exec-a")
        .bind(now + 1_000)
        .bind(now)
        .execute(&db)
        .await
        .unwrap();
        let pending = insert_run(
            &db,
            job_new,
            "PENDING",
            0,
            None,
            "2026-01-02T00:00:00+08:00",
            None,
        )
        .await;

        // 等待循环按心跳间隔调用 refresh_stopped_lease 续租 120s。
        assert!(
            crate::engine::lease::refresh_stopped_lease(&db, stopped, "exec-a", 120_000, 1)
                .await
                .unwrap()
        );
        // 已过原始到期点（now+5s 观察）仍有效；reaper 不回收。
        let holder = crate::engine::lease::active_holder(&db, &keys[0], now + 5_000)
            .await
            .unwrap()
            .expect("续租后租约应覆盖原始到期点");
        assert!(holder.lease_until > now + 60_000, "{holder:?}");
        let rep = crate::engine::lease::reconcile_expired(&db).await.unwrap();
        assert_eq!(
            rep.leases, 0,
            "续租后的 STOPPED 租约不得被 reaper 回收: {rep:?}"
        );

        // 第二个执行器（独立连接池 + AppState）尝试派发同资源 PENDING：被租约挡住。
        let db2 = crate::db::open(&path).await.unwrap();
        let other = build_state(db2, "executor", None);
        dispatch_pending_with(&other, false).await;
        assert_eq!(
            run_status(&db, pending).await,
            "PENDING",
            "旧 native 线程未退出前，其他执行器不得抢同资源"
        );
        let owner: String =
            sqlx::query_scalar("SELECT owner FROM resource_lease WHERE res_key = ?")
                .bind(keys[0].storage_key())
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!(owner, "exec-a");
        assert!(other.running.try_lock().unwrap().is_empty());
    }

    /// CR-007：只有 HANA 源需要把 WHERE 从 HANA 方言翻译成 Doris 方言；
    /// MySQL 源的 `||`（逻辑 OR）与双引号字符串必须原样保留。
    #[test]
    fn cr007_delete_where_only_translates_hana_sources() {
        // HANA：双引号标识符 → 反引号、`||` → CONCAT（与 params 向量一致）。
        assert_eq!(
            where_for_doris_delete("hana", r#""A" || "B""#),
            "CONCAT(`A`,`B`)"
        );
        assert_eq!(
            where_for_doris_delete("HANA", r#"MANDT='800' AND "VBELN"='1'"#),
            "MANDT='800' AND `VBELN`='1'"
        );
        // MySQL：保持 MySQL 语义，不转 CONCAT、不改写双引号字符串。
        assert_eq!(
            where_for_doris_delete("mysql", r#""a" || "b""#),
            r#""a" || "b""#
        );
        assert_eq!(
            where_for_doris_delete("mysql", r#"status = "active" AND `K` = 1"#),
            r#"status = "active" AND `K` = 1"#
        );
    }
}
