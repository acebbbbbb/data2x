//! P1-01 / P1-07：运行租约与跨进程资源租约。
//!
//! 背景：旧实现里每个进程启动时都会把所有 `run.status='RUNNING'` 无条件改成 FAILED；
//! 只要重启 dataapi/notify/modeling/control 之类的**非执行角色**，别的 executor 上正在跑的
//! 长任务就会在界面上变成「失败」，但实际上它还在写数据。资源锁也只有进程内
//! `HashMap`，两个 executor 抢同一份源端/目标端资源时根本挡不住。
//!
//! 现在：
//! - 每次运行在 `run` 上记录 `owner / heartbeat_at / lease_until`；只有 owner 的
//!   heartbeat 持续续租，才算活着。执行器**只回收 lease 已过期的 RUNNING**，
//!   且非执行角色（control/notify/dataapi/modeling）启动和运行期都不回收。
//! - 资源锁落 SQLite `resource_lease` 表（主键是规范化后的真实资源身份），
//!   在 `BEGIN IMMEDIATE` 事务里「清理过期 → 检查占用 → 插入全部资源」；
//!   跨进程同一时刻只有一个 owner 能拿到同一把锁。
//! - 心跳同时续租 run lease 和该 run 的所有资源租约；若发现租约已不属于自己，
//!   返回 false，运行侧停止任务并标记异常（不会再用旧结果覆盖已被回收的状态）。

use crate::engine::resource::ResKey;
use anyhow::{bail, Context, Result};
use sqlx::{Row, SqliteConnection, SqlitePool};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const ENV_INSTANCE_ID: &str = "DATA2X_INSTANCE_ID";
pub const ENV_RUN_LEASE_SECS: &str = "DATA2X_RUN_LEASE_SECS";
pub const ENV_HEARTBEAT_SECS: &str = "DATA2X_HEARTBEAT_SECS";
pub const DEFAULT_RUN_LEASE_SECS: i64 = 120;
pub const DEFAULT_HEARTBEAT_SECS: i64 = 30;

/// 本进程的 owner 标识：`DATA2X_INSTANCE_ID`，未配置时用 `hostname:pid`。
/// 同一台机器上跑多个 executor 时必须给每个实例配不同的 `DATA2X_INSTANCE_ID`；
/// 默认的 pid 后缀也能区分同机不同进程。
pub fn instance_id() -> String {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| {
        if let Ok(v) = std::env::var(ENV_INSTANCE_ID) {
            let v = v.trim();
            if !v.is_empty() {
                return v.to_string();
            }
        }
        let host = std::env::var("HOSTNAME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                std::env::var("COMPUTERNAME")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            })
            .unwrap_or_else(|| "host".to_string());
        format!("{}:{}", host.trim(), std::process::id())
    })
    .clone()
}

fn env_secs(name: &str, default: i64, min: i64, max: i64) -> i64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .map(|v| v.clamp(min, max))
        .unwrap_or(default)
}

/// 运行/资源租约时长（毫秒）。默认 120 秒，允许 5..=86400。
pub fn run_lease_ms() -> i64 {
    env_secs(ENV_RUN_LEASE_SECS, DEFAULT_RUN_LEASE_SECS, 5, 86_400) * 1000
}

/// 心跳间隔（毫秒）。默认 30 秒；强制不超过租约的 1/2，避免心跳比过期还慢。
pub fn heartbeat_ms() -> i64 {
    let lease = env_secs(ENV_RUN_LEASE_SECS, DEFAULT_RUN_LEASE_SECS, 5, 86_400);
    let hb = env_secs(ENV_HEARTBEAT_SECS, DEFAULT_HEARTBEAT_SECS, 1, 86_400);
    hb.min((lease / 2).max(1)) * 1000
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 只有执行实际同步的角色才允许回收 RUNNING/租约。
pub fn is_reclaim_role(role: &str) -> bool {
    matches!(
        role.trim().to_ascii_lowercase().as_str(),
        "all" | "executor"
    )
}

#[derive(Debug, Clone)]
pub struct LeaseHolder {
    pub run_id: i64,
    pub owner: String,
    pub lease_until: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReconcileReport {
    pub runs: u64,
    pub tables: u64,
    pub leases: u64,
}

impl ReconcileReport {
    pub fn is_empty(&self) -> bool {
        self.runs == 0 && self.tables == 0 && self.leases == 0
    }
}

/// 某把资源锁当前是否还被未过期的租约占着（只读，用于「排队中」提示与测试）。
pub async fn active_holder(
    pool: &SqlitePool,
    key: &ResKey,
    now: i64,
) -> Result<Option<LeaseHolder>> {
    let row = sqlx::query(
        "SELECT run_id, owner, lease_until FROM resource_lease WHERE res_key = ? AND lease_until > ?",
    )
    .bind(key.storage_key())
    .bind(now)
    .fetch_optional(pool)
    .await
    .with_context(|| format!("查询资源租约失败（{key}）"))?;
    Ok(row.map(|r| LeaseHolder {
        run_id: r.get("run_id"),
        owner: r.get("owner"),
        lease_until: r.get("lease_until"),
    }))
}

/// 在一个 `BEGIN IMMEDIATE` 事务里回收过期租约（供 acquire 与周期 reaper 共用）。
///
/// 只回收 `status='RUNNING'` 且 `lease_until` 为空（旧版本遗留）或已过期的 run；
/// 仍持有未过期 lease 的 run 及其表一律不动。被回收的 run/run_table 改成 FAILED，
/// 写一条 error 级 run_event（含 owner 与过期时刻，便于诊断是哪个实例失联）。
async fn reconcile_tx(conn: &mut SqliteConnection, now: i64) -> Result<ReconcileReport> {
    let mut report = ReconcileReport::default();
    let now_text = crate::db::now();
    let expired = sqlx::query(
        "SELECT id, COALESCE(owner, '') AS owner, COALESCE(lease_until, 0) AS lease_until \
         FROM run WHERE status = 'RUNNING' AND (lease_until IS NULL OR lease_until <= ?)",
    )
    .bind(now)
    .fetch_all(&mut *conn)
    .await
    .context("查询过期运行租约失败")?;

    for r in expired {
        let id: i64 = r.get("id");
        let owner: String = r.get("owner");
        let lease_until: i64 = r.get("lease_until");
        let owner_label = if owner.is_empty() {
            "未知(旧版本)".to_string()
        } else {
            owner
        };
        let msg = format!(
            "执行器租约已过期（owner={owner_label}，lease_until={lease_until}，检测时刻={now}），本次运行被判定中断并标记为失败（P1-01 租约回收）"
        );
        let n = sqlx::query(
            "UPDATE run SET status='FAILED', finished_at=?, message=COALESCE(NULLIF(message,''), ?) \
             WHERE id=? AND status='RUNNING' AND (lease_until IS NULL OR lease_until <= ?)",
        )
        .bind(&now_text)
        .bind(&msg)
        .bind(id)
        .bind(now)
        .execute(&mut *conn)
        .await
        .with_context(|| format!("回收过期 run #{id} 失败"))?
        .rows_affected();
        if n == 0 {
            continue;
        }
        report.runs += n;
        let table_msg = format!(
            "执行器租约过期（owner={owner_label}），本表同步未完成，随运行一起标记失败（P1-01）"
        );
        let m = sqlx::query(
            "UPDATE run_table SET status='FAILED', finished_at=?, message=COALESCE(NULLIF(message,''), ?) \
             WHERE run_id=? AND status IN ('RUNNING','PENDING')",
        )
        .bind(&now_text)
        .bind(&table_msg)
        .bind(id)
        .execute(&mut *conn)
        .await
        .with_context(|| format!("回收过期 run #{id} 的表状态失败"))?
        .rows_affected();
        report.tables += m;
        // 事件直接写，保持与 runner 的 run_event 同一形状。
        let _ = sqlx::query(
            "INSERT INTO run_event (run_id, ts, level, target, message) VALUES (?,?,?,?,?)",
        )
        .bind(id)
        .bind(&now_text)
        .bind("error")
        .bind(Option::<String>::None)
        .bind(&msg)
        .execute(&mut *conn)
        .await;
    }

    // 过期租约 + 已不属于任何活动运行（RUNNING / STOPPED）的孤儿租约都清掉。
    // BE-01：STOPPED 的运行可能仍在等底层 native 线程退出；它的资源租约必须保留到
    // 自然过期（或 release_run 确认退出后主动删除），否则下一条同资源 PENDING 会被
    // 提前派发、与仍在写盘的线程并发。正常结束的 run 会走 release_run 立刻删锁；
    // 崩溃残留则等 lease_until 过期后由这里回收。
    let l = sqlx::query(
        "DELETE FROM resource_lease WHERE lease_until <= ? \
         OR run_id NOT IN (SELECT id FROM run WHERE status IN ('RUNNING','STOPPED'))",
    )
    .bind(now)
    .execute(&mut *conn)
    .await
    .context("清理过期资源租约失败")?
    .rows_affected();
    report.leases += l;
    Ok(report)
}

/// 启动时按角色回收：非执行角色只记日志、绝不改动任何 RUNNING。
pub async fn reconcile_for_role(pool: &SqlitePool, role: &str) -> Result<ReconcileReport> {
    let role_norm = role.trim().to_ascii_lowercase();
    if !is_reclaim_role(&role_norm) {
        tracing::info!(
            "[{role_norm}] 非执行角色：不回收 RUNNING 运行/租约（P1-01；只有 all|executor 负责租约回收）"
        );
        return Ok(ReconcileReport::default());
    }
    let report = reconcile_expired(pool).await?;
    if !report.is_empty() {
        tracing::warn!(
            "[{role_norm}] 启动回收：{} 条过期运行、{} 张表标记失败，清理 {} 条过期资源租约",
            report.runs,
            report.tables,
            report.leases
        );
    }
    Ok(report)
}

/// 独立事务回收所有过期 run / run_table / resource_lease。
pub async fn reconcile_expired(pool: &SqlitePool) -> Result<ReconcileReport> {
    let mut conn = pool.acquire().await.context("获取租约回收连接失败")?;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *conn)
        .await
        .context("开始租约回收事务失败")?;
    match reconcile_tx(&mut conn, now_ms()).await {
        Ok(report) => {
            sqlx::query("COMMIT")
                .execute(&mut *conn)
                .await
                .context("提交租约回收事务失败")?;
            Ok(report)
        }
        Err(e) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Err(e)
        }
    }
}

/// 周期回收器：只有 all|executor 启动循环；间隔取心跳的一半（至少 1 秒，最多 30 秒）。
pub fn spawn_reaper(pool: SqlitePool, role: &str) {
    let role_norm = role.trim().to_ascii_lowercase();
    if !is_reclaim_role(&role_norm) {
        return;
    }
    let interval_ms = (heartbeat_ms() / 2).clamp(1000, 30_000) as u64;
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_millis(interval_ms));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        ticker.tick().await; // 第一拍立即返回，跳过；启动时已同步回收过一次
        loop {
            ticker.tick().await;
            match reconcile_expired(&pool).await {
                Ok(r) if !r.is_empty() => tracing::warn!(
                    "[{role_norm}] 周期租约回收：{} 条过期运行、{} 张表标记失败，清理 {} 条过期资源租约",
                    r.runs,
                    r.tables,
                    r.leases
                ),
                Ok(_) => {}
                Err(e) => tracing::warn!("[{role_norm}] 周期租约回收失败：{e:#}"),
            }
        }
    });
}

/// 抢资源租约的结果。
#[derive(Debug)]
pub enum AcquireOutcome {
    Acquired,
    Busy { key: ResKey, holder: LeaseHolder },
}

/// 队列派发用：抢资源租约并把 PENDING 运行置为 RUNNING 的结果。
#[derive(Debug)]
pub enum StartOutcome {
    Started,
    Busy {
        key: ResKey,
        holder: LeaseHolder,
    },
    /// 运行已不在 PENDING（被停止/被别处启动），本次不启动。
    NotPending,
}

/// 在同一个 `BEGIN IMMEDIATE` 事务里：回收过期租约 → 检查资源是否空闲 →
/// 把 run 从 PENDING 改成 RUNNING → 写入全部资源租约。
///
/// 为什么不能先 `acquire_resources` 再把 run 改成 RUNNING：两者分属两个事务时，
/// 中间那一瞬间 run 还是 PENDING 却已经持有 resource_lease，reaper 的
/// 「run_id 不在 RUNNING 集合里就是孤儿租约」会把它删掉，运行就裸奔了。
pub async fn acquire_and_start(
    pool: &SqlitePool,
    keys: &[ResKey],
    run_id: i64,
    owner: &str,
    lease_ms: i64,
) -> Result<StartOutcome> {
    if keys.is_empty() {
        bail!("资源键为空，拒绝启动（P1-07 fail-closed）");
    }
    let now = now_ms();
    let lease_until = now.saturating_add(lease_ms.max(1));
    let mut conn = pool.acquire().await.context("获取资源租约连接失败")?;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *conn)
        .await
        .context("开始资源租约事务失败")?;
    let result: Result<StartOutcome> = async {
        let _ = reconcile_tx(&mut conn, now).await?;
        for key in keys {
            let holder = sqlx::query(
                "SELECT run_id, owner, lease_until FROM resource_lease WHERE res_key = ? AND lease_until > ?",
            )
            .bind(key.storage_key())
            .bind(now)
            .fetch_optional(&mut *conn)
            .await
            .with_context(|| format!("检查资源租约失败（{key}）"))?;
            if let Some(h) = holder {
                let holder = LeaseHolder {
                    run_id: h.get("run_id"),
                    owner: h.get("owner"),
                    lease_until: h.get("lease_until"),
                };
                if holder.run_id == run_id && holder.owner == owner {
                    continue;
                }
                return Ok(StartOutcome::Busy {
                    key: key.clone(),
                    holder,
                });
            }
        }
        // BE-10：PENDING→RUNNING 时才写真实开始时间；入队时写的是 queued_at
        // （started_at 在入队时也先填了入队时刻，以兼容旧版 NOT NULL 与旧读端）。
        let n = sqlx::query(
            "UPDATE run SET status='RUNNING', owner=?, heartbeat_at=?, lease_until=?, started_at=? \
             WHERE id=? AND status='PENDING'",
        )
        .bind(owner)
        .bind(now)
        .bind(lease_until)
        .bind(crate::db::now())
        .bind(run_id)
        .execute(&mut *conn)
        .await
        .context("把队列中的运行置为 RUNNING 失败")?
        .rows_affected();
        if n != 1 {
            return Ok(StartOutcome::NotPending);
        }
        for key in keys {
            sqlx::query(
                "INSERT INTO resource_lease (res_key, run_id, owner, lease_until, acquired_at) \
                 VALUES (?,?,?,?,?) \
                 ON CONFLICT(res_key) DO UPDATE SET run_id=excluded.run_id, owner=excluded.owner, \
                 lease_until=excluded.lease_until, acquired_at=excluded.acquired_at",
            )
            .bind(key.storage_key())
            .bind(run_id)
            .bind(owner)
            .bind(lease_until)
            .bind(now)
            .execute(&mut *conn)
            .await
            .with_context(|| format!("写入资源租约失败（{key}）"))?;
        }
        Ok(StartOutcome::Started)
    }
    .await;
    match result {
        Ok(outcome) => {
            sqlx::query("COMMIT")
                .execute(&mut *conn)
                .await
                .context("提交资源租约事务失败")?;
            Ok(outcome)
        }
        Err(e) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Err(e)
        }
    }
}

/// 在 `BEGIN IMMEDIATE` 事务里为 `run_id` 一次抢占 `keys` 全部资源租约。
///
/// 先回收过期租约（与 reaper 同一套逻辑），再检查是否有未过期的他人持有者；
/// 任何一个 key 被占就整个事务放弃（不会出现只拿到一半锁的运行）。
pub async fn acquire_resources(
    pool: &SqlitePool,
    keys: &[ResKey],
    run_id: i64,
    owner: &str,
    lease_ms: i64,
) -> Result<AcquireOutcome> {
    if keys.is_empty() {
        bail!("资源键为空，拒绝启动（P1-07 fail-closed）");
    }
    let now = now_ms();
    let lease_until = now.saturating_add(lease_ms.max(1));
    let mut conn = pool.acquire().await.context("获取资源租约连接失败")?;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *conn)
        .await
        .context("开始资源租约事务失败")?;
    let result: Result<AcquireOutcome> = async {
        let _ = reconcile_tx(&mut conn, now).await?;
        for key in keys {
            let holder = sqlx::query(
                "SELECT run_id, owner, lease_until FROM resource_lease WHERE res_key = ? AND lease_until > ?",
            )
            .bind(key.storage_key())
            .bind(now)
            .fetch_optional(&mut *conn)
            .await
            .with_context(|| format!("检查资源租约失败（{key}）"))?;
            if let Some(h) = holder {
                let holder = LeaseHolder {
                    run_id: h.get("run_id"),
                    owner: h.get("owner"),
                    lease_until: h.get("lease_until"),
                };
                // 同一 run/同一 owner 重复抢视为幂等成功（重试启动时可能重入）。
                if holder.run_id == run_id && holder.owner == owner {
                    continue;
                }
                return Ok(AcquireOutcome::Busy {
                    key: key.clone(),
                    holder,
                });
            }
        }
        // 全部空闲：所有 key 要么不存在要么属于自己（幂等），UPSERT 成当前 run/owner。
        for key in keys {
            sqlx::query(
                "INSERT INTO resource_lease (res_key, run_id, owner, lease_until, acquired_at) \
                 VALUES (?,?,?,?,?) \
                 ON CONFLICT(res_key) DO UPDATE SET run_id=excluded.run_id, owner=excluded.owner, \
                 lease_until=excluded.lease_until, acquired_at=excluded.acquired_at",
            )
            .bind(key.storage_key())
            .bind(run_id)
            .bind(owner)
            .bind(lease_until)
            .bind(now)
            .execute(&mut *conn)
            .await
            .with_context(|| format!("写入资源租约失败（{key}）"))?;
        }
        Ok(AcquireOutcome::Acquired)
    }
    .await;
    match result {
        Ok(outcome) => {
            sqlx::query("COMMIT")
                .execute(&mut *conn)
                .await
                .context("提交资源租约事务失败")?;
            Ok(outcome)
        }
        Err(e) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Err(e)
        }
    }
}

/// 心跳：续租 run lease + 该 run 的全部资源租约。
///
/// 返回 `Ok(true)` = 续租成功；`Ok(false)` = run 已不归本 owner（被回收/被改状态）
/// 或资源租约数量不匹配（丢锁），调用方必须停止运行并按失联处理。
pub async fn heartbeat_run(
    pool: &SqlitePool,
    run_id: i64,
    owner: &str,
    lease_ms: i64,
    resource_count: usize,
) -> Result<bool> {
    let now = now_ms();
    let until = now.saturating_add(lease_ms.max(1));
    let mut conn = pool.acquire().await.context("获取心跳连接失败")?;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *conn)
        .await
        .context("开始心跳事务失败")?;
    let result: Result<bool> = async {
        let n = sqlx::query(
            "UPDATE run SET heartbeat_at=?, lease_until=? WHERE id=? AND owner=? AND status='RUNNING'",
        )
        .bind(now)
        .bind(until)
        .bind(run_id)
        .bind(owner)
        .execute(&mut *conn)
        .await
        .context("续租 run lease 失败")?
        .rows_affected();
        if n == 0 {
            return Ok(false);
        }
        let r = sqlx::query(
            "UPDATE resource_lease SET lease_until=? WHERE run_id=? AND owner=?",
        )
        .bind(until)
        .bind(run_id)
        .bind(owner)
        .execute(&mut *conn)
        .await
        .context("续租资源租约失败")?
        .rows_affected() as usize;
        if resource_count > 0 && r != resource_count {
            // run 还在但资源锁数量对不上：不能继续跑（可能已被别的进程回收锁）。
            return Ok(false);
        }
        Ok(true)
    }
    .await;
    match result {
        Ok(true) => {
            sqlx::query("COMMIT")
                .execute(&mut *conn)
                .await
                .context("提交心跳事务失败")?;
            Ok(true)
        }
        Ok(false) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Ok(false)
        }
        Err(e) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Err(e)
        }
    }
}

/// CR-004：用户已停止（`run.status='STOPPED'`）但底层 native 线程尚未确认退出时，
/// 在等待循环中继续延长该 run 持有的 `resource_lease` 与 `run.lease_until`。
///
/// 普通心跳 [`heartbeat_run`] 只续 `RUNNING`，停止后会在下一次心跳返回 false；
/// 若等待超过租约时长（默认 120s），reaper 的 `lease_until <= now` 会回收租约，
/// 多执行器下同资源会被其他 executor 抢占。这里用同一 owner/run_id 刷新，
/// 返回 `Ok(false)` 表示租约已不归本 run/owner 或数量不匹配（调用方应告警）。
pub async fn refresh_stopped_lease(
    pool: &SqlitePool,
    run_id: i64,
    owner: &str,
    lease_ms: i64,
    resource_count: usize,
) -> Result<bool> {
    let now = now_ms();
    let until = now.saturating_add(lease_ms.max(1));
    let mut conn = pool.acquire().await.context("获取 STOPPED 续租连接失败")?;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *conn)
        .await
        .context("开始 STOPPED 续租事务失败")?;
    let result: Result<bool> = async {
        let n = sqlx::query(
            "UPDATE run SET heartbeat_at=?, lease_until=? WHERE id=? AND owner=? AND status='STOPPED'",
        )
        .bind(now)
        .bind(until)
        .bind(run_id)
        .bind(owner)
        .execute(&mut *conn)
        .await
        .context("续租 STOPPED run lease 失败")?
        .rows_affected();
        if n == 0 {
            return Ok(false);
        }
        let r = sqlx::query("UPDATE resource_lease SET lease_until=? WHERE run_id=? AND owner=?")
            .bind(until)
            .bind(run_id)
            .bind(owner)
            .execute(&mut *conn)
            .await
            .context("续租 STOPPED 资源租约失败")?
            .rows_affected() as usize;
        if resource_count > 0 && r != resource_count {
            return Ok(false);
        }
        Ok(true)
    }
    .await;
    match result {
        Ok(true) => {
            sqlx::query("COMMIT")
                .execute(&mut *conn)
                .await
                .context("提交 STOPPED 续租事务失败")?;
            Ok(true)
        }
        Ok(false) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Ok(false)
        }
        Err(e) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Err(e)
        }
    }
}

/// 释放本 run/owner 持有的全部资源租约（只删自己的，不误删新 owner 的锁）。
/// 同时把 run.lease_until 置 0，表示该运行不再持有租约（不影响已写好的最终状态）。
pub async fn release_run(pool: &SqlitePool, run_id: i64, owner: &str) -> Result<()> {
    let mut conn = pool.acquire().await.context("获取释放租约连接失败")?;
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *conn)
        .await
        .context("开始释放租约事务失败")?;
    let result: Result<()> = async {
        sqlx::query("UPDATE run SET lease_until=0 WHERE id=? AND owner=?")
            .bind(run_id)
            .bind(owner)
            .execute(&mut *conn)
            .await
            .context("清理 run lease 失败")?;
        sqlx::query("DELETE FROM resource_lease WHERE run_id=? AND owner=?")
            .bind(run_id)
            .bind(owner)
            .execute(&mut *conn)
            .await
            .context("释放 resource_lease 失败")?;
        Ok(())
    }
    .await;
    match result {
        Ok(()) => {
            sqlx::query("COMMIT")
                .execute(&mut *conn)
                .await
                .context("提交释放租约事务失败")?;
            Ok(())
        }
        Err(e) => {
            let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
            Err(e)
        }
    }
}

/// 资源被别的运行占用而跳过本次运行：状态记为 SKIPPED，并写运行事件。
/// 只改仍为 RUNNING 的 run，避免覆盖已被回收/别的路径写好的终态。
pub async fn mark_run_skipped(pool: &SqlitePool, run_id: i64, msg: &str) -> Result<()> {
    sqlx::query(
        "UPDATE run SET status='SKIPPED', finished_at=?, message=? WHERE id=? AND status='RUNNING'",
    )
    .bind(crate::db::now())
    .bind(msg)
    .bind(run_id)
    .execute(pool)
    .await
    .with_context(|| format!("标记 run #{run_id} 为 SKIPPED 失败"))?;
    crate::db::event(pool, run_id, "warn", None, msg).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;
    use std::sync::atomic::{AtomicU64, Ordering};

    const KEY: &str = "hana://src:30015/T → doris://dst:9030/ODS";

    fn key() -> ResKey {
        ResKey {
            source: "hana://src:30015/T".into(),
            target: "doris://dst:9030/ODS".into(),
        }
    }

    async fn mem() -> SqlitePool {
        let p = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        schema(&p).await;
        p
    }

    async fn schema(p: &SqlitePool) {
        sqlx::raw_sql(
            "CREATE TABLE run (id INTEGER PRIMARY KEY, job_id INTEGER, status TEXT, message TEXT, \
             total_tables INTEGER DEFAULT 1, ok_tables INTEGER DEFAULT 0, failed_tables INTEGER DEFAULT 0, \
             finished_at TEXT, params TEXT, started_at TEXT, owner TEXT, heartbeat_at INTEGER, lease_until INTEGER);\
             CREATE TABLE run_table (id INTEGER PRIMARY KEY, run_id INTEGER, job_table_id INTEGER, target_table TEXT, \
             status TEXT, message TEXT, started_at TEXT, finished_at TEXT);\
             CREATE TABLE resource_lease (res_key TEXT PRIMARY KEY, run_id INTEGER, owner TEXT, lease_until INTEGER, acquired_at INTEGER);\
             CREATE TABLE run_event (id INTEGER PRIMARY KEY, run_id INTEGER, ts TEXT, level TEXT, target TEXT, message TEXT);",
        )
        .execute(p)
        .await
        .unwrap();
    }

    async fn insert_run(
        p: &SqlitePool,
        id: i64,
        owner: &str,
        status: &str,
        lease_until: Option<i64>,
    ) {
        sqlx::query(
            "INSERT INTO run (id, job_id, status, owner, heartbeat_at, lease_until) VALUES (?,?,?,?,?,?)",
        )
        .bind(id)
        .bind(1i64)
        .bind(status)
        .bind(owner)
        .bind(Some(now_ms()))
        .bind(lease_until)
        .execute(p)
        .await
        .unwrap();
    }

    fn next_db(tag: &str) -> String {
        static N: AtomicU64 = AtomicU64::new(0);
        let n = N.fetch_add(1, Ordering::SeqCst);
        // 测试进程的临时目录在不同 CI/宿主上可能尚未创建或受重定向影响；显式建一个
        // 专用子目录，避免 SQLite 报 "unable to open database file"。
        // 用工作区内的临时目录，避免受限环境中 TEMP 短路径导致 SQLite 打不开文件。
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../data/_testtmp/d2x-lease-tests");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join(format!(
            "d2x-lease-test-{}-{}-{}.db",
            std::process::id(),
            tag,
            n
        ));
        let _ = std::fs::remove_file(&path);
        let s = path.to_string_lossy().to_string();
        s
    }

    async fn file_pool(tag: &str) -> (SqlitePool, String) {
        let path = next_db(tag);
        // 用 filename() 而不是拼 sqlite:// URL：Windows 盘符路径（C:\...）走 URL 解析会
        // 被当成 host，导致 "unable to open database file"。filename() 跨平台可靠。
        let opts = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true)
            .busy_timeout(Duration::from_secs(5));
        let p = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(opts)
            .await
            .unwrap_or_else(|e| panic!("打开测试数据库 {path} 失败：{e}"));
        schema(&p).await;
        (p, path)
    }

    /// P1-01：非执行角色（control/notify/dataapi/modeling）不得回收任何 RUNNING；
    /// 执行角色也只能回收 lease 已过期的 run，未过期的活动 run 与表必须原样保留。
    #[tokio::test]
    async fn p1_01_non_executor_never_reclaims_and_executor_reclaims_only_expired() {
        let p = mem().await;
        let now = now_ms();
        insert_run(&p, 1, "dead-exec", "RUNNING", Some(now - 5_000)).await;
        insert_run(&p, 2, "alive-exec", "RUNNING", Some(now + 60_000)).await;
        for (id, st) in [(1, "RUNNING"), (1, "PENDING"), (2, "RUNNING")] {
            sqlx::query("INSERT INTO run_table (id, run_id, job_table_id, target_table, status) VALUES (?,?,?,?,?)")
                .bind(if id == 1 && st == "RUNNING" { 11 } else if id == 1 { 12 } else { 21 })
                .bind(id)
                .bind(1)
                .bind("T")
                .bind(st)
                .execute(&p)
                .await
                .unwrap();
        }
        for role in ["control", "notify", "dataapi", "modeling"] {
            let r = reconcile_for_role(&p, role).await.unwrap();
            assert!(r.is_empty(), "{role} 不应回收任何东西: {r:?}");
            let s: String = sqlx::query_scalar("SELECT status FROM run WHERE id=1")
                .fetch_one(&p)
                .await
                .unwrap();
            assert_eq!(s, "RUNNING", "{role} 不得把活动 run 改成失败");
        }
        let r = reconcile_for_role(&p, "executor").await.unwrap();
        assert_eq!(r.runs, 1, "只应回收过期的 run #1");
        let s1: String = sqlx::query_scalar("SELECT status FROM run WHERE id=1")
            .fetch_one(&p)
            .await
            .unwrap();
        let s2: String = sqlx::query_scalar("SELECT status FROM run WHERE id=2")
            .fetch_one(&p)
            .await
            .unwrap();
        assert_eq!(s1, "FAILED");
        assert_eq!(s2, "RUNNING", "未过期的其他 executor 运行不得被改动");
        let msg: String = sqlx::query_scalar("SELECT message FROM run WHERE id=1")
            .fetch_one(&p)
            .await
            .unwrap();
        assert!(msg.contains("lease") && msg.contains("dead-exec"), "{msg}");
        let t1: Vec<String> =
            sqlx::query_scalar("SELECT status FROM run_table WHERE run_id=1 ORDER BY id")
                .fetch_all(&p)
                .await
                .unwrap();
        assert_eq!(t1, vec!["FAILED".to_string(), "FAILED".to_string()]);
        let t2: String = sqlx::query_scalar("SELECT status FROM run_table WHERE run_id=2")
            .fetch_one(&p)
            .await
            .unwrap();
        assert_eq!(t2, "RUNNING");
        let ev: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM run_event WHERE run_id=1 AND level='error'")
                .fetch_one(&p)
                .await
                .unwrap();
        assert_eq!(ev, 1, "回收必须留下可诊断的 error 事件");

        // `all`（单体）同样是执行角色，只回收过期项。
        let p2 = mem().await;
        insert_run(&p2, 1, "x", "RUNNING", Some(now + 60_000)).await;
        assert!(reconcile_for_role(&p2, "all").await.unwrap().is_empty());
        sqlx::query("UPDATE run SET lease_until=? WHERE id=1")
            .bind(now - 1)
            .execute(&p2)
            .await
            .unwrap();
        let r = reconcile_for_role(&p2, "all").await.unwrap();
        assert_eq!(r.runs, 1);
    }

    /// P1-07：跨进程互斥——两个 executor 同时抢同一把资源锁，只有一个 Acquired。
    #[tokio::test]
    async fn p1_07_two_executors_concurrently_only_one_acquires() {
        let (p, path) = file_pool("conc").await;
        insert_run(&p, 101, "exec-a", "RUNNING", Some(now_ms() + 60_000)).await;
        insert_run(&p, 102, "exec-b", "RUNNING", Some(now_ms() + 60_000)).await;
        let keys = vec![key()];
        let (a, b) = tokio::join!(
            acquire_resources(&p, &keys, 101, "exec-a", 60_000),
            acquire_resources(&p, &keys, 102, "exec-b", 60_000),
        );
        let a = a.unwrap();
        let b = b.unwrap();
        let wins = matches!(a, AcquireOutcome::Acquired) as u8
            + matches!(b, AcquireOutcome::Acquired) as u8;
        assert_eq!(
            wins, 1,
            "同一资源同一时刻只允许一个 owner，实际 a={a:?} b={b:?}"
        );
        let holder = active_holder(&p, &key(), now_ms())
            .await
            .unwrap()
            .expect("赢家应持有未过期租约");
        assert!(holder.owner == "exec-a" || holder.owner == "exec-b");
        let _ = std::fs::remove_file(path);
    }

    /// 资源队列：抢租约与 PENDING→RUNNING 必须在同一事务里完成；
    /// 资源被占时保持 PENDING，已不是 PENDING 的运行返回 NotPending。
    #[tokio::test]
    async fn acquire_and_start_promotes_only_pending_runs() {
        let p = mem().await;
        insert_run(&p, 1, "", "PENDING", None).await;
        insert_run(&p, 2, "", "PENDING", None).await;
        let keys = [key()];

        let out = acquire_and_start(&p, &keys, 1, "exec-a", 60_000)
            .await
            .unwrap();
        assert!(matches!(out, StartOutcome::Started));
        let st: String = sqlx::query_scalar("SELECT status FROM run WHERE id=1")
            .fetch_one(&p)
            .await
            .unwrap();
        let owner: String = sqlx::query_scalar("SELECT owner FROM run WHERE id=1")
            .fetch_one(&p)
            .await
            .unwrap();
        assert_eq!((st.as_str(), owner.as_str()), ("RUNNING", "exec-a"));
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM resource_lease")
            .fetch_one(&p)
            .await
            .unwrap();
        assert_eq!(n, 1);

        // 资源被 #1 占着：#2 必须留在队列里
        let out = acquire_and_start(&p, &keys, 2, "exec-b", 60_000)
            .await
            .unwrap();
        assert!(matches!(out, StartOutcome::Busy { .. }));
        let st2: String = sqlx::query_scalar("SELECT status FROM run WHERE id=2")
            .fetch_one(&p)
            .await
            .unwrap();
        assert_eq!(st2, "PENDING");

        // 已经 RUNNING 的 #1 不能被再次置成 RUNNING
        let out = acquire_and_start(&p, &keys, 1, "exec-a", 60_000)
            .await
            .unwrap();
        assert!(matches!(out, StartOutcome::NotPending));
    }

    /// P1-07：同进程内拿不到不代表永远拿不到——owner 完成后释放，其他 executor 可立即接管；
    /// owner 崩溃后 lease 过期（且 reaper 回收）才可接管。
    #[tokio::test]
    async fn p1_07_release_and_expiry_reallow_acquisition() {
        let p = mem().await;
        let now = now_ms();
        insert_run(&p, 1, "a", "RUNNING", Some(now + 60_000)).await;
        insert_run(&p, 2, "b", "RUNNING", Some(now + 60_000)).await;
        let keys = vec![key()];
        assert!(matches!(
            acquire_resources(&p, &keys, 1, "a", 60_000).await.unwrap(),
            AcquireOutcome::Acquired
        ));
        let busy = acquire_resources(&p, &keys, 2, "b", 60_000).await.unwrap();
        assert!(
            matches!(busy, AcquireOutcome::Busy { .. }),
            "未释放前必须拒绝: {busy:?}"
        );
        release_run(&p, 1, "a").await.unwrap();
        assert!(matches!(
            acquire_resources(&p, &keys, 2, "b", 60_000).await.unwrap(),
            AcquireOutcome::Acquired
        ));

        // 让 b 的租约过期：c 抢锁时会先回收 b 的过期 run（而不是盲目等）。
        sqlx::query("UPDATE resource_lease SET lease_until=? WHERE run_id=2")
            .bind(now - 1)
            .execute(&p)
            .await
            .unwrap();
        sqlx::query("UPDATE run SET lease_until=? WHERE id=2")
            .bind(now - 1)
            .execute(&p)
            .await
            .unwrap();
        insert_run(&p, 3, "c", "RUNNING", Some(now + 60_000)).await;
        assert!(matches!(
            acquire_resources(&p, &keys, 3, "c", 60_000).await.unwrap(),
            AcquireOutcome::Acquired
        ));
        let st: String = sqlx::query_scalar("SELECT status FROM run WHERE id=2")
            .fetch_one(&p)
            .await
            .unwrap();
        assert_eq!(st, "FAILED", "过期 owner 的 run 应在接管时被标记失败");
    }

    /// 心跳续租：只有当前 owner 且 run 仍 RUNNING 时成功；资源租约丢失/被回收后返回 false。
    #[tokio::test]
    async fn heartbeat_renews_only_for_current_owner_and_detects_lost_lease() {
        let p = mem().await;
        let now = now_ms();
        insert_run(&p, 1, "owner-a", "RUNNING", Some(now + 60_000)).await;
        let keys = vec![key()];
        assert!(matches!(
            acquire_resources(&p, &keys, 1, "owner-a", 60_000)
                .await
                .unwrap(),
            AcquireOutcome::Acquired
        ));
        sqlx::query("UPDATE resource_lease SET lease_until=? WHERE res_key=?")
            .bind(now + 1_000)
            .bind(KEY)
            .execute(&p)
            .await
            .unwrap();
        let ok = heartbeat_run(&p, 1, "owner-a", 60_000, 1).await.unwrap();
        assert!(ok, "当前 owner 应能续租");
        let h = active_holder(&p, &key(), now + 2_000)
            .await
            .unwrap()
            .unwrap();
        assert!(h.lease_until > now + 30_000, "资源租约应被延长: {h:?}");
        assert!(
            !heartbeat_run(&p, 1, "owner-b", 60_000, 1).await.unwrap(),
            "其他 owner 不能续租"
        );

        // 资源租约丢失（数量对不上）→ 心跳必须返回 false，运行侧据此停止。
        sqlx::query("DELETE FROM resource_lease WHERE res_key=?")
            .bind(KEY)
            .execute(&p)
            .await
            .unwrap();
        assert!(!heartbeat_run(&p, 1, "owner-a", 60_000, 1).await.unwrap());
        // run 已被回收 → 心跳返回 false，且不得把 lease 续回去。
        release_run(&p, 1, "owner-a").await.unwrap();
        assert!(active_holder(&p, &key(), now_ms()).await.unwrap().is_none());
    }

    /// 旧版本遗留的 RUNNING（lease_until 为空）只能由执行角色回收；表状态一并收尾。
    #[tokio::test]
    async fn legacy_running_without_lease_is_reclaimed_only_by_executor() {
        let p = mem().await;
        insert_run(&p, 7, "", "RUNNING", None).await;
        sqlx::query("INSERT INTO run_table (id, run_id, job_table_id, target_table, status) VALUES (1,7,1,'T','PENDING')")
            .execute(&p).await.unwrap();
        assert!(reconcile_for_role(&p, "control").await.unwrap().is_empty());
        let r = reconcile_for_role(&p, "executor").await.unwrap();
        assert_eq!(r.runs, 1);
        assert_eq!(r.tables, 1);
        let msg: String = sqlx::query_scalar("SELECT message FROM run WHERE id=7")
            .fetch_one(&p)
            .await
            .unwrap();
        assert!(msg.contains("旧版本"), "{msg}");
    }

    /// BE-01：STOPPED 运行可能仍在等底层 native 线程退出，其未过期的资源租约
    /// 不能被 reconcile / acquire 的清理逻辑提前删除；过期后才由 reaper 兜底回收。
    #[tokio::test]
    async fn stopped_run_keeps_unexpired_lease_until_expiry() {
        let p = mem().await;
        let now = now_ms();
        insert_run(&p, 1, "old-exec", "STOPPED", Some(now + 60_000)).await;
        sqlx::query(
            "INSERT INTO resource_lease (res_key, run_id, owner, lease_until, acquired_at) VALUES (?,?,?,?,?)",
        )
        .bind(KEY)
        .bind(1i64)
        .bind("old-exec")
        .bind(now + 60_000)
        .bind(now)
        .execute(&p)
        .await
        .unwrap();

        // 未过期：reconcile 不得删 STOPPED 的租约。
        let r = reconcile_expired(&p).await.unwrap();
        assert_eq!(r.leases, 0, "STOPPED 未过期租约必须保留: {r:?}");
        assert!(
            active_holder(&p, &key(), now).await.unwrap().is_some(),
            "同资源仍应被视为占用"
        );
        // 其他 run 视其为 Busy，不能接管。
        insert_run(&p, 2, "next-exec", "PENDING", None).await;
        assert!(matches!(
            acquire_resources(&p, &[key()], 2, "next-exec", 60_000)
                .await
                .unwrap(),
            AcquireOutcome::Busy { .. }
        ));

        // 过期后：reconcile 正常回收租约。
        sqlx::query("UPDATE resource_lease SET lease_until = ? WHERE res_key = ?")
            .bind(now - 1)
            .bind(KEY)
            .execute(&p)
            .await
            .unwrap();
        let r = reconcile_expired(&p).await.unwrap();
        assert_eq!(r.leases, 1, "过期租约应被回收: {r:?}");
        assert!(active_holder(&p, &key(), now).await.unwrap().is_none());

        // 确认退出后的 release_run 仍能立即删除 STOPPED 租约。
        insert_run(&p, 3, "old-exec", "STOPPED", Some(now + 60_000)).await;
        sqlx::query(
            "INSERT INTO resource_lease (res_key, run_id, owner, lease_until, acquired_at) VALUES (?,?,?,?,?)",
        )
        .bind(KEY)
        .bind(3i64)
        .bind("old-exec")
        .bind(now + 60_000)
        .bind(now)
        .execute(&p)
        .await
        .unwrap();
        release_run(&p, 3, "old-exec").await.unwrap();
        assert!(active_holder(&p, &key(), now).await.unwrap().is_none());
    }

    /// CR-004：STOPPED 等待底层 native 线程退出期间，`refresh_stopped_lease` 必须把
    /// 租约延长到原到期时刻之后，reaper 不会在原始到期点回收；非 owner / 锁数量不匹配
    /// 返回 false 供调用方告警。
    #[tokio::test]
    async fn cr004_refresh_stopped_lease_extends_beyond_original_expiry() {
        let p = mem().await;
        let now = now_ms();
        insert_run(&p, 1, "exec-a", "STOPPED", Some(now + 1_000)).await;
        sqlx::query(
            "INSERT INTO resource_lease (res_key, run_id, owner, lease_until, acquired_at) VALUES (?,?,?,?,?)",
        )
        .bind(KEY)
        .bind(1i64)
        .bind("exec-a")
        .bind(now + 1_000)
        .bind(now)
        .execute(&p)
        .await
        .unwrap();

        // 续租：租约延长到 60s 后；原始到期点之后的观察时刻仍在有效期内。
        assert!(refresh_stopped_lease(&p, 1, "exec-a", 60_000, 1)
            .await
            .unwrap());
        let h = active_holder(&p, &key(), now + 5_000)
            .await
            .unwrap()
            .expect("续租后应覆盖原始到期时刻");
        assert!(h.lease_until > now + 30_000, "{h:?}");
        // reaper 不会把已续租的 STOPPED 租约当过期回收。
        let r = reconcile_expired(&p).await.unwrap();
        assert_eq!(
            r.leases, 0,
            "续租后的 STOPPED 租约不得被 reaper 回收: {r:?}"
        );
        // 其他 owner 不可续租。
        assert!(!refresh_stopped_lease(&p, 1, "exec-b", 60_000, 1)
            .await
            .unwrap());
        // 资源租约数量不匹配（被别处改了）→ false，调用方应告警。
        sqlx::query("UPDATE resource_lease SET run_id = 999 WHERE res_key = ?")
            .bind(KEY)
            .execute(&p)
            .await
            .unwrap();
        assert!(!refresh_stopped_lease(&p, 1, "exec-a", 60_000, 1)
            .await
            .unwrap());
    }
}
