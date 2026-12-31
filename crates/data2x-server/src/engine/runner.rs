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

/// Lease loss means another run may already own the same target/spool. Stop
/// this run's native readers/uploaders before returning, otherwise they keep
/// writing and sharing files with the new run. SeaTunnel has no local cancel,
/// so ask its API to stop as well.
async fn abort_orphan_work(state: &AppState, items: &[Item]) {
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
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while std::time::Instant::now() < deadline {
        let mut all_done = true;
        for key in &native_keys {
            if let Some(handle) = state.native.get(*key).await {
                if !handle.status().0 {
                    all_done = false;
                    break;
                }
            }
        }
        if all_done {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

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

fn table_of(r: &sqlx::sqlite::SqliteRow) -> TableRow {
    let cols: Vec<MappedColumn> = r
        .get::<Option<String>, _>("columns")
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    (
        r.get("id"),
        r.get("source_schema"),
        r.get("source_table"),
        r.get("target_table"),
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
        r.get::<Option<String>, _>("extra_cols")
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default(),
    )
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

static ENQUEUE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static DISPATCH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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
    let run_id = {
        let _enq = ENQUEUE_LOCK.lock().await;
        // 同一任务已有未结束的运行（RUNNING/PENDING）→ 本次触发跳过。
        // 队列里那条会覆盖本轮；不要复用旧 run_id，调用方都在等自己触发的这条。
        let active: Option<(i64, String)> = sqlx::query_as(
            "SELECT id, status FROM run WHERE job_id = ? AND status IN ('RUNNING','PENDING') ORDER BY id LIMIT 1",
        )
        .bind(job_id)
        .fetch_optional(&state.db)
        .await?;
        if let Some((id, st)) = active {
            // 维护/补数请求撞上同一任务的 PENDING 运行：把它在队列里的优先级抬高，
            // 让这次刷新尽快执行；若它已经在 RUNNING，就只能等它跑完。
            if st == "PENDING" && priority > crate::engine::queue::PRIO_NORMAL {
                let bumped = sqlx::query(
                    "UPDATE run SET priority = MAX(priority, ?) WHERE id = ? AND status = 'PENDING'",
                )
                .bind(priority)
                .bind(id)
                .execute(&state.db)
                .await?
                .rows_affected();
                if bumped == 1 {
                    event(
                        &state.db,
                        id,
                        "info",
                        None,
                        &format!("补数/刷新请求把排队中的 run #{id} 优先级提升到 {priority}"),
                    )
                    .await;
                }
            }
            bail!("任务已有未结束的运行（run #{id} {st}），本次跳过");
        }
        // 资源锁计算失败 fail-closed（真正抢锁在派发时按当时配置重算）
        match crate::engine::resource::keys_of(&state.db, job_id).await {
            Ok(k) if !k.is_empty() => {}
            Ok(_) => bail!("资源锁计算失败：任务没有可锁定资源，本次运行已取消（不启动）"),
            Err(e) => bail!("资源锁计算失败，本次运行已取消（不启动）：{e:#}"),
        }
        create_pending_run(
            &state,
            job_id,
            trigger,
            tables.as_deref(),
            params.as_ref(),
            priority,
        )
        .await?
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
    // 空闲且不在维护窗口时立即派发，常见路径仍同步拿到 RUNNING 的 run。
    dispatch_pending(&state).await;
    Ok(run_id)
}

/// 后台派发器：boot 在 all/executor 角色拉起；每秒扫一次持久化队列，
/// 进程重启后 PENDING 的运行仍会继续被派发。
pub fn spawn_dispatcher(state: AppState) {
    tokio::spawn(async move {
        loop {
            dispatch_pending(&state).await;
            tokio::time::sleep(Duration::from_secs(1)).await;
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

/// 派发队列：同进程用 DISPATCH_LOCK 串行；跨进程靠 resource_lease 原子抢占。
/// 维护窗口内只放行补数/刷新类运行，普通定时任务继续留在 PENDING。
pub async fn dispatch_pending(state: &AppState) {
    let _guard = DISPATCH_LOCK.lock().await;
    let reserved = crate::engine::queue::reserved_window_active();
    loop {
        let permit = match state.sem.clone().try_acquire_owned() {
            Ok(p) => p,
            Err(_) => break,
        };
        let rows = match sqlx::query(
            "SELECT r.id, r.job_id, r.priority, r.tables, r.trigger, COALESCE(j.name,'') AS job_name \
             FROM run r LEFT JOIN job j ON j.id = r.job_id \
             WHERE r.status = 'PENDING' \
               AND NOT EXISTS (SELECT 1 FROM run x WHERE x.job_id = r.job_id AND x.status = 'RUNNING') \
             ORDER BY r.priority DESC, r.id ASC LIMIT 50",
        )
        .fetch_all(&state.db)
        .await
        {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!("读取资源队列失败: {e:#}");
                break;
            }
        };
        let mut started = false;
        for r in rows {
            let run_id: i64 = r.get("id");
            let job_id: i64 = r.get("job_id");
            let priority: i64 = r.get("priority");
            let job_name: String = r.get("job_name");
            if reserved && !crate::engine::queue::allowed_during_reserved(priority, &job_name) {
                continue;
            }
            if state.running.lock().await.contains(&job_id) {
                continue;
            }
            let keys = match crate::engine::resource::keys_of(&state.db, job_id).await {
                Ok(k) if !k.is_empty() => k,
                Ok(_) => {
                    fail_queued(&state.db, run_id, "资源锁计算失败：任务没有可锁定资源，排队中取消")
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
                    "UPDATE run SET status='PENDING', owner=NULL, heartbeat_at=NULL, lease_until=NULL \
                     WHERE id=? AND status='RUNNING'",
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
            let tables_vec: Option<Vec<i64>> = r
                .get::<Option<String>, _>("tables")
                .and_then(|s| serde_json::from_str(&s).ok());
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
            started = true;
            break;
        }
        if !started {
            break;
        }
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
        if let Err(e) = res {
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
        hb.abort();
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

async fn create_pending_run(
    state: &AppState,
    job_id: i64,
    trigger: &str,
    tables: Option<&[i64]>,
    params: Option<&crate::engine::params::Params>,
    priority: i64,
) -> anyhow::Result<i64> {
    let total: i64 = match tables {
        Some(ids) => {
            let mut n = 0i64;
            for id in ids {
                let c: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM job_table WHERE id = ? AND job_id = ?",
                )
                .bind(id)
                .bind(job_id)
                .fetch_one(&state.db)
                .await?;
                n += c;
            }
            n
        }
        None => {
            sqlx::query_scalar("SELECT COUNT(*) FROM job_table WHERE job_id = ?")
                .bind(job_id)
                .fetch_one(&state.db)
                .await?
        }
    };
    if total == 0 {
        bail!("没有可运行的表");
    }
    let tables_json = tables
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| anyhow!("序列化本次表清单失败: {e}"))?;
    let res = sqlx::query(
        "INSERT INTO run (job_id, trigger, status, total_tables, ok_tables, failed_tables, params, started_at, priority, tables) \
         VALUES (?,?, 'PENDING', ?,0,0,?,?,?,?)",
    )
    .bind(job_id)
    .bind(trigger)
    .bind(total)
    .bind(params.map(crate::engine::params::to_json))
    .bind(now())
    .bind(priority)
    .bind(tables_json)
    .execute(&state.db)
    .await?;
    Ok(res.last_insert_rowid())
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
        let (_, sch, tbl, tgt, _c, _a, _ct, wh, _m, _sc, _sd, _d, lt, lc, ls, _ec) = table_of(r);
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
        ) = table_of(r);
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
                        crate::engine::params::to_doris(&c)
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
                for it in items.iter_mut().filter(|i| i.status == "RUNNING") {
                    if let Some(k) = it.native_key {
                        state.native.cancel(k).await;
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
                    if let Some(sid) = it.st_job_id.clone() {
                        let _ = state.st.stop(&sid).await;
                    }
                    it.status = "STOPPED".into();
                    sqlx::query("UPDATE run_table SET status='STOPPED', finished_at=? WHERE id=?")
                        .bind(now())
                        .bind(it.run_table_id)
                        .execute(&state.db)
                        .await
                        .ok();
                }
                event(&state.db, run_id, "warn", None, "收到停止指令，已终止同步").await;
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
    ) = table_of(&r);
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
            let (_, psch, _, _, _, _, _, pwh, _, _, _, _, _, _, _, _) = table_of(&p);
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

/// 供 API 使用：等这条运行真正结束（`run` 不再是 RUNNING）且引擎已清掉在跑标记。
///
/// 为什么不能只看 `run.status`：状态是写库的那一刻改的，而引擎的内存标记
/// 晚一步才清；只看状态就调用 `start`，会偶发撞上「任务正在运行中，已跳过」。
/// 这里再多等一小会儿让标记清干净，超时就算了（调用方最多再被拒一次）。
pub async fn wait_idle(state: &AppState, run_id: i64, job_id: i64) {
    let deadline = std::time::Instant::now() + Duration::from_secs(60);
    while std::time::Instant::now() < deadline {
        let st = state.running.lock().await.contains(&job_id);
        if !st {
            return;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        let _ = run_id;
    }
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
