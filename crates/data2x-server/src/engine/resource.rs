//! 资源闸门：哪些任务会跟别的任务抢同一份资源。
//!
//! 现在平台里有两处「撞了会互相拖垮」的地方，实测都吃过亏：
//!
//! 1. **同一个源库连接（HANA）**。两张大表同时灌，单张速率从 2–3 万行/秒掉到
//!    5–9 千；三张就掉到 0.2–1 千（README 里的并发速率表）。所以它必须串行。
//! 2. **Doris BE 的内存**。两张 1.19 亿行的大表同时重建，直接
//!    `MEM_LIMIT_EXCEEDED Used=21.19 GB / Limit=21.97 GB`。
//!
//! 规则只有一条：**同一个（真实源端实例, 目标 Doris 库）同一时刻只允许一个同步在跑**。
//!
//! P1-07 起，资源键不再用各进程各自自增的 `conn.id`（两个 executor 指向同一个库时
//! id 不同却实际抢同一份源端/目标端资源，闸门形同虚设），而是由连接配置规范化出的
//! 真实身份：`kind://host:port/database`。同一进程内仍用 [`Gate`] 做快速占位；
//! 跨进程互斥由 `engine::lease` 的 SQLite `resource_lease` 租约负责。
//!
//! 用 `try_lock` 而不是排队等：等下去的话，源端一个大表跑三小时，
//! 后面提上来的十几张表全在内存里挂着，界面上看起来像「卡住」。
//! 拿不到就直接跳过，并把原因写在运行事件里。数据会不会漏？
//! 不会——每个定时任务下一轮还会再来；变更队列的水位本来就只在成功后推进。

use anyhow::{anyhow, bail, Context};
use sqlx::Row;
use std::collections::HashMap;
use std::fmt;
use std::sync::Mutex;

/// 真实资源身份：源端数据库实例 + 目标 Doris 库。
///
/// `source` / `target` 都是规范化后的 `kind://host:port/database`，不再依赖本地连接 id。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ResKey {
    pub source: String,
    pub target: String,
}

impl ResKey {
    /// 持久化到 `resource_lease.res_key` 的稳定字符串（两把锁都按它唯一）。
    pub fn storage_key(&self) -> String {
        format!("{} → {}", self.source, self.target)
    }
}

impl fmt::Display for ResKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} → {}", self.source, self.target)
    }
}

/// (run id, 占住这把闸门的开始时刻)
pub type Holder = (i64, chrono::DateTime<chrono::Local>);

/// 一把进程内闸门（只用于同进程的快速互斥与「谁占着」展示；跨进程靠 DB 租约）。
pub struct Gate {
    holder: Mutex<HashMap<ResKey, Holder>>,
}

impl Default for Gate {
    fn default() -> Self {
        Self {
            holder: Mutex::new(HashMap::new()),
        }
    }
}

impl Gate {
    pub fn new() -> Self {
        Self::default()
    }

    /// 尝试占住 `key`。成功返回 true（调用方结束后必须 `release`）。
    pub fn try_acquire(&self, key: ResKey, run_id: i64) -> bool {
        let mut g = self.holder.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((who, since)) = g.get(&key) {
            tracing::warn!(
                "资源 {key} 已被 run #{who} 占用（{} 起），run #{run_id} 让它先跑",
                since.format("%H:%M:%S")
            );
            return false;
        }
        g.insert(key, (run_id, chrono::Local::now()));
        true
    }

    pub fn release(&self, key: &ResKey) {
        let mut g = self.holder.lock().unwrap_or_else(|e| e.into_inner());
        g.remove(key);
    }

    /// 当前被谁占着——界面查「为什么这个任务一直没开始」用。
    pub fn holder(&self, key: &ResKey) -> Option<Holder> {
        let g = self.holder.lock().unwrap_or_else(|e| e.into_inner());
        g.get(key).copied()
    }
}

/// 把连接配置规范化为真实身份 `kind://host:port/database`。
///
/// - kind/host/database 做去空白 + 小写 + host 去掉末尾点，避免同一实例因大小写/尾点被当成两份资源；
/// - 端口保留（同 host 不同端口可能是不同实例）；
/// - 源端 `database` 为空时用 `-`（仍能锁住同一 host:port 的实例）；
/// - 目标端库为空时不能算锁（调用方必须先按 job 的 fallback 规则补齐，仍为空则应报错）。
fn endpoint(kind: &str, host: &str, port: i64, database: &str) -> String {
    let kind = kind.trim().to_ascii_lowercase();
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    let db = database.trim().to_ascii_lowercase();
    format!("{kind}://{host}:{port}/{db}")
}

async fn conn_endpoint(
    db: &sqlx::SqlitePool,
    conn_id: i64,
    role: &str,
) -> anyhow::Result<(String, Option<String>)> {
    let row = sqlx::query(
        "SELECT kind, host, port, COALESCE(database, '') AS database FROM conn WHERE id = ?",
    )
    .bind(conn_id)
    .fetch_optional(db)
    .await
    .with_context(|| format!("查询{role}连接 #{conn_id} 失败，无法计算资源锁"))?
    .ok_or_else(|| anyhow!("{role}连接 #{conn_id} 不存在，无法计算资源锁"))?;
    let kind: String = row.get("kind");
    let host: String = row.get("host");
    let port: i64 = row.get("port");
    let database: String = row.get("database");
    Ok((endpoint(&kind, &host, port, &database), Some(database)))
}

/// 一次运行会占到的所有资源键。
///
/// 取「本任务所有表共用的真实源端实例 + 规范化后的目标 Doris 库」；一个运行是一整体，
/// 跑到一半放锁会让另一张表插进来，所以按运行头一次性算出。
///
/// **fail-closed（P1-07）**：任务不存在、没有可运行的表、源/目标连接缺失、目标库为空、
/// 查询 SQLite 失败，都返回 `Err`；调用方必须停止本次运行并记录可诊断错误，
/// 绝不能再用 `unwrap_or_default()` 把「算不出来」当成「没有资源冲突」。
pub async fn keys_of(db: &sqlx::SqlitePool, job_id: i64) -> anyhow::Result<Vec<ResKey>> {
    let job = sqlx::query(
        "SELECT source_conn_id, target_conn_id, COALESCE(target_db, '') AS target_db \
         FROM job WHERE id = ?",
    )
    .bind(job_id)
    .fetch_optional(db)
    .await
    .with_context(|| format!("查询任务 #{job_id} 的资源信息失败，无法计算资源锁"))?
    .ok_or_else(|| anyhow!("任务 #{job_id} 不存在，无法计算资源锁"))?;
    let src_id: i64 = job.get("source_conn_id");
    let dst_id: i64 = job.get("target_conn_id");
    let job_target_db: String = job.get("target_db");

    let table_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM job_table WHERE job_id = ?")
        .bind(job_id)
        .fetch_one(db)
        .await
        .with_context(|| format!("查询任务 #{job_id} 的表数量失败，无法计算资源锁"))?;
    if table_count == 0 {
        bail!("任务 #{job_id} 没有可运行的表，无法计算资源锁");
    }

    let (source, _src_db) = conn_endpoint(db, src_id, "源").await?;
    let (dst_raw, dst_db) = conn_endpoint(db, dst_id, "目标").await?;
    // 与 runner::execute 的目标库回退语义保持一致：任务里没填就退回目标连接默认库。
    let target_db = if job_target_db.trim().is_empty() {
        dst_db.as_deref().unwrap_or("").trim().to_string()
    } else {
        job_target_db.trim().to_string()
    };
    if target_db.is_empty() {
        bail!("任务 #{job_id} 的目标库为空且目标连接未配置默认库，无法计算资源锁");
    }
    let target = if job_target_db.trim().is_empty() {
        // 回退到连接默认库后，目标身份仍需使用连接 kind/host/port；从规范化串替换库名即可。
        let (head, _) = dst_raw
            .rsplit_once('/')
            .ok_or_else(|| anyhow!("目标连接身份格式异常：{dst_raw}"))?;
        format!("{head}/{}", target_db.to_ascii_lowercase())
    } else {
        dst_raw
    };

    Ok(vec![ResKey { source, target }])
}

/// 把一组资源键翻成一句人话，用在「排队中」提示里。
pub fn describe(keys: &[ResKey]) -> String {
    if keys.is_empty() {
        return "—".to_string();
    }
    keys.iter()
        .map(|k| k.to_string())
        .collect::<Vec<_>>()
        .join("、")
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;

    async fn mem() -> sqlx::SqlitePool {
        let p = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE conn (id INTEGER PRIMARY KEY, kind TEXT, host TEXT, port INTEGER, database TEXT);\
             CREATE TABLE job (id INTEGER PRIMARY KEY, source_conn_id INTEGER, target_conn_id INTEGER, target_db TEXT);\
             CREATE TABLE job_table (id INTEGER PRIMARY KEY, job_id INTEGER);",
        )
        .execute(&p)
        .await
        .unwrap();
        p
    }

    async fn seed(p: &sqlx::SqlitePool) {
        sqlx::raw_sql(
            "INSERT INTO conn VALUES (1,'HANA','Hana.Example.COM.',30015,'TENANT_A');\
             INSERT INTO conn VALUES (2,'DORIS','doris-fe.example.com',9030,'ODS');\
             INSERT INTO conn VALUES (3,'doris','doris-fe.example.com',9030,'ods');\
             INSERT INTO job VALUES (10,1,2,'');\
             INSERT INTO job VALUES (11,1,3,'ODS');\
             INSERT INTO job_table VALUES (1,10),(2,10),(3,11);",
        )
        .execute(p)
        .await
        .unwrap();
    }

    /// P1-07：资源身份由真实 endpoint+database 规范化，不再依赖各进程不同的 conn.id。
    #[tokio::test]
    async fn keys_are_normalized_real_identities_not_local_conn_ids() {
        let p = mem().await;
        seed(&p).await;
        let a = keys_of(&p, 10).await.unwrap();
        let b = keys_of(&p, 11).await.unwrap();
        assert_eq!(
            a, b,
            "同一真实源端/目标 Doris（大小写与尾点规范化后）必须得到同一资源键"
        );
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].source, "hana://hana.example.com:30015/tenant_a");
        assert_eq!(a[0].target, "doris://doris-fe.example.com:9030/ods");
        assert!(a[0].storage_key().contains(" → "));
        assert!(describe(&a).contains("hana://"));

        // 任务 target_db 留空时按目标连接默认库回退；连接默认库为空则 fail-closed。
        sqlx::query("UPDATE conn SET database='' WHERE id=2")
            .execute(&p)
            .await
            .unwrap();
        let err = keys_of(&p, 10).await.unwrap_err();
        assert!(format!("{err:#}").contains("目标库为空"), "{err:#}");
    }

    /// P1-07：同一源端实例改成不同端口 / 不同源库 / 不同目标库，必须得到不同资源键。
    #[tokio::test]
    async fn different_endpoint_or_database_yields_different_key() {
        let p = mem().await;
        seed(&p).await;
        let base = keys_of(&p, 10).await.unwrap();
        sqlx::query("UPDATE conn SET port=30016 WHERE id=1")
            .execute(&p)
            .await
            .unwrap();
        let other_port = keys_of(&p, 10).await.unwrap();
        assert_ne!(base, other_port, "不同端口属于不同源端实例");

        sqlx::query("UPDATE conn SET port=30015, database='TENANT_B' WHERE id=1")
            .execute(&p)
            .await
            .unwrap();
        let other_db = keys_of(&p, 10).await.unwrap();
        assert_ne!(base, other_db, "不同源库身份不能共用同一把锁");
        assert!(other_db[0].source.contains("tenant_b"));
    }

    /// P1-07：任务不存在 / 连接缺失 / 没有可运行表 / 查询失败都必须 Err（不能当空锁列表）。
    #[tokio::test]
    async fn keys_of_fails_closed_on_missing_or_broken_inputs() {
        let p = mem().await;
        seed(&p).await;
        assert!(keys_of(&p, 999).await.is_err(), "任务不存在必须报错");
        sqlx::query("DELETE FROM conn WHERE id=2")
            .execute(&p)
            .await
            .unwrap();
        let err = keys_of(&p, 10).await.unwrap_err();
        assert!(format!("{err:#}").contains("目标连接"), "{err:#}");
        let p2 = mem().await;
        seed(&p2).await;
        sqlx::query("DELETE FROM job_table WHERE job_id=10")
            .execute(&p2)
            .await
            .unwrap();
        let err = keys_of(&p2, 10).await.unwrap_err();
        assert!(format!("{err:#}").contains("没有可运行的表"), "{err:#}");
        // 查询失败（结构损坏）也必须 Err。
        sqlx::query("DROP TABLE conn").execute(&p2).await.unwrap();
        assert!(keys_of(&p2, 10).await.is_err());
    }
}
