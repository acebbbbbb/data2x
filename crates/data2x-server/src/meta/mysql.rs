use super::{esc, ColumnInfo, ConnCfg, TableInfo};
use mysql_async::prelude::*;
use mysql_async::{OptsBuilder, Pool, Row};

pub fn opts(cfg: &ConnCfg) -> mysql_async::Opts {
    let mut b = OptsBuilder::default()
        .ip_or_hostname(cfg.host.clone())
        .tcp_port(cfg.port)
        .user(Some(cfg.username.clone()))
        .pass(Some(cfg.password.clone()))
        .prefer_socket(false);
    if let Some(db) = &cfg.database {
        if !db.is_empty() {
            b = b.db_name(Some(db.clone()));
        }
    }
    b.into()
}

pub(crate) async fn conn(cfg: &ConnCfg) -> anyhow::Result<mysql_async::Conn> {
    let pool = Pool::new(opts(cfg));
    let c = pool.get_conn().await?;
    Ok(c)
}

pub async fn server_version(cfg: &ConnCfg) -> anyhow::Result<String> {
    let mut c = conn(cfg).await?;
    let v: Option<String> = c.query_first("SELECT VERSION()").await?;
    Ok(v.unwrap_or_else(|| "MySQL".into()))
}

/// 执行一条返回单个整数的 SQL（行数校验用）
pub async fn scalar_i64(cfg: &ConnCfg, sql: &str) -> anyhow::Result<i64> {
    let mut c = conn(cfg).await?;
    let v: Option<i64> = c.query_first(sql).await?;
    Ok(v.unwrap_or(0))
}

pub async fn primary_key(cfg: &ConnCfg, schema: &str, table: &str) -> anyhow::Result<Vec<String>> {
    let mut c = conn(cfg).await?;
    // MySQL 用 COLUMN_KEY='PRI'；Doris 的关键列标成 UNI(唯一)/DUP(重复)/AGG(聚合)，
    // 对账要靠这个键，所以两边都认。
    let sql = format!(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = '{}' AND TABLE_NAME = '{}' \
           AND (COLUMN_KEY = 'PRI' OR COLUMN_KEY IN ('UNI','DUP','AGG')) ORDER BY ORDINAL_POSITION",
        esc(schema),
        esc(table)
    );
    let rows: Vec<Row> = c.query(sql).await?;
    Ok(rows
        .into_iter()
        .filter_map(|r| r.get::<String, _>(0))
        .collect())
}

pub async fn schemas(cfg: &ConnCfg) -> anyhow::Result<Vec<String>> {
    let mut c = conn(cfg).await?;
    let rows: Vec<Row> = c
        .query("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME")
        .await?;
    Ok(rows
        .into_iter()
        .filter_map(|r| r.get::<String, _>(0))
        .collect())
}

pub async fn tables(
    cfg: &ConnCfg,
    schema: &str,
    q: Option<&str>,
    limit: i64,
    offset: i64,
) -> anyhow::Result<(Vec<TableInfo>, i64)> {
    let mut c = conn(cfg).await?;
    let filter = match q.map(str::trim).filter(|s| !s.is_empty()) {
        Some(k) => format!(
            " AND UPPER(TABLE_NAME) LIKE UPPER('%{}%')",
            esc(&k.replace('\'', ""))
        ),
        None => String::new(),
    };
    let total_sql = format!(
        "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '{}'{}",
        esc(schema),
        filter
    );
    let total: Option<i64> = c.query_first(total_sql).await?;
    let sql = format!(
        "SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS, TABLE_COMMENT FROM information_schema.TABLES \
         WHERE TABLE_SCHEMA = '{}'{} ORDER BY TABLE_NAME LIMIT {} OFFSET {}",
        esc(schema),
        filter,
        limit.max(1),
        offset.max(0)
    );
    let rows: Vec<Row> = c.query(sql).await?;
    let items = rows
        .into_iter()
        .map(|r| TableInfo {
            schema: schema.to_string(),
            name: r.get::<String, _>(0).unwrap_or_default(),
            kind: r.get::<String, _>(1).unwrap_or_else(|| "TABLE".into()),
            rows: r.get::<i64, _>(2),
            comment: r.get::<String, _>(3).filter(|s| !s.is_empty()),
        })
        .collect();
    Ok((items, total.unwrap_or(0)))
}

/// information_schema 里很多列可以为 NULL（尤其 Doris），统一按 Option 读，绝不 panic
fn opt_i64(r: &Row, i: usize) -> Option<i64> {
    r.get::<Option<i64>, _>(i).flatten()
}

/// 执行一条 DDL / 无需结果的 SQL
pub async fn exec(cfg: &ConnCfg, sql: &str) -> anyhow::Result<()> {
    let mut c = conn(cfg).await?;
    c.query_drop(sql).await?;
    Ok(())
}

/// mysql_async 的值转文本（原生引擎的 CSV 编码、诊断接口都用它）
pub fn value_to_string(v: &mysql_async::Value) -> String {
    use mysql_async::Value as V;
    match v {
        V::NULL => String::new(),
        V::Int(i) => i.to_string(),
        V::UInt(u) => u.to_string(),
        V::Float(f) => f.to_string(),
        V::Double(f) => f.to_string(),
        // 这里拿不到列类型：能按 UTF-8 解的就是文本，解不了说明是二进制，转十六进制
        V::Bytes(b) => crate::engine::source::hana_text(b),
        V::Date(y, mo, d, h, mi, s, us) => {
            if h == &0 && mi == &0 && s == &0 && us == &0 {
                format!("{y:04}-{mo:02}-{d:02}")
            } else if us == &0 {
                format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}")
            } else {
                format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}.{us:06}")
            }
        }
        V::Time(neg, days, h, mi, s, us) => format!(
            "{}{:02}:{:02}:{:02}{}",
            if *neg { "-" } else { "" },
            days * 24 + *h as u32,
            mi,
            s,
            if *us > 0 {
                format!(".{us:06}")
            } else {
                String::new()
            }
        ),
    }
}

/// 跑一条查询，把每行每个值转成文本（诊断/校验用，行数有限）
/// 诊断用：返回列名 + 最多 limit 行
pub async fn query_rows_cols(
    cfg: &ConnCfg,
    sql: &str,
    limit: usize,
) -> anyhow::Result<(Vec<String>, Vec<Vec<String>>)> {
    let mut c = conn(cfg).await?;
    let cols: Vec<String> = {
        let qr = c.query_iter(sql).await?;
        qr.columns()
            .map(|cols| cols.iter().map(|col| col.name_str().to_string()).collect())
            .unwrap_or_default()
    };
    let mut rows = query_rows(cfg, sql).await?;
    rows.truncate(limit);
    Ok((cols, rows))
}

/// 单连接、单次执行：一次就拿回列名与全部行。
///
/// `query_rows_cols()` 为了拿列名会把同一条 SQL 跑两遍、建两次连接（诊断接口无所谓，
/// 对外数据接口就是双倍延迟 + 双倍源端压力），所以数据接口走这个函数。
/// 行数上限靠调用方在 SQL 里下推 LIMIT，不在这里截断——先取回再截断等于白拉一遍网络。
pub async fn query_once(
    cfg: &ConnCfg,
    sql: &str,
) -> anyhow::Result<(Vec<String>, Vec<Vec<String>>)> {
    let mut c = conn(cfg).await?;
    let mut rs = c.query_iter(sql).await?;
    let cols: Vec<String> = rs
        .columns()
        .map(|cs| cs.iter().map(|c| c.name_str().to_string()).collect())
        .unwrap_or_default();
    let rows: Vec<Row> = rs.collect().await?;
    let out = rows
        .into_iter()
        .map(|r| {
            let n = r.len();
            (0..n)
                .map(|i| r.as_ref(i).map(value_to_string).unwrap_or_default())
                .collect()
        })
        .collect();
    Ok((cols, out))
}

pub async fn query_rows(cfg: &ConnCfg, sql: &str) -> anyhow::Result<Vec<Vec<String>>> {
    query_rows_timeout(cfg, sql, std::time::Duration::from_secs(10)).await
}

/// 带超时的版本。
///
/// 为什么必须有：`tasks()` 是个表函数，Doris 会把它当「整张任务历史」扫一遍，
/// 活跃一天之后单次查询要 10 秒以上；而 `max_execution_time` 这类会话变量
/// 又解决不了「客户端一直等」。对外接口（同步历史、物化视图）每条 SQL 都必须
/// 有上限，否则 Doris 一慢、页面就跟着挂住。
pub async fn query_rows_timeout(
    cfg: &ConnCfg,
    sql: &str,
    dur: std::time::Duration,
) -> anyhow::Result<Vec<Vec<String>>> {
    match tokio::time::timeout(dur, query_rows_inner(cfg, sql)).await {
        Ok(r) => r,
        Err(_) => anyhow::bail!("查询超过 {} 秒未返回（Doris 可能正忙）", dur.as_secs()),
    }
}

async fn query_rows_inner(cfg: &ConnCfg, sql: &str) -> anyhow::Result<Vec<Vec<String>>> {
    let mut c = conn(cfg).await?;
    let rows: Vec<Row> = c.query(sql).await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let n = r.len();
            (0..n)
                .map(|i| r.as_ref(i).map(value_to_string).unwrap_or_default())
                .collect()
        })
        .collect())
}

/// 把 information_schema 的 DATA_TYPE + COLUMN_TYPE 归一化成带修饰的类型名。
///
/// 只保留对 Doris 映射有意义的两种修饰：unsigned（要升一档防溢出）和
/// tinyint(1)（MySQL 的事实布尔）。zerofill、显示宽度之类的不影响映射，丢掉。
fn type_name(base: &str, full: &str) -> String {
    let base_up = base.trim().to_ascii_uppercase();
    let full_up = full.trim().to_ascii_uppercase();
    if full_up.is_empty() {
        return base_up;
    }
    let unsigned = full_up.contains("UNSIGNED");
    // 整数族只需要保留 unsigned 和 tinyint(1) 两个修饰：显示宽度 int(11) 在
    // MySQL 8 已废弃，留着只会让人以为它还有约束力。
    let int_family = matches!(
        base_up.as_str(),
        "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "INTEGER" | "BIGINT" | "YEAR"
    );
    if int_family {
        if base_up == "TINYINT" && full_up.starts_with("TINYINT(1)") && !unsigned {
            return "TINYINT(1)".into();
        }
        return if unsigned {
            format!("{base_up} UNSIGNED")
        } else {
            base_up
        };
    }
    // 其余类型原样保留长度/精度/枚举值：VARCHAR(32)、DECIMAL(15,2)、ENUM('A','B')
    // —— 界面上「源类型」要能看出真实定义，而不是干巴巴一个 VARCHAR。
    full_up
}

/// BIT(n) 的位宽只能从 COLUMN_TYPE 里拿（CHARACTER_MAXIMUM_LENGTH / NUMERIC_PRECISION
/// 对 bit 列都给不出位数）。拿不到就返回 None，交给调用方用默认值。
fn bit_width(full: &str) -> Option<i64> {
    let f = full.trim();
    let start = f.find('(')? + 1;
    let end = f[start..].find(')')? + start;
    f[start..end].trim().parse::<i64>().ok().filter(|n| *n > 0)
}

pub async fn columns(cfg: &ConnCfg, schema: &str, table: &str) -> anyhow::Result<Vec<ColumnInfo>> {
    let mut c = conn(cfg).await?;
    let sql = format!(
        "SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, CHARACTER_MAXIMUM_LENGTH, NUMERIC_SCALE, \
                ORDINAL_POSITION, COLUMN_KEY, COLUMN_COMMENT, NUMERIC_PRECISION, COLUMN_TYPE \
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = '{}' AND TABLE_NAME = '{}' \
         ORDER BY ORDINAL_POSITION",
        esc(schema),
        esc(table)
    );
    let rows: Vec<Row> = c.query(sql).await?;
    Ok(rows
        .into_iter()
        .map(|r| ColumnInfo {
            name: r.get::<String, _>(0).unwrap_or_default(),
            data_type: type_name(
                &r.get::<String, _>(1).unwrap_or_default(),
                &r.get::<String, _>(9).unwrap_or_default(),
            ),
            nullable: r.get::<String, _>(2).map(|v| v == "YES").unwrap_or(true),
            // 字符列用 CHARACTER_MAXIMUM_LENGTH，decimal 列没有它，退到 NUMERIC_PRECISION
            length: {
                let dt = r
                    .get::<String, _>(1)
                    .unwrap_or_default()
                    .to_ascii_uppercase();
                if dt == "BIT" {
                    bit_width(&r.get::<String, _>(9).unwrap_or_default()).or_else(|| opt_i64(&r, 8))
                } else {
                    opt_i64(&r, 3).or_else(|| opt_i64(&r, 8))
                }
            },
            scale: opt_i64(&r, 4),
            position: opt_i64(&r, 5).unwrap_or(0) as i32,
            key: match r.get::<String, _>(6).as_deref() {
                Some("PRI") => Some(true),
                Some("") | None => None,
                Some(_) => Some(false),
            },
            comment: r.get::<String, _>(7),
        })
        .collect())
}
#[cfg(test)]
mod tests {
    use super::{bit_width, type_name};

    #[test]
    fn type_name_keeps_meaningful_modifiers() {
        // 布尔 / unsigned 是会影响 Doris 映射的两条修饰
        assert_eq!(type_name("tinyint", "tinyint(1)"), "TINYINT(1)");
        assert_eq!(
            type_name("tinyint", "tinyint(1) unsigned"),
            "TINYINT UNSIGNED"
        );
        assert_eq!(type_name("int", "int(11) unsigned"), "INT UNSIGNED");
        // 显示宽度在 MySQL 8 已废弃，不该出现在界面里
        assert_eq!(type_name("int", "int(11)"), "INT");
        assert_eq!(type_name("bigint", "bigint(20)"), "BIGINT");
        // 其它类型要连长度一起显示，否则界面上只剩一个 VARCHAR
        assert_eq!(type_name("varchar", "varchar(32)"), "VARCHAR(32)");
        assert_eq!(type_name("decimal", "decimal(15,2)"), "DECIMAL(15,2)");
        assert_eq!(type_name("enum", "enum('a','b')"), "ENUM('A','B')");
        // COLUMN_TYPE 缺失（老版本/视图）时退回 base，不返回空串
        assert_eq!(type_name("varchar", ""), "VARCHAR");
    }

    #[test]
    fn bit_width_reads_column_type() {
        assert_eq!(bit_width("bit(8)"), Some(8));
        assert_eq!(bit_width("BIT(1)"), Some(1));
        assert_eq!(bit_width("int(11)"), Some(11));
        assert_eq!(bit_width("bit"), None);
    }
}
