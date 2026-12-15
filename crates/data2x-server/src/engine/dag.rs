//! 任务依赖：上游成功过才允许下游触发。
//!
//! 只做「按最近一次成功」的软依赖：不用等上游本轮的 run id（那会要求严格的
//! 触发顺序），只要 lookback 窗口内有成功记录就放行——这样上游失败一次不会
//! 把下游永久卡死，同时也挡住「上游还没跑完下游就抢跑」。
//!
//! 边的方向统一成 `(上游, 下游)`，即库里 `(depends_on, job_id)`：
//! - 调度时 `blocked()` 只看一个任务的入边；
//! - 级联时 `bfs()` / `topo_order()` 顺着出边往下走；
//! - `/api/job-graph` 的 `from → to` 也是同一个方向，前端不用再翻。
//!
//! 为什么是 lookback 软依赖而不是「等上游本轮成功」：上游按自己的 cron 跑，
//! 下游可能一天才跑一次。硬等待要么把下游一直挂住，要么得引入状态机 + 补偿；
//! lookback 窗口是运维上最便宜、事后也最容易解释的语义——「最近一天成功过」。

use crate::state::AppState;
use chrono::{DateTime, Local};
use sqlx::Row;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

/// 单个任务最多允许几个上游。
///
/// 上限不是技术限制，是给界面和排障留一个心理边界：20 个上游已经足够覆盖
/// 「ODS 一张表喂下游几个汇总任务」的常见形态，再多的依赖关系人自己也读不懂。
pub const MAX_UPSTREAM: usize = 20;

/// 返回 Some(原因) 表示本轮不该触发。
pub async fn blocked(state: &AppState, job_id: i64) -> Option<String> {
    // 一条 SQL 把「上游 id / lookback / 名字 / 最近一次成功时间」全带出来，
    // 不为每个上游再查一次库（依赖一多就是 N+1，而调度是 15 秒一轮的热路径）。
    //
    // 子查询取最近一次 SUCCEEDED：按 id 倒序而不是时间倒序，id 单调、不受
    // 时区/时钟回拨影响。finished_at 可能为空（历史数据 / 异常收敛路径），
    // 回退 started_at——「成功过」比「什么时候结束」重要，缺时间不该误判失败。
    let rows = sqlx::query(
        "SELECT d.depends_on AS up_id, d.lookback AS lookback, j.name AS name, \
                (SELECT COALESCE(r.finished_at, r.started_at) FROM run r \
                  WHERE r.job_id = d.depends_on AND r.status = 'SUCCEEDED' \
                  ORDER BY r.id DESC LIMIT 1) AS last_at \
         FROM job_dep d LEFT JOIN job j ON j.id = d.depends_on \
         WHERE d.job_id = ? ORDER BY d.depends_on",
    )
    .bind(job_id)
    .fetch_all(&state.db)
    .await;

    // 依赖是软约束：偶发读失败不该让整条调度链停摆，放行并留 warn，
    // 和 scheduler 里 busy() 出错时「照常触发」是同一套可用性取舍。
    let rows = match rows {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!("任务 #{job_id} 读取依赖失败，本轮按无依赖放行: {e:#}");
            return None;
        }
    };
    if rows.is_empty() {
        return None;
    }

    let now = Local::now();
    for row in rows {
        let up_id: i64 = row.get("up_id");
        let lookback: i64 = row.get("lookback");
        let name: Option<String> = row.get("name");
        let Some(name) = name else {
            // JOIN 不到 job：跨库/关闭外键时可能留下这种脏边，tick() 会清，
            // 但在清掉前必须挡住——「上游不存在」绝不能当作「上游成功」。
            return Some(format!("上游任务 #{up_id} 不存在"));
        };
        let last_at: Option<String> = row.get("last_at");
        if !succeeded_within(last_at.as_deref(), now, lookback) {
            return Some(format!(
                "上游任务 #{up_id}「{name}」最近 {lookback} 秒内没有成功记录"
            ));
        }
    }
    None
}

/// 上游最近一次成功是否落在 lookback 窗口内。时间戳是 `db::now()` 写的本地
/// RFC3339；解析失败按「没有成功记录」处理——宁可多等一轮，不拿脏数据放行。
fn succeeded_within(last_at: Option<&str>, now: DateTime<Local>, lookback: i64) -> bool {
    let Some(s) = last_at else {
        return false;
    };
    let Ok(t) = DateTime::parse_from_rfc3339(s) else {
        return false;
    };
    // 负数（时钟漂移产生的「未来」时间）也视为刚成功：几秒偏差不该把下游卡死。
    now.signed_duration_since(t.with_timezone(&Local))
        .num_seconds()
        <= lookback
}

/// 所有依赖边，方向 `(上游, 下游)`。
pub async fn load_edges(state: &AppState) -> anyhow::Result<Vec<(i64, i64)>> {
    let rows = sqlx::query("SELECT depends_on, job_id FROM job_dep")
        .fetch_all(&state.db)
        .await?;
    Ok(rows
        .iter()
        .map(|r| (r.get::<i64, _>("depends_on"), r.get::<i64, _>("job_id")))
        .collect())
}

/// 全部下游（不含自己）。BFS + visited：脏数据里即使有环也不会转不出来。
pub async fn downstream(state: &AppState, job_id: i64) -> anyhow::Result<Vec<i64>> {
    let edges = load_edges(state).await?;
    Ok(bfs(job_id, &edges))
}

/// 顺着 `上游 → 下游` 的边做 BFS，返回从 start 可达的任务（不含 start）。
///
/// 抽成纯函数是为了能单测：BFS 的 visited 是防环的最后一道兜底——建边时虽然
/// 已经拒绝环，但历史库/手工改库仍可能留下环，巡检逻辑不能因此死循环。
pub fn bfs(start: i64, edges: &[(i64, i64)]) -> Vec<i64> {
    let mut adj: HashMap<i64, Vec<i64>> = HashMap::new();
    for &(from, to) in edges {
        adj.entry(from).or_default().push(to);
    }
    let mut visited: HashSet<i64> = HashSet::new();
    visited.insert(start);
    let mut queue: VecDeque<i64> = VecDeque::from([start]);
    let mut out = Vec::new();
    while let Some(cur) = queue.pop_front() {
        if let Some(nexts) = adj.get(&cur) {
            for &nxt in nexts {
                if visited.insert(nxt) {
                    out.push(nxt);
                    queue.push_back(nxt);
                }
            }
        }
    }
    out
}

/// `start` 可达子图的拓扑序，`start` 本身排在最前（级联时要先拉它再拉下游）。
///
/// 用 Kahn 算法而不是 DFS 逆后序：环上剩余节点的「补在末尾」需要显式知道自己
/// 有没有排完，Kahn 天然能算出来。正常情况下不会走到补末尾分支——建边时已经
/// 拒绝环；这里只是让历史脏数据下每个下游仍会被触发，而不是一声不响漏掉。
pub fn topo_order(start: i64, edges: &[(i64, i64)]) -> Vec<i64> {
    let mut reachable: HashSet<i64> = HashSet::new();
    reachable.insert(start);
    reachable.extend(bfs(start, edges));

    let mut indeg: HashMap<i64, usize> = reachable.iter().map(|&n| (n, 0)).collect();
    let mut adj: HashMap<i64, Vec<i64>> = HashMap::new();
    for &(from, to) in edges {
        if reachable.contains(&from) && reachable.contains(&to) {
            adj.entry(from).or_default().push(to);
            if let Some(d) = indeg.get_mut(&to) {
                *d += 1;
            }
        }
    }
    // BTreeSet 而不是队列：同一层有多个可跑任务时按 id 升序，行为可复现，
    // 单测也就不用依赖 HashMap 的随机顺序。
    let mut ready: BTreeSet<i64> = indeg
        .iter()
        .filter(|(_, d)| **d == 0)
        .map(|(&n, _)| n)
        .collect();
    let mut out = Vec::with_capacity(reachable.len());
    while let Some(n) = ready.pop_first() {
        out.push(n);
        if let Some(nexts) = adj.get(&n) {
            for &m in nexts {
                if let Some(d) = indeg.get_mut(&m) {
                    *d -= 1;
                    if *d == 0 {
                        ready.insert(m);
                    }
                }
            }
        }
    }
    if out.len() < reachable.len() {
        let done: HashSet<i64> = out.iter().copied().collect();
        let mut rest: Vec<i64> = reachable
            .iter()
            .copied()
            .filter(|n| !done.contains(n))
            .collect();
        rest.sort_unstable();
        out.extend(rest);
    }
    out
}

/// 返回一个环（`[a, b, c, a]`，首尾相同）；无环返回 None。
///
/// 边的方向 `(from, to)` 不影响环的判定（整体反向仍是同一个环），但会决定
/// 返回路径的读法。这里按 `(上游, 下游)` 传入，所以路径读作「谁依赖谁」。
pub fn detect_cycle(edges: &[(i64, i64)]) -> Option<Vec<i64>> {
    let mut nodes: BTreeSet<i64> = BTreeSet::new();
    let mut adj: BTreeMap<i64, Vec<i64>> = BTreeMap::new();
    for &(from, to) in edges {
        nodes.insert(from);
        nodes.insert(to);
        adj.entry(from).or_default().push(to);
    }

    // 0=未访问 1=在当前 DFS 栈上 2=已完成
    let mut color: HashMap<i64, u8> = HashMap::new();
    let mut stack: Vec<i64> = Vec::new();
    for &n in &nodes {
        if color.get(&n).copied().unwrap_or(0) == 0 {
            if let Some(cycle) = dfs_find_cycle(n, &adj, &mut color, &mut stack) {
                return Some(cycle);
            }
        }
    }
    None
}

/// 迭代栈回溯到「环的入口」：从当前 DFS 路径里截出 m..末尾，再补回 m，
/// 得到 `m → … → m` 这样能直接展示给用户看的完整环路。
fn dfs_find_cycle(
    node: i64,
    adj: &BTreeMap<i64, Vec<i64>>,
    color: &mut HashMap<i64, u8>,
    path: &mut Vec<i64>,
) -> Option<Vec<i64>> {
    color.insert(node, 1);
    path.push(node);
    if let Some(nexts) = adj.get(&node) {
        for &next in nexts {
            match color.get(&next).copied().unwrap_or(0) {
                0 => {
                    if let Some(cycle) = dfs_find_cycle(next, adj, color, path) {
                        return Some(cycle);
                    }
                }
                1 => {
                    let start = path.iter().position(|&x| x == next).unwrap_or(0);
                    let mut cycle = path[start..].to_vec();
                    cycle.push(next);
                    return Some(cycle);
                }
                _ => {}
            }
        }
    }
    path.pop();
    color.insert(node, 2);
    None
}

/// 调度循环钩子（巡检依赖里指向已删任务的边）。
///
/// `job_dep` 虽然有 `ON DELETE CASCADE`，但 SQLite 的外键是否生效取决于连接
/// 上的 `PRAGMA foreign_keys`；历史库、手工改库、跨服务写库都可能留下悬空边。
/// 这些边不清掉的话，`blocked()` 会一直报「上游不存在」，任务看起来永远被卡住，
/// 依赖图里也会画出指向空节点的箭头。
pub async fn tick(state: &AppState) -> anyhow::Result<()> {
    let bad_dep = sqlx::query("DELETE FROM job_dep WHERE depends_on NOT IN (SELECT id FROM job)")
        .execute(&state.db)
        .await?;
    let bad_job = sqlx::query("DELETE FROM job_dep WHERE job_id NOT IN (SELECT id FROM job)")
        .execute(&state.db)
        .await?;
    // 自依赖是建边时就被拒的非法边；历史数据里若存在，必然让任务永远等自己。
    let self_edge = sqlx::query("DELETE FROM job_dep WHERE job_id = depends_on")
        .execute(&state.db)
        .await?;
    let removed = bad_dep.rows_affected() + bad_job.rows_affected() + self_edge.rows_affected();
    if removed > 0 {
        tracing::info!("依赖巡检：清理了 {removed} 条无效依赖边（指向已删任务或自依赖）");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_cycle_covers_none_self_two_and_three() {
        // 无环：链 1→2→3 与一个菱形 1→{2,3}→4
        assert_eq!(detect_cycle(&[]), None);
        assert_eq!(detect_cycle(&[(1, 2), (2, 3)]), None);
        assert_eq!(detect_cycle(&[(1, 2), (1, 3), (2, 4), (3, 4)]), None);
        // 自环
        assert_eq!(detect_cycle(&[(7, 7)]), Some(vec![7, 7]));
        // 两节点环
        assert_eq!(detect_cycle(&[(1, 2), (2, 1)]), Some(vec![1, 2, 1]));
        // 三节点环
        assert_eq!(
            detect_cycle(&[(1, 2), (2, 3), (3, 1)]),
            Some(vec![1, 2, 3, 1])
        );
        // 环之外还有一条无关的链，不能误报
        assert_eq!(
            detect_cycle(&[(10, 11), (11, 10), (1, 2)]),
            Some(vec![10, 11, 10])
        );
    }

    #[test]
    fn bfs_visits_downstream_once_and_survives_dirty_cycle() {
        // 1→2→4, 1→3→4，另有一条 4→2 的历史脏边：BFS 必须靠 visited 停下
        let edges = [(1, 2), (1, 3), (2, 4), (3, 4), (4, 2)];
        assert_eq!(bfs(1, &edges), vec![2, 3, 4]);
        // 从中间开始只拿它下半段，不会反向摸到 1
        assert_eq!(bfs(2, &edges), vec![4]);
        // 叶子没有下游
        assert!(bfs(5, &edges).is_empty());
    }

    #[test]
    fn topo_order_puts_upstream_before_downstream() {
        // 1→2→4, 1→3→4：4 必须最后，1 必须第一；同层按 id 升序
        let edges = [(1, 2), (1, 3), (2, 4), (3, 4)];
        assert_eq!(topo_order(1, &edges), vec![1, 2, 3, 4]);
        // 从中间级联：只排 2 的下游，不把上游 1 带进来
        assert_eq!(topo_order(2, &edges), vec![2, 4]);
        // 历史脏环：不能少节点（每个下游仍要触发），环上节点补在末尾
        let dirty = [(1, 2), (2, 3), (3, 2)];
        let order = topo_order(1, &dirty);
        assert_eq!(order.len(), 3);
        assert_eq!(order[0], 1);
        assert!(order.contains(&2) && order.contains(&3));
    }

    #[test]
    fn success_window_uses_latest_success_time() {
        let now = DateTime::parse_from_rfc3339("2026-12-05T12:00:00+08:00")
            .expect("测试时间戳固定合法")
            .with_timezone(&Local);
        // 恰好在窗口边界算成功（<= lookback）
        assert!(succeeded_within(
            Some("2026-12-05T11:00:00+08:00"),
            now,
            3600
        ));
        // 超出一秒就不算
        assert!(!succeeded_within(
            Some("2026-12-05T10:59:59+08:00"),
            now,
            3600
        ));
        // 没成功过 / 脏时间戳 → 一律视为不在窗口内
        assert!(!succeeded_within(None, now, 3600));
        assert!(!succeeded_within(Some("not-a-time"), now, 3600));
        // 时钟漂移产生「未来」时间：视为刚成功，不能因此卡死下游
        assert!(succeeded_within(
            Some("2026-12-05T12:00:05+08:00"),
            now,
            3600
        ));
    }
}
