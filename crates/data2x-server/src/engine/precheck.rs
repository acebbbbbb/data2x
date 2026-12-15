//! 启动前预检测（P1）。
//!
//! 目的：把「一跑就炸」「跑完不报错但数据是错的」这两类问题，从运行时前移到启动那一秒。
//! 规则编号对齐 DBSYNC 的 PC101–PC108，但判据换成了 **Doris 的类型系统与表模型**——
//! 同一个字段名，DBSYNC 判的是「MySQL 放不放得下」，这里判的是「Doris 会不会丢精度/变字符串/写重复」。
//!
//! 一条设计原则：预检测只读元数据，不读数据。它必须能在秒级给出结论，
//! 否则用户会绕过它直接跑任务，那它就等于不存在。

use crate::api::connections::load_cfg;
use crate::db::now;
use crate::engine::conf::MappedColumn;
use crate::meta::{self, ColumnInfo, ConnCfg};
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use sqlx::Row;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Error,
    Warn,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Issue {
    pub code: String,
    pub level: Level,
    pub table: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column: Option<String>,
    pub message: String,
    pub hint: String,
}

impl Issue {
    fn new(
        code: &str,
        level: Level,
        table: &str,
        column: Option<&str>,
        message: String,
        hint: &str,
    ) -> Self {
        Self {
            code: code.to_string(),
            level,
            table: table.to_string(),
            column: column.map(|c| c.to_string()),
            message,
            hint: hint.to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Report {
    pub job_id: i64,
    pub tables: usize,
    pub issues: Vec<Issue>,
    pub errors: usize,
    pub warns: usize,
    pub ok: bool,
    pub checked_at: String,
    /// 结果来自缓存，没有重新查元数据
    #[serde(default)]
    pub cached: bool,
}

/// 拦截档位：strict（有 ERROR 就不许跑）/ warn（只记日志）/ off。
fn mode() -> String {
    std::env::var("DATA2X_PRECHECK")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

fn ttl_secs() -> i64 {
    std::env::var("DATA2X_PRECHECK_TTL_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(3600)
        .clamp(0, 7 * 24 * 3600)
}

/// doris_type() 能正确落地的源类型。不在这张表里的，会走 `varchar(len)` 兜底——
/// 也就是「未知类型被静默当成字符串」，PC101 拦的就是这个。
fn known_type(t: &str) -> bool {
    let mut u = t.trim().to_ascii_uppercase();
    if let Some(i) = u.find('(') {
        u.truncate(i);
    }
    let u = u.trim();
    matches!(
        u,
        "DECIMAL"
            | "DEC"
            | "NUMERIC"
            | "SMALLDECIMAL"
            | "TINYINT"
            | "SMALLINT"
            | "INTEGER"
            | "INT"
            | "MEDIUMINT"
            | "BIGINT"
            | "REAL"
            | "FLOAT"
            | "DOUBLE"
            | "DOUBLE PRECISION"
            | "DATE"
            | "TIME"
            | "SECONDTIME"
            | "TIMESTAMP"
            | "SECONDDATE"
            | "DATETIME"
            | "BLOB"
            | "CLOB"
            | "NCLOB"
            | "TEXT"
            | "LONGTEXT"
            | "MEDIUMTEXT"
            | "BINARY"
            | "VARBINARY"
            | "BOOLEAN"
            | "BOOL"
            | "CHAR"
            | "VARCHAR"
            | "VARCHAR2"
            | "NCHAR"
            | "NVARCHAR"
            | "SHORTTEXT"
            | "JSON"
    )
}

fn is_char(t: &str) -> bool {
    let u = t.trim().to_ascii_uppercase();
    matches!(
        u.as_str(),
        "VARCHAR" | "VARCHAR2" | "NVARCHAR" | "CHAR" | "NCHAR" | "SHORTTEXT"
    )
}

/// 落成 varchar 之后的字节数：和 ddl::doris_type 的 `len * factor` 必须同源，否则预检会说谎。
fn varchar_bytes(c: &ColumnInfo) -> i64 {
    let len = c.length.unwrap_or(255).max(1);
    (len * crate::ddl::varchar_factor()).clamp(1, 65533)
}

/// 标识符能不能原样带到 Doris。非法标识符会被悄悄改写成别的列名（甚至不同表同名列冲突）。
fn ident_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !s.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(true)
}

/// 目标表的数据模型（Doris 建表语句里声明的）：unique / aggregate / duplicate。
/// 对账要用它判断「键到底唯不唯一」，所以对 crate 内可见。
pub(crate) async fn target_model(
    dst: &ConnCfg,
    db: &str,
    table: &str,
) -> anyhow::Result<(bool, Option<String>)> {
    let q = crate::ddl::quote_ident;
    let sql = format!("SHOW CREATE TABLE {}.{}", q(db), q(table));
    match crate::meta::mysql::query_rows(dst, &sql).await {
        Ok(rows) => {
            let ddl = rows
                .first()
                .and_then(|r| r.get(1).cloned())
                .unwrap_or_default()
                .to_ascii_uppercase();
            let model = if ddl.contains("UNIQUE KEY") {
                Some("unique")
            } else if ddl.contains("AGGREGATE KEY") {
                Some("aggregate")
            } else if ddl.contains("DUPLICATE KEY") {
                Some("duplicate")
            } else {
                None
            };
            Ok((true, model.map(|s| s.to_string())))
        }
        // 表不存在（或没权限）都落到这里：当作「还没建表」，由 PC108 提醒。
        Err(_) => Ok((false, None)),
    }
}

struct Ctx<'a> {
    table: &'a str,
    columns: &'a [ColumnInfo],
    mapped: &'a [MappedColumn],
    all_columns: bool,
    load_mode: &'a str,
    keys: &'a [String],
    target_exists: bool,
    model: Option<&'a str>,
    out: Vec<Issue>,
}

impl<'a> Ctx<'a> {
    fn push(&mut self, code: &str, level: Level, column: Option<&str>, msg: String, hint: &str) {
        self.out
            .push(Issue::new(code, level, self.table, column, msg, hint));
    }

    fn run(mut self) -> Vec<Issue> {
        let factor = crate::ddl::varchar_factor();
        // 列映射不一致时，只有被映射到的源列会进目标表；预检必须按同一口径看，
        // 否则会为一张根本不落地的列报错，噪音会把真问题淹掉。
        let mapped_src: Vec<String> = self.mapped.iter().map(|m| m.src.clone()).collect();
        for c in self.columns {
            let up = c.data_type.trim().to_ascii_uppercase();
            let in_scope = self.all_columns
                || self.mapped.is_empty()
                || mapped_src.iter().any(|s| s.eq_ignore_ascii_case(&c.name));
            if !in_scope {
                continue;
            }

            // PC101：类型不在白名单 → ddl 会静默兜底成 varchar。
            if !known_type(&up) {
                self.push(
                    "PC101",
                    Level::Error,
                    Some(&c.name),
                    format!(
                        "源类型 {up} 没有对应的 Doris 类型，建表时会兜底成 varchar({})，「数字/时间」会变成字符串，下游按数值聚合全都静默出错",
                        varchar_bytes(c)
                    ),
                    "在列映射里显式给 data_type，或先在 ddl::doris_type 里补这条映射",
                );
            }

            // PC102：类型能落地，但精度/表示会变——这类错不报错，只让报表数字慢慢漂。
            match up.as_str() {
                "TIMESTAMP" => self.push(
                    "PC102",
                    Level::Warn,
                    Some(&c.name),
                    "TIMESTAMP 落到 datetime(6)，只保留微秒；源端纳秒位被截断，同秒多行排序可能不稳定".into(),
                    "如果这列参与增量水位或排序键，改用能整数化的业务时间列",
                ),
                "TIME" | "SECONDTIME" => self.push(
                    "PC102",
                    Level::Warn,
                    Some(&c.name),
                    "TIME 落到 varchar(16)：能存住，但 Doris 里不能做时间加减/比较".into(),
                    "需要算时长的，落成秒数整型",
                ),
                "BLOB" | "CLOB" | "NCLOB" => self.push(
                    "PC102",
                    Level::Warn,
                    Some(&c.name),
                    "LOB 落到 text，写入时会按十六进制/字符串展开，实际体积可能翻倍".into(),
                    "大字段单独拆表，或确认 Doris 侧 be 内存够",
                ),
                "DECIMAL" | "DEC" | "NUMERIC" => {
                    let len = c.length.unwrap_or(0);
                    let scale = c.scale.unwrap_or(0);
                    if len > 38 || scale > 9 {
                        self.push(
                            "PC102",
                            Level::Warn,
                            Some(&c.name),
                            format!("DECIMAL({len},{scale}) 超出 Doris 舒适区（p<=38, s<=9），可能被裁剪"),
                            "金额类确认精度：宁可放大 p、不要放大 s",
                        );
                    }
                }
                _ => {}
            }

            // PC103：varchar 超上限。Doris 单列 varchar 最多 65533 字节。
            if is_char(&up) {
                let bytes = varchar_bytes(c);
                let raw = c.length.unwrap_or(255);
                if raw * factor > 65533 {
                    self.push(
                        "PC103",
                        Level::Error,
                        Some(&c.name),
                        format!(
                            "字符列 len={raw} × varchar_factor={factor} = {} 字节，超过 Doris varchar 上限 65533，建表会被压到 65533 后静默截断",
                            raw * factor
                        ),
                        "把该列改成 text，或调小 DATA2X_VARCHAR_FACTOR（会牺牲非 UTF-8 安全）",
                    );
                } else if bytes >= 65_000 {
                    self.push(
                        "PC103",
                        Level::Warn,
                        Some(&c.name),
                        format!(
                            "字符列折算 {bytes} 字节，已贴着 65533 上限，源端若有超长值会写入失败"
                        ),
                        "确认这类列的真实最大长度",
                    );
                }
            }

            // PC105：标识符非法 → 后续 SQL 引用会歧义。
            if !ident_ok(&c.name) {
                self.push(
                    "PC105",
                    Level::Warn,
                    Some(&c.name),
                    format!(
                        "列名 {:?} 含非常规字符或超长，Doris 侧引用要统一加反引号",
                        c.name
                    ),
                    "建表/查询统一走 ddl::quote_ident",
                );
            }
        }

        // PC104：增量/切片任务没有主键 → Unique Key 建不出来，重跑就是重复累加。
        if self.load_mode != "full" && self.keys.is_empty() {
            self.push(
                "PC104",
                Level::Error,
                None,
                format!(
                    "load_mode={} 但源表没有主键：Doris 只能建明细模型，同一批数据重跑会重复累加（报表数字虚高且不报错）",
                    self.load_mode
                ),
                "给源表补主键，或把 load_mode 改成 full 并开 truncate_before",
            );
        }

        // PC106：全字段关掉、映射又空 → 一条列都不会同步。
        if !self.all_columns && self.mapped.is_empty() {
            self.push(
                "PC106",
                Level::Warn,
                None,
                "all_columns=0 且列映射为空：这个任务不会同步任何列".into(),
                "打开 all_columns，或至少映射主键列",
            );
        }

        // PC107：varchar_factor 调小过，中文/emoji 会按字节截断。
        if factor < 4
            && self
                .columns
                .iter()
                .any(|c| is_char(&c.data_type.trim().to_ascii_uppercase()))
        {
            self.push(
                "PC107",
                Level::Warn,
                None,
                format!("DATA2X_VARCHAR_FACTOR={factor}（<4）：非 ASCII 字符按 UTF-8 最多占 4 字节，len×{factor} 可能不够，值会被截断"),
                "除非确认全库 ASCII，否则保持 4",
            );
        }

        // PC108：目标表模型与「只 upsert」语义不匹配 —— 这是 data2x 最容易踩的一条。
        match (self.target_exists, self.model, self.keys.is_empty()) {
            (false, _, _) => self.push(
                "PC108",
                Level::Warn,
                None,
                "目标表还不存在：首次运行会按当前推断建表，建完再改模型要重灌".into(),
                "先在目标库手工建好 Unique Key 表，或用 ddl 预览确认",
            ),
            (true, Some("duplicate"), false) => self.push(
                "PC108",
                Level::Error,
                None,
                "目标表是明细模型（DUPLICATE KEY）但源端有主键：stream load 只做追加，同一行每次同步都会再多一条，越跑越虚高".into(),
                "把目标表改成 Unique Key（主键同源表），或每次跑前 truncate_before",
            ),
            (true, Some("unique"), true) => self.push(
                "PC108",
                Level::Warn,
                None,
                "源端没有主键，目标却是 Unique Key：后写覆盖先写，留下哪一行取决于写入顺序".into(),
                "给源表补主键，否则不要依赖该表的行级正确性",
            ),
            _ => {}
        }

        self.out
    }
}

/// 跑一次预检测（默认优先用 TTL 内的缓存，避免每次启动都查一遍源库元数据）。
pub async fn run(state: &AppState, job_id: i64, use_cache: bool) -> anyhow::Result<Report> {
    if use_cache {
        if let Some(r) = cached(state, job_id).await? {
            return Ok(r);
        }
    }

    let job =
        sqlx::query("SELECT id, source_conn_id, target_conn_id, target_db FROM job WHERE id = ?")
            .bind(job_id)
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| anyhow::anyhow!("任务 {job_id} 不存在"))?;
    let src_id: i64 = job.get("source_conn_id");
    let dst_id: i64 = job.get("target_conn_id");
    let target_db: String = job.get("target_db");
    let src = load_cfg(&state.db, src_id)
        .await
        .map_err(|e| anyhow::anyhow!("源连接读取失败：{}", e.message))?;
    let dst = load_cfg(&state.db, dst_id)
        .await
        .map_err(|e| anyhow::anyhow!("目标连接读取失败：{}", e.message))?;

    let rows = sqlx::query(
        "SELECT id, source_schema, source_table, target_table, columns, all_columns, load_mode
           FROM job_table WHERE job_id = ? ORDER BY id",
    )
    .bind(job_id)
    .fetch_all(&state.db)
    .await?;

    let mut issues = Vec::new();
    for r in &rows {
        let schema: String = r.get("source_schema");
        let table: String = r.get("source_table");
        let tgt: String = r.get("target_table");
        let all_columns: i64 = r.get("all_columns");
        let load_mode: String = r.get("load_mode");
        let mapped: Vec<MappedColumn> = serde_json::from_str(
            r.get::<Option<String>, _>("columns")
                .as_deref()
                .unwrap_or("[]"),
        )
        .unwrap_or_default();

        let columns = match meta::columns(&src, &schema, &table).await {
            Ok(c) => c,
            Err(e) => {
                issues.push(Issue::new(
                    "PC100",
                    Level::Error,
                    &tgt,
                    None,
                    format!("读不到源表 {schema}.{table} 的字段：{e:#}"),
                    "确认表名/大小写/账号权限",
                ));
                continue;
            }
        };
        let keys = meta::primary_key(&src, &schema, &table)
            .await
            .unwrap_or_default();
        let (exists, model) = target_model(&dst, &target_db, &tgt)
            .await
            .unwrap_or((false, None));

        issues.extend(
            Ctx {
                table: &tgt,
                columns: &columns,
                mapped: &mapped,
                all_columns: all_columns != 0,
                load_mode: &load_mode,
                keys: &keys,
                target_exists: exists,
                model: model.as_deref(),
                out: Vec::new(),
            }
            .run(),
        );
    }

    let errors = issues.iter().filter(|i| i.level == Level::Error).count();
    let warns = issues.iter().filter(|i| i.level == Level::Warn).count();
    let rep = Report {
        job_id,
        tables: rows.len(),
        issues,
        errors,
        warns,
        ok: errors == 0,
        checked_at: now(),
        cached: false,
    };
    save(state, &rep).await?;
    Ok(rep)
}

/// 有 ERROR 时返回一句可以直接抛给调用方的拒绝原因；warn/off 档返回 None。
pub async fn gate(state: &AppState, job_id: i64) -> anyhow::Result<Option<String>> {
    if mode() == "off" {
        return Ok(None);
    }
    let rep = match run(state, job_id, true).await {
        Ok(r) => r,
        // 预检自己失败（比如源库连不上）不该拦住任务：那是另一类故障，由运行期报错。
        Err(e) => {
            tracing::warn!("任务 {job_id} 预检测无法完成，放行: {e:#}");
            return Ok(None);
        }
    };
    if rep.ok {
        return Ok(None);
    }
    let head: Vec<String> = rep
        .issues
        .iter()
        .filter(|i| i.level == Level::Error)
        .take(3)
        .map(|i| {
            format!(
                "[{}]{}{}",
                i.code,
                i.column
                    .as_deref()
                    .map(|c| format!("{c}: "))
                    .unwrap_or_default(),
                i.message
            )
        })
        .collect();
    let msg = format!(
        "预检测未通过：{} 个 ERROR / {} 个 WARN。{}（DATA2X_PRECHECK=warn 可只告警不拦截，DATA2X_PRECHECK=off 完全关闭）",
        rep.errors,
        rep.warns,
        head.join("；")
    );
    if mode() == "warn" {
        tracing::warn!("任务 {job_id} {msg}");
        return Ok(None);
    }
    Ok(Some(msg))
}

async fn save(state: &AppState, rep: &Report) -> anyhow::Result<()> {
    let detail = serde_json::to_string(&rep.issues).unwrap_or_else(|_| "[]".into());
    sqlx::query(
        "INSERT INTO precheck_log (job_id, ts, checked_at, tables, errors, warns, ok, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(rep.job_id)
    .bind(chrono::Local::now().timestamp())
    .bind(&rep.checked_at)
    .bind(rep.tables as i64)
    .bind(rep.errors as i64)
    .bind(rep.warns as i64)
    .bind(rep.ok as i64)
    .bind(detail)
    .execute(&state.db)
    .await?;
    Ok(())
}

async fn cached(state: &AppState, job_id: i64) -> anyhow::Result<Option<Report>> {
    let ttl = ttl_secs();
    if ttl <= 0 {
        return Ok(None);
    }
    let row = sqlx::query(
        "SELECT ts, checked_at, tables, errors, warns, ok, detail FROM precheck_log
          WHERE job_id = ? ORDER BY ts DESC, id DESC LIMIT 1",
    )
    .bind(job_id)
    .fetch_optional(&state.db)
    .await?;
    let Some(r) = row else { return Ok(None) };
    let ts: i64 = r.get("ts");
    if chrono::Local::now().timestamp() - ts > ttl {
        return Ok(None);
    }
    let detail: String = r.get("detail");
    Ok(Some(Report {
        job_id,
        tables: r.get::<i64, _>("tables") as usize,
        issues: serde_json::from_str(&detail).unwrap_or_default(),
        errors: r.get::<i64, _>("errors") as usize,
        warns: r.get::<i64, _>("warns") as usize,
        ok: r.get::<i64, _>("ok") != 0,
        checked_at: r.get("checked_at"),
        cached: true,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, ty: &str, len: Option<i64>, scale: Option<i64>) -> ColumnInfo {
        ColumnInfo {
            name: name.into(),
            data_type: ty.into(),
            nullable: true,
            position: 1,
            length: len,
            scale,
            key: None,
            comment: None,
        }
    }

    fn ctx<'a>(cols: &'a [ColumnInfo], keys: &'a [String], model: Option<&'a str>) -> Ctx<'a> {
        Ctx {
            table: "t",
            columns: cols,
            mapped: &[],
            all_columns: true,
            load_mode: "full",
            keys,
            target_exists: true,
            model,
            out: Vec::new(),
        }
    }

    #[test]
    fn unknown_type_is_error() {
        let cols = vec![col("geom", "GEOMETRY", None, None)];
        let out = ctx(&cols, &["id".to_string()], Some("unique")).run();
        assert!(out
            .iter()
            .any(|i| i.code == "PC101" && i.level == Level::Error));
    }

    #[test]
    fn varchar_over_limit_is_error() {
        let cols = vec![col("name", "VARCHAR", Some(20_000), None)];
        let out = ctx(&cols, &[], Some("unique")).run();
        assert!(out
            .iter()
            .any(|i| i.code == "PC103" && i.level == Level::Error));
    }

    #[test]
    fn duplicate_target_with_pk_is_error() {
        let cols = vec![col("id", "INTEGER", None, None)];
        let out = ctx(&cols, &["id".to_string()], Some("duplicate")).run();
        assert!(out
            .iter()
            .any(|i| i.code == "PC108" && i.level == Level::Error));
    }

    #[test]
    fn no_pk_incremental_is_error() {
        let cols = vec![col("id", "INTEGER", None, None)];
        let mut c = ctx(&cols, &[], Some("duplicate"));
        c.load_mode = "slice";
        let out = c.run();
        assert!(out
            .iter()
            .any(|i| i.code == "PC104" && i.level == Level::Error));
    }

    #[test]
    fn clean_table_has_no_error() {
        let cols = vec![
            col("id", "INTEGER", None, None),
            col("name", "NVARCHAR", Some(50), None),
        ];
        let out = ctx(&cols, &["id".to_string()], Some("unique")).run();
        assert!(out.iter().all(|i| i.level == Level::Warn), "{out:?}");
    }
}
