//! 数据质量门禁：同步成功后按目标表执行断言，结果写 `quality_result`。
//!
//! 为什么断言要跑在 Doris 上：目标表才是「同步之后的数据」。在源端查只能证明源是对的，
//! 证明不了落库是完整的——丢行、类型截断、Unique Key 去重、分区没提交都可能发生。
//!
//! 契约（见 docs/CHANGES_V080.md）：
//! - `quality_check.kind` ∈ `row_count | not_null | unique | accepted_values | freshness`
//! - `params` 是 JSON 文本，每种 kind 的字段不同，见 [`build_assert`] 里的分支
//! - severity=`warn` 只留结果；severity=`error` 且失败时，往 run_event 记一条 error，
//!   并把 run.message 追加「质量门禁未通过」（同一次运行只追加一次）
//!
//! 关键取舍：
//! 1. 单条检查出错（SQL 报错、超时、params 被改坏）**不让整批失败**——记成 ok=0 的结果
//!    再继续下一条。门禁的意义是「列出所有问题」，第一条就中断的话下一个问题要等一天。
//! 2. SQL 生成与「判过/判不过」拆成 [`Assert`] / [`Eval`]，这样不用连库就能单测，
//!    也避免「SQL 写对了但判定方向反了」这种只在生产才暴露的错。
//! 3. 计数类断言一律返回 `COUNT(*)` 标量，「期望值」留在 Rust 里判断：SQL 只管取数，
//!    判定逻辑集中在一处，改阈值不用改 SQL。

use crate::api::connections::load_cfg;
use crate::meta::ConnCfg;
use crate::state::AppState;
use anyhow::{anyhow, bail, Context};
use chrono::{Local, NaiveDate};
use serde_json::Value;
use sqlx::Row;
use std::time::Duration;

/// 单条断言允许在 Doris 上跑多久。
///
/// 同步大表时 `COUNT(*)` 可能要几十秒，但门禁是挂在运行结束后的收尾动作，
/// 不能反过来把一次运行挂死；超时按失败记录，人能看见「这条没跑出来」。
const CHECK_TIMEOUT: Duration = Duration::from_secs(60);

/// 支持的五种断言（顺序与文档一致，也用于报错时的提示文案）。
pub const KINDS: [&str; 5] = [
    "row_count",
    "not_null",
    "unique",
    "accepted_values",
    "freshness",
];

/// `quality_check` 的一行（只取执行断言需要的列）。
#[derive(Debug, Clone)]
pub struct CheckRow {
    pub id: i64,
    pub name: String,
    pub kind: String,
    pub table_name: String,
    pub column_name: String,
    pub params: String,
    pub severity: String,
    /// 定时执行的间隔（分钟）；0 表示只挂在任务跑完之后
    pub interval_mins: i64,
    /// 上次定时执行的时间（unix 秒）；0 表示还没跑过
    pub last_run_ts: i64,
}

impl CheckRow {
    pub fn from_row(r: &sqlx::sqlite::SqliteRow) -> Self {
        Self {
            id: r.get("id"),
            name: r.get("name"),
            kind: r.get("kind"),
            table_name: r.get("table_name"),
            column_name: r.get("column_name"),
            params: r.get("params"),
            severity: r.get("severity"),
            interval_mins: r.get("interval_mins"),
            last_run_ts: r.get("last_run_ts"),
        }
    }
}

/// 一条断言执行完的结论。`message` 通过时为空，失败时写人话原因。
#[derive(Debug, Clone, PartialEq)]
pub struct Outcome {
    pub ok: bool,
    /// 实际观测值（行数 / 空值数 / 非法值数 / 最大日期）
    pub value: String,
    /// 期望的文案（写进结果表，事后不用翻 check 定义也能看懂当时想校验什么）
    pub expect: String,
    pub message: String,
}

impl Outcome {
    fn fail(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            value: String::new(),
            expect: String::new(),
            message: msg.into(),
        }
    }
}

/// 断言编译后的形态：一条 SQL + 期望文案 + 判定方式。
#[derive(Debug, Clone, PartialEq)]
pub struct Assert {
    pub sql: String,
    /// 这次断言在检查什么（「行数」「空值数」…），只用于生成失败原因
    pub what: &'static str,
    pub expect: String,
    pub eval: Eval,
}

/// 判定方式。和 SQL 分开：SQL 负责取数，这里负责「这个数算不算过」。
#[derive(Debug, Clone, PartialEq)]
pub enum Eval {
    /// 行数落在 `[min, max]` 之间；`max=None` 表示不设上限
    CountRange { min: i64, max: Option<i64> },
    /// 计数必须为 0（空值数 / 重复组数 / 非法值数）
    ZeroCount,
    /// 最新日期距今不能超过 `days` 天（列是 yyyymmdd 字符串）
    MaxLagDays { days: i64 },
}

impl Assert {
    /// 把 Doris 返回的原始文本判成结论。
    pub fn evaluate(&self, raw: &str) -> anyhow::Result<Outcome> {
        match &self.eval {
            Eval::CountRange { min, max } => {
                let n: i64 = raw
                    .trim()
                    .parse()
                    .with_context(|| format!("计数结果不是整数：{raw}"))?;
                let ok = n >= *min && max.is_none_or(|m| n <= m);
                Ok(Outcome {
                    ok,
                    value: n.to_string(),
                    expect: self.expect.clone(),
                    message: if ok {
                        String::new()
                    } else {
                        format!("{} {n}，期望 {}", self.what, self.expect)
                    },
                })
            }
            Eval::ZeroCount => {
                let n: i64 = raw
                    .trim()
                    .parse()
                    .with_context(|| format!("计数结果不是整数：{raw}"))?;
                let ok = n == 0;
                Ok(Outcome {
                    ok,
                    value: n.to_string(),
                    expect: self.expect.clone(),
                    message: if ok {
                        String::new()
                    } else {
                        format!("{} {n}，期望 0", self.what)
                    },
                })
            }
            Eval::MaxLagDays { days } => {
                let seen = raw.trim();
                if seen.is_empty() || seen.eq_ignore_ascii_case("null") {
                    return Ok(Outcome {
                        ok: false,
                        value: String::new(),
                        expect: self.expect.clone(),
                        message: "表里没有可用的日期（MAX 返回空），无法判断新鲜度".into(),
                    });
                }
                let d = parse_yyyymmdd(seen).ok_or_else(|| {
                    anyhow!("无法解析最大日期 {seen}（期望 yyyymmdd 字符串，如 20261205）")
                })?;
                let lag = (Local::now().date_naive() - d).num_days();
                let ok = lag <= *days;
                Ok(Outcome {
                    ok,
                    value: seen.to_string(),
                    expect: self.expect.clone(),
                    message: if ok {
                        String::new()
                    } else {
                        format!("最新日期 {seen} 距今 {lag} 天，超过允许的 {days} 天")
                    },
                })
            }
        }
    }
}

/// 把 kind 归一化成小写并校验；非法 kind 返回错误（调用方据此报 400 / 记失败结果）。
pub fn normalize_kind(kind: &str) -> anyhow::Result<&'static str> {
    let k = kind.trim().to_ascii_lowercase();
    KINDS.iter().copied().find(|x| *x == k).ok_or_else(|| {
        anyhow!(
            "不支持的检查类型「{}」，可选：{}",
            kind.trim(),
            KINDS.join(" / ")
        )
    })
}

/// 校验一条检查定义（不连库）：kind 合法、params 是合法 JSON 且字段齐全。
///
/// API 的 POST/PUT 用它挡掉非法定义（返回 400）；执行前还会再校验一次，
/// 因为库里的老数据可能被手工改坏，那时候是「记一条失败结果」而不是拒绝整个运行。
pub fn validate_definition(kind: &str, column_name: &str, params: &str) -> anyhow::Result<()> {
    let kind = normalize_kind(kind)?;
    build_assert("db", "table", kind, column_name, params)?;
    Ok(())
}

/// 生成一条断言。`table` 可以带库名（`warehouses.ZTBI_X`），也可以只是表名。
///
/// 每种 kind 的 params 见函数体里的分支；非法定义直接 Err，由调用方决定是 400 还是失败结果。
pub fn build_assert(
    db: &str,
    table: &str,
    kind: &str,
    column_name: &str,
    params: &str,
) -> anyhow::Result<Assert> {
    let kind = normalize_kind(kind)?;
    let p = parse_params(params)?;

    // 目标表在 Doris，不带库名；库名取 job.target_db。这里统一拆一次，避免
    // 「检查项里写 warehouses.T 但任务只给了 T」时拼出 warehouses.warehouses.T。
    let (embedded_db, table) = split_qualified(table);
    let db = if db.trim().is_empty() {
        embedded_db.unwrap_or_default()
    } else {
        db.trim().to_string()
    };
    if db.is_empty() {
        bail!("缺少库名，无法拼出 <库>.<表>");
    }
    if table.is_empty() {
        bail!("缺少表名");
    }
    let from = format!("{}.{}", ident(&db), ident(&table));

    match kind {
        // 行数闸门：同步最典型的故障是「任务跑成功了但一行没写」或者「重复灌了两遍」，
        // 这两种在行数上立刻露馅，所以 min/max 两头都要能卡。
        "row_count" => {
            let min = match p.get("min") {
                None | Some(Value::Null) => 0,
                Some(v) => v
                    .as_i64()
                    .ok_or_else(|| anyhow!("row_count.min 必须是整数"))?,
            };
            if min < 0 {
                bail!("row_count.min 不能为负");
            }
            let max = match p.get("max") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    v.as_i64()
                        .ok_or_else(|| anyhow!("row_count.max 必须是整数或 null"))?,
                ),
            };
            if let Some(m) = max {
                if min > m {
                    bail!("row_count.min({min}) 大于 max({m})，这个断言永远不可能通过");
                }
            }
            Ok(Assert {
                sql: format!("SELECT COUNT(*) FROM {from}"),
                what: "行数",
                expect: match max {
                    Some(m) => format!("{min} ~ {m} 行"),
                    None => format!(">= {min} 行"),
                },
                eval: Eval::CountRange { min, max },
            })
        }
        // 非空：主键列/单号列出现 NULL 往往意味着上游映射错位或落库被截断。
        // 只查 IS NULL，不把空串算进去——SAP 的大量字段用空串表示「没有值」，
        // 把空串也判失败会让几乎所有表都过不了；空串是否合法应由 accepted_values 决定。
        "not_null" => {
            let col = column_of(&p, column_name, "not_null")?;
            Ok(Assert {
                sql: format!("SELECT COUNT(*) FROM {from} WHERE {} IS NULL", ident(&col)),
                what: "空值数",
                expect: "0 个空值".into(),
                eval: Eval::ZeroCount,
            })
        }
        // 唯一性：Doris Unique Key 表写入时会按 key 去重，重复行本身不报错，
        // 只表现为「行数比源端少」，所以必须回到数据里按业务键分组查。
        "unique" => {
            let cols = columns_of(&p, column_name)?;
            let list = cols.iter().map(|c| ident(c)).collect::<Vec<_>>().join(", ");
            Ok(Assert {
                // 派生表必须带别名 t（Doris 和 MySQL 一样不接受匿名子查询）
                sql: format!(
                    "SELECT COUNT(*) FROM (SELECT {list} FROM {from} GROUP BY {list} HAVING COUNT(*) > 1) t"
                ),
                what: "重复组数",
                expect: "0 组重复".into(),
                eval: Eval::ZeroCount,
            })
        }
        // 枚举值：状态列、客户端、公司代码这类「只允许若干合法取值」的列，
        // 出现表外的值通常是上游口径变了没人通知，属于数据事故前兆。
        "accepted_values" => {
            let col = column_of(&p, column_name, "accepted_values")?;
            let values = p
                .get("values")
                .and_then(Value::as_array)
                .ok_or_else(|| anyhow!("accepted_values 需要 values 数组"))?;
            if values.is_empty() {
                bail!("accepted_values 的 values 不能为空（空列表会让断言没有意义）");
            }
            let mut lits = Vec::with_capacity(values.len());
            for v in values {
                match v {
                    Value::String(s) => lits.push(string_literal(s)),
                    Value::Number(n) => lits.push(n.to_string()),
                    Value::Bool(b) => lits.push(if *b { "TRUE" } else { "FALSE" }.to_string()),
                    // NOT IN (NULL) 的结果是 NULL 而不是 TRUE：带 null 的列表会把非法行
                    // 静默漏掉，比报错还坏，所以这里直接拒绝。
                    Value::Null => bail!(
                        "accepted_values 的 values 不能包含 null（NOT IN (NULL) 恒为 NULL，会漏掉非法行）"
                    ),
                    other => bail!(
                        "accepted_values 的 values 只支持字符串/数字/布尔，收到 {other}"
                    ),
                }
            }
            Ok(Assert {
                sql: format!(
                    "SELECT COUNT(*) FROM {from} WHERE {} NOT IN ({})",
                    ident(&col),
                    lits.join(", ")
                ),
                what: "非法值数",
                expect: format!("取值仅限 {}", short(&values_text(values))),
                eval: Eval::ZeroCount,
            })
        }
        // 新鲜度：同步最隐蔽的故障是「任务绿了，但同步的是上个月的数据」
        // （增量水位没推进 / 分区没轮转）。用日期列的最大值距今多少天来卡。
        "freshness" => {
            let col = column_of(&p, column_name, "freshness")?;
            let days = match p.get("max_lag_days") {
                Some(v) if !v.is_null() => v
                    .as_i64()
                    .ok_or_else(|| anyhow!("freshness.max_lag_days 必须是整数"))?,
                _ => bail!("freshness 需要 max_lag_days（允许的最大滞后天数）"),
            };
            if days < 0 {
                bail!("freshness.max_lag_days 不能为负");
            }
            Ok(Assert {
                sql: format!("SELECT MAX({}) FROM {from}", ident(&col)),
                what: "最新日期",
                expect: format!("最新日期距今 <= {days} 天"),
                eval: Eval::MaxLagDays { days },
            })
        }
        // normalize_kind 已经挡掉了其它值，这里只是让 match 闭合
        other => bail!("不支持的检查类型「{other}」"),
    }
}

/// 对某个 job 关联的目标表执行启用的检查，返回执行条数。
///
/// 由 runner 在同步成功后调用；`run_id` 用来把结果与运行对上，也用于追加门禁失败标记。
/// 返回的是「执行过的条数」（含失败条），不是「通过的条数」——调用方想知道门禁覆盖了多少。
pub async fn run_for_job(state: &AppState, job_id: i64, run_id: i64) -> anyhow::Result<usize> {
    let (db, tables) = job_targets(state, job_id).await?;
    if tables.is_empty() {
        return Ok(0);
    }
    let cfg = doris_cfg(state, Some(job_id)).await?;
    // job.target_db 是主口径；为空（老任务没填）时退到 Doris 连接自己配置的库，
    // 否则拼不出 <库>.<表>，所有断言都会变成「缺库名」失败。
    let db = if db.is_empty() {
        cfg.database.clone().unwrap_or_default().trim().to_string()
    } else {
        db
    };
    if db.is_empty() {
        bail!("任务 {job_id} 没有目标库（job.target_db 与 Doris 连接的 database 都为空）");
    }

    let mut n = 0usize;
    for raw in &tables {
        // 契约里 target_table 不带库名，但历史配置/手工导入常常写成 db.table。
        // 这里统一剥一次：库名以 job.target_db 为准，表名只留后半段，
        // 否则会拼出 `db`.`db`.`table` 这种不存在的标识符。
        let (embedded_db, table) = split_qualified(raw);
        let table_db = if !db.is_empty() {
            db.clone()
        } else {
            embedded_db.unwrap_or_default()
        };
        if table_db.is_empty() {
            tracing::warn!("质量门禁：任务 {job_id} 的目标表 {raw} 没有库名，跳过");
            continue;
        }
        let checks = load_checks(state, &table_db, &table).await?;
        for c in &checks {
            execute_check(state, &cfg, c, &table_db, &table, job_id, run_id).await;
            n += 1;
        }
        if !checks.is_empty() {
            tracing::info!(
                "质量门禁：{table_db}.{table} 执行 {} 条检查（run {run_id}）",
                checks.len()
            );
        }
    }
    Ok(n)
}

/// 手动执行一条检查（HTTP `POST /api/quality/checks/{id}/run`）。
///
/// 手动执行不属于任何运行，`job_id`/`run_id` 传 0：结果照样落库，但不写 run_event、
/// 不动 run.message（没有 run 可写，也不该把某次历史运行搞红）。
pub async fn run_one(
    state: &AppState,
    check_id: i64,
    job_id: i64,
    run_id: i64,
) -> anyhow::Result<Outcome> {
    let r = sqlx::query(
        "SELECT id, name, kind, table_name, column_name, params, severity, interval_mins, last_run_ts \
         FROM quality_check WHERE id = ?",
    )
    .bind(check_id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| anyhow!("检查 {check_id} 不存在"))?;
    let check = CheckRow::from_row(&r);
    let cfg = doris_cfg(state, Some(job_id)).await?;
    let (db, table) = resolve_target(state, &check, job_id, &cfg).await?;
    Ok(execute_check(state, &cfg, &check, &db, &table, job_id, run_id).await)
}

/// 在 Doris 上跑一条断言并落结果；失败也只返回 `Outcome`，不向上抛。
///
/// severity=error 且失败时：写 run_event + 给 run.message 追加标记。标记的「只追加一次」
/// 由 SQL 里的 INSTR 守卫保证——run_for_job 可能被多次调用（重试、多张表失败），
/// 每次失败都追加会得到一长串重复文本。
async fn execute_check(
    state: &AppState,
    cfg: &ConnCfg,
    check: &CheckRow,
    db: &str,
    table: &str,
    job_id: i64,
    run_id: i64,
) -> Outcome {
    let outcome = match build_assert(db, table, &check.kind, &check.column_name, &check.params) {
        Err(e) => Outcome::fail(format!("断言定义无效：{e:#}")),
        Ok(a) => match run_assert_sql(cfg, &a).await {
            Err(e) => Outcome::fail(format!("执行失败：{e:#}")),
            Ok(raw) => match a.evaluate(&raw) {
                Ok(o) => o,
                Err(e) => Outcome::fail(format!("结果判定失败：{e:#}")),
            },
        },
    };
    save_result(state, check.id, job_id, run_id, &outcome).await;

    if !outcome.ok && check.severity.eq_ignore_ascii_case("error") && run_id > 0 {
        crate::db::event(
            &state.db,
            run_id,
            "error",
            Some(table),
            &format!("质量门禁未通过：{} {}", check.name, outcome.message),
        )
        .await;
        flag_run(state, run_id).await;
    }
    outcome
}

/// 执行断言的取数 SQL，返回原始文本（计数或 MAX 值）。
///
/// 计数类走 `scalar_i64`（一条查询一个值），新鲜度要取字符串（varchar 的 yyyymmdd），
/// 走 `query_once` 拿文本——不在这里做判定，判定交给 [`Assert::evaluate`]。
async fn run_assert_sql(cfg: &ConnCfg, a: &Assert) -> anyhow::Result<String> {
    let fut = async {
        match &a.eval {
            Eval::MaxLagDays { .. } => {
                let (_cols, rows) = crate::meta::mysql::query_once(cfg, &a.sql).await?;
                Ok::<String, anyhow::Error>(
                    rows.into_iter()
                        .next()
                        .and_then(|r| r.into_iter().next())
                        .unwrap_or_default(),
                )
            }
            _ => Ok(crate::meta::mysql::scalar_i64(cfg, &a.sql)
                .await?
                .to_string()),
        }
    };
    match tokio::time::timeout(CHECK_TIMEOUT, fut).await {
        Ok(r) => r,
        Err(_) => bail!(
            "检查超过 {} 秒未返回（Doris 可能正忙）",
            CHECK_TIMEOUT.as_secs()
        ),
    }
}

/// 取该 job 的目标库与目标表。
async fn job_targets(state: &AppState, job_id: i64) -> anyhow::Result<(String, Vec<String>)> {
    let target_db: Option<String> =
        sqlx::query_scalar::<_, String>("SELECT target_db FROM job WHERE id = ?")
            .bind(job_id)
            .fetch_optional(&state.db)
            .await?;
    let target_db = target_db.ok_or_else(|| anyhow!("任务 {job_id} 不存在"))?;
    let rows: Vec<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT target_table FROM job_table WHERE job_id = ?",
    )
    .bind(job_id)
    .fetch_all(&state.db)
    .await?;
    let tables = rows
        .into_iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    Ok((target_db.trim().to_string(), tables))
}

/// 取该表启用的检查。带库名（`db.table`）和不带库名（`table`）两种写法都匹配。
async fn load_checks(state: &AppState, db: &str, table: &str) -> anyhow::Result<Vec<CheckRow>> {
    let qualified = format!("{db}.{table}");
    let rows = sqlx::query(
        "SELECT id, name, kind, table_name, column_name, params, severity, interval_mins, last_run_ts \
         FROM quality_check WHERE enabled = 1 AND (table_name = ? OR table_name = ?) ORDER BY id",
    )
    .bind(table)
    .bind(&qualified)
    .fetch_all(&state.db)
    .await?;
    Ok(rows.iter().map(CheckRow::from_row).collect())
}

/// 取 Doris 连接（解出密码）。
///
/// 优先用任务自己的 `target_conn_id`：一套系统可能同时接多套 Doris（生产/测试），
/// 只看「第一条 Doris」会把断言打到另一套库上，结果比不跑还坏。
/// 任务的连接不是 Doris（或调用方没给 job）时，退回契约里的默认口径「第一条 Doris」。
async fn doris_cfg(state: &AppState, job_id: Option<i64>) -> anyhow::Result<ConnCfg> {
    if let Some(jid) = job_id.filter(|j| *j > 0) {
        let tcid: Option<i64> =
            sqlx::query_scalar::<_, i64>("SELECT target_conn_id FROM job WHERE id = ?")
                .bind(jid)
                .fetch_optional(&state.db)
                .await?;
        if let Some(cid) = tcid {
            let kind: Option<String> =
                sqlx::query_scalar::<_, String>("SELECT kind FROM conn WHERE id = ?")
                    .bind(cid)
                    .fetch_optional(&state.db)
                    .await?;
            if kind.as_deref() == Some("doris") {
                return load_cfg(&state.db, cid)
                    .await
                    .map_err(|e| anyhow!("加载 Doris 连接 {cid} 失败：{}", e.message));
            }
        }
    }
    let id: i64 = sqlx::query_scalar::<_, i64>(
        "SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1",
    )
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| anyhow!("还没有 Doris 连接，质量门禁没有可执行的库"))?;
    load_cfg(&state.db, id)
        .await
        .map_err(|e| anyhow!("加载 Doris 连接 {id} 失败：{}", e.message))
}

/// 手动执行时确定目标库/表：任务视角优先用 job.target_db，其次检查项自己的库名前缀，
/// 最后退到 Doris 连接配置的库。
async fn resolve_target(
    state: &AppState,
    check: &CheckRow,
    job_id: i64,
    cfg: &ConnCfg,
) -> anyhow::Result<(String, String)> {
    let (embedded_db, table) = split_qualified(&check.table_name);
    let mut db = embedded_db.unwrap_or_default();
    if job_id > 0 {
        let jdb: Option<String> =
            sqlx::query_scalar::<_, String>("SELECT target_db FROM job WHERE id = ?")
                .bind(job_id)
                .fetch_optional(&state.db)
                .await?;
        if let Some(jdb) = jdb {
            let jdb = jdb.trim().to_string();
            if !jdb.is_empty() {
                db = jdb;
            }
        }
    }
    if db.is_empty() {
        db = cfg.database.clone().unwrap_or_default().trim().to_string();
    }
    if db.is_empty() {
        bail!(
            "检查 {} 没有库名：检查项写 db.table，或给任务配 target_db",
            check.id
        );
    }
    if table.is_empty() {
        bail!("检查 {} 的 table_name 为空", check.id);
    }
    Ok((db, table))
}

/// 落一条结果。写失败只记日志：结果表写不进去不该让门禁本身崩掉。
async fn save_result(state: &AppState, check_id: i64, job_id: i64, run_id: i64, o: &Outcome) {
    let r = sqlx::query(
        "INSERT INTO quality_result (check_id, job_id, run_id, at, ok, value, expect, message) \
         VALUES (?,?,?,?,?,?,?,?)",
    )
    .bind(check_id)
    .bind(job_id.max(0))
    .bind(run_id.max(0))
    .bind(crate::db::now())
    .bind(o.ok as i64)
    .bind(&o.value)
    .bind(&o.expect)
    .bind(&o.message)
    .execute(&state.db)
    .await;
    if let Err(e) = r {
        tracing::warn!("写质量结果失败（check {check_id}）：{e}");
    }
}

/// 给 run.message 追加一次「质量门禁未通过」。
///
/// `INSTR(...) = 0` 是幂等守卫：同一次运行里多条 error 检查失败、或者 run_for_job 被
/// 重试调用多次，都只会得到一份标记。
async fn flag_run(state: &AppState, run_id: i64) {
    let sql = "UPDATE run SET message = COALESCE(message,'') || ' ;质量门禁未通过' \
               WHERE id = ? AND INSTR(COALESCE(message,''), '质量门禁未通过') = 0";
    if let Err(e) = sqlx::query(sql).bind(run_id).execute(&state.db).await {
        tracing::warn!("给 run {run_id} 追加质量门禁标记失败：{e}");
    }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/// 标识符加反引号。用 `meta::quote_ident` 是为了和 DDL/对账那边保持同一套规则
/// （Doris 走反引号，内部反引号双写转义）。
fn ident(s: &str) -> String {
    crate::meta::quote_ident("doris", s.trim())
}

/// 字符串字面量。
///
/// 先转义反斜杠、再双写单引号：Doris 默认按 MySQL 规则处理反斜杠转义，只双写单引号
/// 会在值里带 `\` 时把后面的引号吃掉，轻则报错重则拼出别的 SQL。
fn string_literal(s: &str) -> String {
    let esc = s.replace('\\', "\\\\").replace('\'', "''");
    format!("'{esc}'")
}

/// params 解析。空串按 `{}` 处理（表默认值就是 `{}`，不该因此报错）。
fn parse_params(raw: &str) -> anyhow::Result<Value> {
    let s = raw.trim();
    let s = if s.is_empty() { "{}" } else { s };
    serde_json::from_str::<Value>(s).map_err(|e| anyhow!("params 不是合法 JSON（{e}）：{s}"))
}

/// 取 params 里的非空字符串字段。
fn p_str(p: &Value, key: &str) -> Option<String> {
    p.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 单列断言的列名：params.column 优先，其次 quality_check.column_name 列。
///
/// 两种写法都支持是因为：前端表单把列名放 column_name 更顺手，而 params 里写
/// `{"column":"VBELN"}` 更适合脚本批量导入。
fn column_of(p: &Value, column_name: &str, kind: &str) -> anyhow::Result<String> {
    p_str(p, "column")
        .or_else(|| {
            let c = column_name.trim();
            (!c.is_empty()).then(|| c.to_string())
        })
        .ok_or_else(|| anyhow!("{kind} 缺少 column 参数（也可以在检查的 column_name 里填）"))
}

/// unique 的列集合：params.columns 数组优先，其次 params.column / column_name 单列。
fn columns_of(p: &Value, column_name: &str) -> anyhow::Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    if let Some(arr) = p.get("columns") {
        let arr = arr
            .as_array()
            .ok_or_else(|| anyhow!("unique.columns 必须是字符串数组"))?;
        for v in arr {
            let s = v
                .as_str()
                .ok_or_else(|| anyhow!("unique.columns 里的元素必须是字符串，收到 {v}"))?
                .trim();
            if !s.is_empty() && !out.iter().any(|x| x == s) {
                out.push(s.to_string());
            }
        }
    }
    if out.is_empty() {
        if let Some(c) = p_str(p, "column") {
            out.push(c);
        } else if !column_name.trim().is_empty() {
            out.push(column_name.trim().to_string());
        }
    }
    if out.is_empty() {
        bail!("unique 需要 columns（字符串数组）或 column_name");
    }
    Ok(out)
}

/// 把 `warehouses.ZTBI_X` 拆成 (Some("warehouses"), "ZTBI_X")；只有表名时库名为 None。
fn split_qualified(raw: &str) -> (Option<String>, String) {
    let s = raw.trim();
    match s.split_once('.') {
        Some((db, tbl)) => {
            let db = db.trim().trim_matches('`').trim().to_string();
            let tbl = tbl.trim().trim_matches('`').trim().to_string();
            (if db.is_empty() { None } else { Some(db) }, tbl)
        }
        None => (None, s.trim_matches('`').trim().to_string()),
    }
}

/// 把 DB 里的日期文本解析成日期，兼容三种落库形态：
/// `20261205`（SAP 原始 varchar）、`2026-12-05`（Doris DATE）、`2026-12-05 00:00:00`（DATETIME）。
/// 先抠前 8 个数字再解析，比给每种写法写一个分支更不容易漏。
fn parse_yyyymmdd(raw: &str) -> Option<NaiveDate> {
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).take(8).collect();
    if digits.len() != 8 {
        return None;
    }
    NaiveDate::parse_from_str(&digits, "%Y%m%d").ok()
}

/// 结果文案里展示 values 列表（太长就截断，别让 message 撑爆结果表）。
fn values_text(values: &[Value]) -> String {
    values
        .iter()
        .map(|v| match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn short(s: &str) -> String {
    let n = 200usize;
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

// ---------------------------------------------------------------------------
// 定时执行（v0.10.0）
//
// 断言原先只在任务同步成功后跑一次：表不更新，断言就不会跑；表很久没更新，
// 断言也发现不了。这里的调度器按 `interval_mins` 自己起一轮，与任务解耦。
// ---------------------------------------------------------------------------

/// 防止同一条断言被两轮 tick 同时执行（长查询 > 15 秒时会发生）。
fn in_flight() -> &'static tokio::sync::Mutex<std::collections::HashSet<i64>> {
    static SET: std::sync::OnceLock<tokio::sync::Mutex<std::collections::HashSet<i64>>> =
        std::sync::OnceLock::new();
    SET.get_or_init(|| tokio::sync::Mutex::new(std::collections::HashSet::new()))
}

async fn claim(id: i64) -> bool {
    in_flight().lock().await.insert(id)
}

async fn release(id: i64) {
    in_flight().lock().await.remove(&id);
}

/// 定时执行一轮（调度器每 15 秒调一次，内部 60 秒节流）。
///
/// 返回这一轮实际执行的条数。单条失败只记结果/告警，不中断其它断言。
pub async fn tick(state: &AppState) -> anyhow::Result<usize> {
    use std::sync::atomic::{AtomicI64, Ordering};
    static LAST: AtomicI64 = AtomicI64::new(0);

    let now = crate::engine::health::now_secs();
    let last = LAST.load(Ordering::Relaxed);
    if last > 0 && now - last < 60 {
        return Ok(0);
    }
    LAST.store(now, Ordering::Relaxed);

    let rows = sqlx::query(
        "SELECT id, name, kind, table_name, column_name, params, severity, interval_mins, last_run_ts \
         FROM quality_check WHERE enabled = 1 AND interval_mins > 0 ORDER BY id",
    )
    .fetch_all(&state.db)
    .await?;

    let mut ran = 0usize;
    for r in &rows {
        let c = CheckRow::from_row(r);
        if c.last_run_ts + c.interval_mins * 60 > now {
            continue;
        }
        if !claim(c.id).await {
            continue;
        }
        // 先推进 last_run_ts 再执行：Doris 挂了也不会每 60 秒重打一次
        let _ = sqlx::query("UPDATE quality_check SET last_run_ts = ? WHERE id = ?")
            .bind(now)
            .bind(c.id)
            .execute(&state.db)
            .await;

        let was_ok: Option<i64> = sqlx::query_scalar(
            "SELECT ok FROM quality_result WHERE check_id = ? ORDER BY id DESC LIMIT 1",
        )
        .bind(c.id)
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None);

        match run_scheduled(state, &c).await {
            Ok(o) => {
                ran += 1;
                // 只在「由好变坏」时推送：持续失败每轮都推会变成噪音
                if !o.ok && was_ok.unwrap_or(1) != 0 {
                    let title = format!("【质量断言失败】{}", c.name);
                    let body = format!(
                        "检查：{}（{}）\n表：{}\n实际：{}\n期望：{}\n原因：{}",
                        c.name, c.kind, c.table_name, o.value, o.expect, o.message
                    );
                    crate::notify_client::send_alert(state, "质量断言", &title, &body, 0).await;
                }
                tracing::info!(
                    "定时质量断言：{} -> {}",
                    c.name,
                    if o.ok { "通过" } else { "失败" }
                );
            }
            Err(e) => {
                tracing::warn!("定时质量断言 {} 执行出错：{e:#}", c.id);
            }
        }
        release(c.id).await;
    }
    Ok(ran)
}

/// 执行一条没有 job 上下文的断言（定时触发）。
async fn run_scheduled(state: &AppState, c: &CheckRow) -> anyhow::Result<Outcome> {
    let cfg = doris_cfg(state, None).await?;
    let (db, table) = resolve_target(state, c, 0, &cfg).await?;
    Ok(execute_check(state, &cfg, c, &db, &table, 0, 0).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    // ---- SQL 生成：五种 kind 各断言一次「拼出来的 SQL 长什么样」 ----

    #[test]
    fn row_count_sql_and_bounds() {
        let a = build_assert(
            "warehouses",
            "ZTBI_X",
            "row_count",
            "",
            r#"{"min":1,"max":100}"#,
        )
        .unwrap();
        assert_eq!(a.sql, "SELECT COUNT(*) FROM `warehouses`.`ZTBI_X`");
        assert_eq!(
            a.eval,
            Eval::CountRange {
                min: 1,
                max: Some(100)
            }
        );
        // max=null 表示不设上限
        let b = build_assert("warehouses", "ZTBI_X", "row_count", "", r#"{"min":0}"#).unwrap();
        assert_eq!(b.eval, Eval::CountRange { min: 0, max: None });
        assert!(b.evaluate("0").unwrap().ok);
        assert!(!b.evaluate("-1").unwrap().ok);
    }

    #[test]
    fn not_null_sql_uses_column() {
        let a = build_assert(
            "warehouses",
            "ZTBI_X",
            "not_null",
            "",
            r#"{"column":"VBELN"}"#,
        )
        .unwrap();
        assert_eq!(
            a.sql,
            "SELECT COUNT(*) FROM `warehouses`.`ZTBI_X` WHERE `VBELN` IS NULL"
        );
        // 列名也可以来自 quality_check.column_name 列
        let b = build_assert("warehouses", "ZTBI_X", "not_null", "POSNR", "{}").unwrap();
        assert!(b.sql.contains("`POSNR` IS NULL"));
        assert!(b.evaluate("0").unwrap().ok);
        assert!(!b.evaluate("3").unwrap().ok);
    }

    #[test]
    fn unique_sql_groups_by_all_columns() {
        let a = build_assert(
            "warehouses",
            "ZTBI_X",
            "unique",
            "",
            r#"{"columns":["VBELN","POSNR"]}"#,
        )
        .unwrap();
        assert_eq!(
            a.sql,
            "SELECT COUNT(*) FROM (SELECT `VBELN`, `POSNR` FROM `warehouses`.`ZTBI_X` \
             GROUP BY `VBELN`, `POSNR` HAVING COUNT(*) > 1) t"
        );
        // 单列 unique 允许用 column_name
        let b = build_assert("warehouses", "T", "unique", "VBELN", "{}").unwrap();
        assert!(b.sql.contains("GROUP BY `VBELN` HAVING COUNT(*) > 1) t"));
    }

    #[test]
    fn accepted_values_sql_quotes_and_escapes() {
        let a = build_assert(
            "warehouses",
            "ZTBI_X",
            "accepted_values",
            "",
            r#"{"column":"MANDT","values":["800","O'Reilly",1]}"#,
        )
        .unwrap();
        assert_eq!(
            a.sql,
            "SELECT COUNT(*) FROM `warehouses`.`ZTBI_X` WHERE `MANDT` NOT IN ('800', 'O''Reilly', 1)"
        );
        // values 里的 null 必须被拒绝：NOT IN (NULL) 恒为 NULL，会把非法行静默漏掉
        let e = build_assert(
            "warehouses",
            "T",
            "accepted_values",
            "MANDT",
            r#"{"values":["800",null]}"#,
        );
        assert!(e.is_err());
    }

    #[test]
    fn freshness_sql_and_lag_eval() {
        let a = build_assert(
            "warehouses",
            "ZTBI_X",
            "freshness",
            "",
            r#"{"column":"ERDAT","max_lag_days":2}"#,
        )
        .unwrap();
        assert_eq!(a.sql, "SELECT MAX(`ERDAT`) FROM `warehouses`.`ZTBI_X`");
        assert_eq!(a.eval, Eval::MaxLagDays { days: 2 });

        // 今天 / 昨天都算合格；三天前不合格；空表（MAX 为 NULL）不合格
        let today = Local::now().date_naive();
        let fmt = |d: chrono::Duration| -> String { (today + d).format("%Y%m%d").to_string() };
        assert!(a.evaluate(&fmt(chrono::Duration::zero())).unwrap().ok);
        assert!(
            a.evaluate(
                &(today - chrono::Duration::days(2))
                    .format("%Y%m%d")
                    .to_string()
            )
            .unwrap()
            .ok
        );
        let old = a
            .evaluate(
                &(today - chrono::Duration::days(3))
                    .format("%Y%m%d")
                    .to_string(),
            )
            .unwrap();
        assert!(!old.ok);
        assert!(old.message.contains("超过允许的 2 天"));
        assert!(!a.evaluate("").unwrap().ok);
        // DATETIME 形态也要认
        let dt = format!("{} 00:00:00", today.format("%Y-%m-%d"));
        assert!(a.evaluate(&dt).unwrap().ok);
    }

    #[test]
    fn invalid_definitions_are_rejected() {
        assert!(normalize_kind("row_count").is_ok());
        assert!(normalize_kind("ROW_COUNT").is_ok());
        assert!(normalize_kind("whatever").is_err());
        // params 不是 JSON → 错误
        assert!(build_assert("db", "t", "not_null", "c", "{oops").is_err());
        // 缺 column → 错误
        assert!(build_assert("db", "t", "not_null", "", "{}").is_err());
        // 缺 max_lag_days → 错误
        assert!(build_assert("db", "t", "freshness", "c", "{}").is_err());
        // min > max → 错误
        assert!(build_assert("db", "t", "row_count", "", r#"{"min":9,"max":1}"#).is_err());
        // 带库名的 table_name 也能直接建断言
        let a = build_assert("", "warehouses.T", "row_count", "", "{}").unwrap();
        assert_eq!(a.sql, "SELECT COUNT(*) FROM `warehouses`.`T`");
    }

    #[test]
    fn split_qualified_strips_db_prefix() {
        // 不带库名：job.target_db 说了算
        assert_eq!(split_qualified("ZTBI_X"), (None, "ZTBI_X".to_string()));
        // 带库名（契约说不会带，但历史配置会）：拆开后库名只留一份，
        // 绝不能拼出 `db`.`db`.`table`
        assert_eq!(
            split_qualified("warehouses.ZTBI_X"),
            (Some("warehouses".to_string()), "ZTBI_X".to_string())
        );
        assert_eq!(
            split_qualified("`warehouses`.`ZTBI_X`"),
            (Some("warehouses".to_string()), "ZTBI_X".to_string())
        );
        assert_eq!(split_qualified("  T  "), (None, "T".to_string()));
    }
}
