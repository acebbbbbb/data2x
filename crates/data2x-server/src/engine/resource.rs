//! 资源闸门：哪些任务会跟别的任务抢同一份资源。
//!
//! 现在平台里有两处「撞了会互相拖垮」的地方，实测都吃过亏：
//!
//! 1. **同一个源库连接（HANA）**。两张大表同时灌，单张速率从 2–3 万行/秒掉到
//!    5–9 千；三张就掉到 0.2–1 千（README 里的并发速率表）。所以它必须串行。
//! 2. **Doris BE 的内存**。两张 1.19 亿行的大表同时重建，直接
//!    `MEM_LIMIT_EXCEEDED Used=21.19 GB / Limit=21.97 GB`。
//!
//! 规则只有一条：**同一个 (源库连接, 目标库) 同一时刻只允许一个同步在跑**。
//! 这条规则抓得住真正的问题，又不会把本来就不冲突的同步（不同源库）
//! 硬串成一条长队。
//!
//! 用 `try_lock` 而不是排队等：等下去的话，源端一个大表跑三小时，
//! 后面提上来的十几张表全在内存里挂着，界面上看起来像「卡住」。
//! 拿不到就直接跳过，并把原因写在运行事件里。数据会不会漏？
//! 不会——每个定时任务下一轮还会再来；变更队列的水位本来就只在成功后推进。

use sqlx::Row;
use std::collections::HashMap;
use std::sync::Mutex;

/// (源库连接, 目标库名称)
pub type ResKey = (i64, String);
/// (run id, 占住这把闸门的开始时刻)
pub type Holder = (i64, chrono::DateTime<chrono::Local>);

/// 一把闸门。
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
                "资源 {}#{} 已被 run #{who} 占用（{} 起），run #{run_id} 让它先跑",
                key.0,
                key.1,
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

/// 一次运行会占到的所有资源键。
///
/// 取「本任务所有表用到的全部 (源连接, 目标库) 组合」而不是逐表上锁：
/// 一个运行是一整体的，跑到一半放锁会让另一张表插进来。
pub async fn keys_of(db: &sqlx::SqlitePool, job_id: i64) -> anyhow::Result<Vec<ResKey>> {
    // 连接与目标库只存在任务头上（job_table 只有 source_schema/source_table/target_table），
    // 一开始按 jt.source_conn_id 取，SQL 直接报 no such column —— 表结构里根本没这一列，
    // 结果闸门一个资源键都算不出来，等于没装（实测两个同源任务照样同时跑）。
    let rows = sqlx::query(
        "SELECT DISTINCT j.source_conn_id AS sc, j.target_db AS td \
         FROM job_table jt JOIN job j ON j.id = jt.job_id WHERE jt.job_id = ?",
    )
    .bind(job_id)
    .fetch_all(db)
    .await?;
    let mut out = Vec::new();
    for r in rows {
        let sc: Option<i64> = r.get("sc");
        let td: Option<String> = r.get("td");
        if let Some(sc) = sc {
            out.push((sc, td.unwrap_or_else(|| "-".to_string())));
        }
    }
    Ok(out)
}

/// 把一组资源键翻成一句人话，用在「排队中」提示里。
pub fn describe(keys: &[ResKey]) -> String {
    if keys.is_empty() {
        return "—".to_string();
    }
    keys.iter()
        .map(|(c, d)| format!("源库#{c} → {d}"))
        .collect::<Vec<_>>()
        .join("、")
}
