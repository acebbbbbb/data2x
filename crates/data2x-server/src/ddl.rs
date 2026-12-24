//! 生成 Doris 建表语句（只生成，不执行——建表永远由人确认后手工执行）

use crate::meta::ColumnInfo;

/// 字符列放大倍数：HANA 的 NVARCHAR(n) 是「n 个字符」，Doris 的 varchar(n) 是「n 个字节」。
/// UTF-8 里一个汉字 3 字节、生僻字/emoji 4 字节，所以必须放大。
///
/// 默认 4（UTF-8 单个码位的上限），可用 `DATA2X_VARCHAR_FACTOR` 覆盖（1–4）。
/// 为什么默认从 3 改成 4：实测仓库里 CJK 文本的 `length()/char_length()` 已经贴着 3.0
/// （BSEG.SGTXT 最大 150 字节 / 50 字符，MAKT.MAKTX 116/40），×3 等于零余量，
/// 源端多一个 4 字节字符就写不进去。
pub(crate) fn varchar_factor() -> i64 {
    static F: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    *F.get_or_init(|| {
        std::env::var("DATA2X_VARCHAR_FACTOR")
            .ok()
            .and_then(|v| v.trim().parse::<i64>().ok())
            .unwrap_or(4)
            .clamp(1, 4)
    })
}

fn is_mysql_kind(kind: &str) -> bool {
    matches!(
        kind.to_ascii_lowercase().as_str(),
        "mysql" | "mariadb" | "tidb"
    )
}

/// 按源库方言选映射。
///
/// HANA 和 MySQL 的类型名有重叠但语义不同（FLOAT/TIMESTAMP/INT 的手感都不一样），
/// 所以不能共用一张匹配表：同一个 TINYINT 在 HANA 是 8 位有符号数，在 MySQL 可能是
/// TINYINT(1) 这个事实上的布尔。方言由调用方从连接配置里带进来。
pub(crate) fn doris_type_for(c: &ColumnInfo, src_kind: &str) -> String {
    if is_mysql_kind(src_kind) {
        mysql_doris_type(c)
    } else {
        hana_doris_type(c)
    }
}

/// HANA 类型 → Doris 类型。
/// SAP 表在 Doris 里的既有约定是：字符类型按字节给（字符数 × 倍数），
/// 例如 CHAR(3) 的 MANDT 建成 varchar(12)、CHAR(30) 的 NAME1 建成 varchar(120)。
fn hana_doris_type(c: &ColumnInfo) -> String {
    let t = c.data_type.to_ascii_uppercase();
    let len = c.length.unwrap_or(0).max(0);
    let scale = c.scale.unwrap_or(0).max(0);
    match t.as_str() {
        "DECIMAL" | "DEC" | "NUMERIC" | "SMALLDECIMAL" => {
            if len > 0 {
                format!("decimal({},{})", len, scale)
            } else {
                "decimal(38,10)".into()
            }
        }
        "TINYINT" | "SMALLINT" | "INTEGER" | "INT" | "BIGINT" => {
            let mapped = match t.as_str() {
                "TINYINT" => "tinyint",
                "SMALLINT" => "smallint",
                "BIGINT" => "bigint",
                _ => "int",
            };
            mapped.to_string()
        }
        "REAL" | "FLOAT" | "DOUBLE" | "DOUBLE PRECISION" => "double".into(),
        "DATE" => "date".into(),
        "TIME" | "SECONDTIME" => "varchar(16)".into(),
        // HANA TIMESTAMP 有 7 位小数秒，Doris 的 datetime 默认精度是 0（秒），
        // 直接映射会把毫秒全丢掉，所以给它 datetime(6)（Doris 支持的最高精度）。
        "TIMESTAMP" => "datetime(6)".into(),
        "SECONDDATE" | "DATETIME" => "datetime".into(),
        "BLOB" | "CLOB" | "NCLOB" | "TEXT" => "text".into(),
        // 二进制列在写入前被 hex 编码（source.rs 的 hex_upper），4 字节变 8 个字符。
        // 所以给 varchar(2×字节数)：既能做 key 列，也放得下编码后的内容。
        // 以前这里映射成 text，SAP 把 MATDOC.KEY1..KEY5 改成 VARBINARY 之后，
        // 主键里出现 text 列，Doris 直接拒建（String Type should not be used in key column）。
        "BINARY" | "VARBINARY" => {
            let chars = if len > 0 { len.saturating_mul(2) } else { 64 };
            format!("varchar({})", chars.clamp(2, 65533))
        }
        "BOOLEAN" | "BOOL" => "boolean".into(),
        // CHAR / VARCHAR / NCHAR / NVARCHAR / SHORTTEXT 以及其它未知类型，统一按字符数×倍数给 varchar
        _ => {
            let chars = if len > 0 { len } else { 1 };
            let bytes = chars.saturating_mul(varchar_factor()).clamp(1, 65533);
            format!("varchar({})", bytes)
        }
    }
}

/// MySQL 类型 → Doris 类型。
///
/// 传进来的 data_type 是 information_schema.COLUMN_TYPE 归一化后的结果
/// （例如 INT UNSIGNED、TINYINT(1)、DECIMAL(10,2)），不是裸的 DATA_TYPE。
///
/// 约定：
/// - UNSIGNED 必须升一档（tinyint→smallint、int→bigint、bigint→largeint），
///   否则 3,000,000,000 这类值写进 int 会溢出成负数；Doris 的 LARGEINT 是 128 位，
///   装得下 MySQL BIGINT UNSIGNED 的上限 18,446,744,073,709,551,615。
/// - TINYINT(1) 是 MySQL 的事实布尔（驱动/ORM 都这么用），映射成 boolean；
///   普通 TINYINT 仍是 tinyint。BOOL/BOOLEAN 在 MySQL 里也是 TINYINT(1)。
/// - MySQL 的 FLOAT 是 4 字节单精度，用 Doris 的 float；DOUBLE/REAL 用 double。
/// - Doris 没有 TIME/YEAR：TIME 可以是负数、最长 838 小时，只能按文本保真；
///   YEAR 的范围 1901–2155 用 smallint 足够。
/// - 二进制列在源端被 hex 编码后写入，所以 BINARY/VARBINARY/BIT 映射成 2 倍字符数的
///   varchar，BLOB 系列落 text（hex 后长度翻倍，但不丢字节）。
/// - JSON 直接给 Doris 的 json 类型；它不能做 key，也不支持 DEFAULT，建表时单独处理。
fn mysql_doris_type(c: &ColumnInfo) -> String {
    let raw = c.data_type.trim().to_ascii_uppercase();
    let unsigned = raw.contains("UNSIGNED");
    let base = raw.split([' ', '(']).next().unwrap_or("").to_string();
    let len = c.length.unwrap_or(0).max(0);
    let scale = c.scale.unwrap_or(0).max(0);
    match base.as_str() {
        "TINYINT" if raw == "TINYINT(1)" && !unsigned => "boolean".into(),
        "TINYINT" => {
            if unsigned {
                "smallint".into()
            } else {
                "tinyint".into()
            }
        }
        "SMALLINT" => {
            if unsigned {
                "int".into()
            } else {
                "smallint".into()
            }
        }
        // MEDIUMINT 上限 8,388,607 / 16,777,215，都放得进 Doris INT
        "MEDIUMINT" => "int".into(),
        "INT" | "INTEGER" => {
            if unsigned {
                "bigint".into()
            } else {
                "int".into()
            }
        }
        "BIGINT" => {
            if unsigned {
                "largeint".into()
            } else {
                "bigint".into()
            }
        }
        // DECIMALV3 / DECIMAL32 / DECIMAL64 / DECIMAL128 是 Doris 自己的 decimal 名字。
        // 平时只出现在「源是 Doris（走 MySQL 协议）」的场景；不认就会兜底成 varchar，
        // 预检测还会按 ERROR 拦住整个任务。
        "DECIMAL" | "DEC" | "NUMERIC" | "DECIMALV3" | "DECIMAL32" | "DECIMAL64" | "DECIMAL128" => {
            if len > 0 {
                // Doris decimal 最高 38 位精度，MySQL 最高 65 位；超出的按 38 截
                let p = len.clamp(1, 38);
                let s = scale.min(p);
                format!("decimal({p},{s})")
            } else {
                "decimal(38,10)".into()
            }
        }
        "FLOAT" => "float".into(),
        "DOUBLE" | "REAL" => "double".into(),
        "DATE" => "date".into(),
        // MySQL 的 DATETIME/TIMESTAMP 可以带小数秒精度（datetime(3)），Doris 的
        // datetime 最高 6 位；不写这一支就会掉进下面的兜底 varchar(256)。
        "DATETIME" | "TIMESTAMP" => {
            let p = raw
                .split_once('(')
                .and_then(|(_, rest)| rest.split(')').next())
                .and_then(|s| s.trim().parse::<u32>().ok())
                .unwrap_or(0)
                .min(6);
            if p == 0 {
                "datetime".into()
            } else {
                format!("datetime({p})")
            }
        }
        "TIME" => "varchar(32)".into(),
        "YEAR" => "smallint".into(),
        "CHAR" | "VARCHAR" => {
            let chars = if len > 0 { len } else { 1 };
            format!(
                "varchar({})",
                chars.saturating_mul(varchar_factor()).clamp(1, 65533)
            )
        }
        "TINYTEXT" | "TEXT" | "MEDIUMTEXT" | "LONGTEXT" => "text".into(),
        "TINYBLOB" | "BLOB" | "MEDIUMBLOB" | "LONGBLOB" => "text".into(),
        "BINARY" | "VARBINARY" => {
            let chars = if len > 0 { len.saturating_mul(2) } else { 64 };
            format!("varchar({})", chars.clamp(2, 65533))
        }
        // BIT(n)：n 位占 ceil(n/8) 字节，hex 之后是 2 倍字符
        "BIT" => {
            let bytes = if len > 0 { (len + 7) / 8 } else { 1 };
            format!("varchar({})", (bytes * 2).clamp(2, 65533))
        }
        "JSON" => "json".into(),
        // ENUM/SET 在 MySQL 里就是字符串，length 是最长成员的字符数
        "ENUM" | "SET" => {
            let chars = if len > 0 { len } else { 64 };
            format!(
                "varchar({})",
                chars.saturating_mul(varchar_factor()).clamp(1, 65533)
            )
        }
        "GEOMETRY" | "POINT" | "LINESTRING" | "POLYGON" | "MULTIPOINT" | "MULTILINESTRING"
        | "MULTIPOLYGON" | "GEOMETRYCOLLECTION" => "text".into(),
        // 未知类型不要退化成 varchar(4)：给 64 字符兜底，至少不会一写就截断
        _ => {
            let chars = if len > 0 { len } else { 64 };
            format!(
                "varchar({})",
                chars.saturating_mul(varchar_factor()).clamp(1, 65533)
            )
        }
    }
}

pub(crate) fn quote_ident(s: &str) -> String {
    format!("`{}`", s.replace('`', "``"))
}

fn quote_str(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\\\""))
}

/// 为「源表新增字段 → 已有目标表自动补列」生成 ALTER 计划。
///
/// 只做**加法**：对 `desired` 里目标表还没有的列生成 `ADD COLUMN`，统一建成可空列
/// （`NULL`，无默认值），不改已有列的类型、不删列、不动 key。新增列若属于源表主键则
/// 拒绝——Doris 不支持把普通列在线加为 KEY 列，硬写会得到一个语义错误的目标表。
///
/// `desired` 是 (目标列名, 源列元数据)；`existing` 是刚从目标表 information_schema
/// 读到的列名；`key_columns` 是源表主键（已映射到目标列名）。
pub(crate) fn plan_add_columns(
    src_kind: &str,
    target_db: &str,
    target_table: &str,
    desired: &[(String, ColumnInfo)],
    existing: &[String],
    key_columns: &[String],
) -> Result<Vec<(String, String)>, String> {
    use std::collections::HashSet;
    let have: HashSet<String> = existing
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .collect();
    let keys: HashSet<String> = key_columns
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .collect();
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for (name, col) in desired {
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if have.contains(&lower) {
            continue;
        }
        if !seen.insert(lower.clone()) {
            return Err(format!(
                "字段映射里有重复的目标列名 `{name}`，无法自动加列；请先修正映射"
            ));
        }
        if keys.contains(&lower) || col.key == Some(true) {
            return Err(format!(
                "源表新增字段 `{name}` 是主键列：Doris 不支持用 ADD COLUMN 把普通列加为 KEY 列；\
                 请先手工重建目标表（或恢复旧主键）后再运行。为保护数据，本次不会自动改表"
            ));
        }
        let ty = doris_type_for(col, src_kind);
        if ty.trim().is_empty() {
            return Err(format!("源表新增字段 `{name}` 无法推导 Doris 类型"));
        }
        let mut sql = format!(
            "ALTER TABLE {}.{} ADD COLUMN {} {} NULL",
            quote_ident(target_db),
            quote_ident(target_table),
            quote_ident(name),
            ty
        );
        if let Some(cm) = col
            .comment
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            sql.push_str(&format!(" COMMENT {}", quote_str(cm)));
        }
        sql.push(';');
        out.push((name.to_string(), sql));
    }
    Ok(out)
}

pub struct DdlInput<'a> {
    /// 源库方言（hana / mysql）：决定走哪张类型映射表
    pub src_kind: &'a str,
    pub target_db: &'a str,
    pub target_table: &'a str,
    pub columns: &'a [ColumnInfo],
    pub key_columns: &'a [String],
    pub buckets: u32,
}

/// 返回 (DDL 文本, 提示信息)。提示信息会展示在界面上，比如“没有主键，用了第一列当 key”。
pub fn build(inp: &DdlInput) -> (String, Vec<String>) {
    let mut notes = Vec::new();
    if inp.columns.is_empty() {
        return (String::new(), vec!["没有读到源表字段".into()]);
    }

    // key 必须是表里真实存在、且排在最前面的列
    let mut no_pk = false;
    let mut keys: Vec<String> = inp
        .key_columns
        .iter()
        .filter(|k| inp.columns.iter().any(|c| &c.name == *k))
        .cloned()
        .collect();
    if !inp.key_columns.is_empty() && keys.len() != inp.key_columns.len() {
        return (
            String::new(),
            vec!["已选字段未包含源表完整主键，拒绝生成可能合并明细的目标表".into()],
        );
    }
    if keys.is_empty() {
        // 源表没有主键 —— 千万**不能**拿第一列当 Unique Key。
        //
        // 实测两个反面教材：MATDOC 退化成 UNIQUE KEY(MANDT)、ACDOCA 退化成
        // UNIQUE KEY(RCLNT)，而这两列全表都是同一个值（800）。结果 stream load 写了
        // 27,745,116 行全部互相覆盖，表里只剩 1 行，任务却报 SUCCEEDED —— 最坏的那种错。
        //
        // 没有主键就用明细模型：DUPLICATE KEY + 相同的行照原样留着，
        // 配合「全量覆盖」（truncate_before）就是源表的精确镜像。
        let pick: Vec<String> = inp
            .columns
            .iter()
            .filter(|c| !c.nullable)
            .take(5)
            .map(|c| c.name.clone())
            .collect();
        keys = if pick.is_empty() {
            inp.columns.iter().take(3).map(|c| c.name.clone()).collect()
        } else {
            pick
        };
        no_pk = true;
        notes.push(format!(
            "源表没有主键 → 用明细模型（DUPLICATE KEY({})），同一批数据重复跑会重复累加，必须配合「全量覆盖」",
            keys.join(", ")
        ));
    }
    let key_set: Vec<&String> = keys.iter().collect();

    // Doris 的硬约束：KEY 列必须按顺序出现在所有 VALUE 列之前，否则建表直接报
    // 「Key columns should be the first columns」。SAP 表的主键碰巧都在最前面，
    // 但「只选部分字段」或非 SAP 源表时主键可能在中间，所以这里做一次稳定重排：
    // 先是 key（按 key 顺序），再是其余列（保持源表顺序）。
    let mut ordered: Vec<&ColumnInfo> = Vec::with_capacity(inp.columns.len());
    for k in &keys {
        if let Some(c) = inp.columns.iter().find(|c| &c.name == k) {
            ordered.push(c);
        }
    }
    ordered.extend(
        inp.columns
            .iter()
            .filter(|c| !key_set.iter().any(|k| **k == c.name)),
    );

    let mut lines: Vec<String> = Vec::new();
    for c in ordered {
        let is_key = key_set.iter().any(|k| **k == c.name);
        // key 列不能用 text（Doris 会报 String Type should not be used in key column）。
        // CLOB/BLOB 落在主键里时降级成最大 varchar——MATDOC.KEY1 那次事故就是这么来的。
        let mut ty = doris_type_for(c, inp.src_kind);
        if is_key && ty == "text" {
            ty = "varchar(65533)".into();
        }
        let mut l = format!("  {} {} ", quote_ident(&c.name), ty);
        if is_key || !c.nullable {
            l.push_str("NOT NULL");
        } else {
            l.push_str("NULL");
        }
        // JSON 列不支持 DEFAULT（Doris 会直接报错），只能不给默认值
        if !is_key && ty != "json" {
            // Doris 的 value 列建议给默认值，方便只写部分列的场景
            l.push_str(" DEFAULT ");
            if ty.starts_with("varchar") || ty == "text" {
                l.push_str("\"\"");
            } else if ty.starts_with("decimal")
                || ty.starts_with("int")
                || ty == "bigint"
                || ty == "smallint"
                || ty == "tinyint"
                || ty == "largeint"
                || ty == "float"
                || ty == "double"
            {
                l.push('0');
            } else if ty == "boolean" {
                l.push_str("\"0\"");
            } else if ty == "date" || ty == "datetime" {
                // Doris 4.x 不接受 1970-01-01 作为日期/时间字面量，用 1970-01-02
                if c.nullable {
                    l.push_str("NULL");
                } else if ty == "date" {
                    l.push_str("\"1970-01-02\"");
                } else {
                    l.push_str("\"1970-01-02 00:00:00\"");
                }
            } else {
                l.push_str("NULL");
            }
        }
        if let Some(cm) = c
            .comment
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            l.push_str(&format!(" COMMENT {}", quote_str(cm)));
        }
        lines.push(l);
    }

    let key_sql = keys
        .iter()
        .map(|k| quote_ident(k))
        .collect::<Vec<_>>()
        .join(", ");
    // 分布键：取主键的**前 3 列**，而不是某一列。
    //
    // 之前取「主键最后一列」，在两个地方翻车：
    //   1) SAP 主键第一列几乎都是 MANDT/CLIENT（全表一个值），拿它分布 = 全部塞进 1 个桶；
    //   2) 反过来只取最后一列也不行 —— 最后一列常常是 ZAEHK（行号 001/002）、ADZHL（变更号）
    //      这种个位数取值的列，同样会把数据压到一两个桶里。
    // 实测 BSEG 覆盖写 6,370 万行时，桶太集中 → 单个 tablet 版本数冲到 2005（上限 2000），
    // 整批写入直接失败：「version count: 2005, exceed limit: 2000」。
    // 前 3 列一起 hash：MANDT 是常数不影响，后面两列（BELNR / KNUMV / OBJEK 这类）区分度足够，
    // 而且同主键的行仍然落在同一桶，合并代价不变。
    let dist_cols: Vec<String> = if no_pk {
        // 明细模型下前几列往往也很集中（MATDOC 是 MANDT/KEY1/KEY2），取靠后的几列散得更开
        let n = keys.len();
        keys[n.saturating_sub(3)..].to_vec()
    } else {
        keys.iter().take(3).cloned().collect()
    };
    if keys.len() > 1 {
        notes.push(format!(
            "分布键用 {}；别用 {} 这种全表同一个值的列单独分布，会把数据全挤进一个桶",
            dist_cols.join(", "),
            keys[0]
        ));
    }
    let dist_sql = dist_cols
        .iter()
        .map(|k| quote_ident(k))
        .collect::<Vec<_>>()
        .join(", ");
    let (model, props) = if no_pk {
        (
            "DUPLICATE KEY",
            "  \"replication_allocation\" = \"tag.location.default: 1\"",
        )
    } else {
        (
            "UNIQUE KEY",
            "  \"replication_allocation\" = \"tag.location.default: 1\",\n  \"enable_unique_key_merge_on_write\" = \"true\"",
        )
    };
    let ddl = format!(
        "CREATE TABLE IF NOT EXISTS {}.{} (\n{}\n) ENGINE=OLAP\n{}({})\nDISTRIBUTED BY HASH({}) BUCKETS {}\nPROPERTIES (\n{}\n);",
        quote_ident(inp.target_db),
        quote_ident(inp.target_table),
        lines.join(",\n"),
        model,
        key_sql,
        dist_sql,
        inp.buckets.max(1),
        props
    );

    notes.push(format!(
        "{}: {}",
        if no_pk {
            "明细模型 DUPLICATE KEY"
        } else {
            "Unique Key"
        },
        keys.join(", ")
    ));
    (ddl, notes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, nullable: bool, len: i64) -> ColumnInfo {
        ColumnInfo {
            name: name.to_string(),
            data_type: "CHAR".into(),
            nullable,
            position: 0,
            length: Some(len),
            scale: Some(0),
            key: None,
            comment: None,
        }
    }

    /// KEY 列必须排在所有 VALUE 列前面，否则 Doris 建表直接报
    /// 「Key columns should be the first columns」。用一张主键在中间的源表验证重排。
    #[test]
    fn key_columns_come_first() {
        let cols = vec![
            col("MANDT", false, 3),
            col("QTY", true, 10),
            col("DOCNO", false, 10),
            col("NOTE", true, 40),
        ];
        let (ddl, _) = build(&DdlInput {
            src_kind: "hana",
            target_db: "db",
            target_table: "t",
            columns: &cols,
            key_columns: &["DOCNO".to_string()],
            buckets: 4,
        });
        let keypos = ddl.find("`DOCNO`").expect("DDL 里应有 DOCNO");
        let valuepos = ddl.find("`QTY`").expect("DDL 里应有 QTY");
        assert!(
            keypos < valuepos,
            "KEY 列 `DOCNO` 必须出现在 `QTY` 之前：\n{ddl}"
        );
        assert!(
            ddl.contains("UNIQUE KEY(`DOCNO`)"),
            "缺少 UNIQUE KEY 子句：\n{ddl}"
        );
        // 其余列保持源表顺序
        let a = ddl.find("`MANDT`").unwrap();
        let b = ddl.find("`NOTE`").unwrap();
        assert!(a < b, "非 key 列应保持源表顺序");
    }

    #[test]
    fn partial_composite_key_never_generates_unique_table_ddl() {
        let cols = vec![col("ORDER_ID", false, 8), col("AMOUNT", true, 12)];
        let (ddl, notes) = build(&DdlInput {
            src_kind: "hana",
            target_db: "db",
            target_table: "orders",
            columns: &cols,
            key_columns: &["ORDER_ID".to_string(), "LINE_ID".to_string()],
            buckets: 2,
        });
        assert!(ddl.is_empty());
        assert!(notes.iter().any(|n| n.contains("完整主键")));
    }

    /// 没有主键 → 明细模型（DUPLICATE KEY），并且给出提示
    #[test]
    fn no_pk_falls_back_to_duplicate() {
        let cols = vec![col("A", true, 8), col("B", true, 8)];
        let (ddl, notes) = build(&DdlInput {
            src_kind: "hana",
            target_db: "db",
            target_table: "t",
            columns: &cols,
            key_columns: &[],
            buckets: 2,
        });
        assert!(ddl.contains("DUPLICATE KEY"), "{ddl}");
        assert!(notes.iter().any(|n| n.contains("没有主键")), "{notes:?}");
    }

    /// 表名里的反引号必须转义，否则拼出来的 DDL 能被闭合出去
    #[test]
    fn identifier_with_backtick_is_escaped() {
        let cols = vec![col("K", false, 4)];
        let (ddl, _) = build(&DdlInput {
            src_kind: "hana",
            target_db: "db",
            target_table: "t`x",
            columns: &cols,
            key_columns: &["K".to_string()],
            buckets: 1,
        });
        assert!(ddl.contains("`t``x`"), "反引号未转义：\n{ddl}");
    }

    /// 二进制列必须映射成可以做 key 的 varchar，而不是 text。
    /// 实测事故：SAP 把 MATDOC.KEY1..KEY5 改成 VARBINARY 后，text 进主键，
    /// Doris 直接拒建（String Type should not be used in key column[KEY1]），
    /// 于是每次同步都死在建表这一步。
    #[test]
    fn binary_key_becomes_varchar() {
        let mut k = col("KEY1", false, 4);
        k.data_type = "VARBINARY".into();
        let mut v = col("MATNR", true, 18);
        v.data_type = "NVARCHAR".into();
        let cols = vec![k, v];
        let (ddl, _) = build(&DdlInput {
            src_kind: "hana",
            target_db: "db",
            target_table: "t",
            columns: &cols,
            key_columns: &["KEY1".to_string()],
            buckets: 1,
        });
        assert!(
            ddl.contains("`KEY1` varchar(8)"),
            "VARBINARY(4) 应映射成 varchar(8)（hex 编码后 8 个字符）：\n{ddl}"
        );
        assert!(!ddl.contains("KEY1` text"), "key 列不能是 text：\n{ddl}");
    }

    /// 字符列按 UTF-8 上限放大：NVARCHAR(10) → varchar(40)。
    /// 实测仓库里的中文文本已经贴着 3 字节/字符（BSEG.SGTXT 150 字节 / 50 字符），
    /// 所以默认倍数是 4 而不是 3，避免源端多一个生僻字就写不进去。
    #[test]
    fn nvarchar_is_widened_to_utf8_bytes() {
        let mut a = col("NAME1", true, 10);
        a.data_type = "NVARCHAR".into();
        let mut b = col("TXT", true, 30);
        b.data_type = "NVARCHAR".into();
        let cols = vec![a, b];
        let (ddl, _) = build(&DdlInput {
            src_kind: "hana",
            target_db: "db",
            target_table: "t",
            columns: &cols,
            key_columns: &[],
            buckets: 1,
        });
        assert!(
            ddl.contains("`NAME1` varchar(40)"),
            "NVARCHAR(10) 应为 varchar(40)：\n{ddl}"
        );
        assert!(
            ddl.contains("`TXT` varchar(120)"),
            "NVARCHAR(30) 应为 varchar(120)：\n{ddl}"
        );
    }

    /// CLOB 进了主键也必须变成 varchar，不能是 text
    #[test]
    fn clob_in_key_degrades_to_varchar() {
        let mut k = col("BIGK", false, 0);
        k.data_type = "CLOB".into();
        let cols = vec![k];
        let (ddl, _) = build(&DdlInput {
            src_kind: "hana",
            target_db: "db",
            target_table: "t",
            columns: &cols,
            key_columns: &["BIGK".to_string()],
            buckets: 1,
        });
        assert!(ddl.contains("`BIGK` varchar(65533)"), "{ddl}");
    }

    fn mcol(
        name: &str,
        ty: &str,
        nullable: bool,
        len: Option<i64>,
        scale: Option<i64>,
    ) -> ColumnInfo {
        ColumnInfo {
            name: name.to_string(),
            data_type: ty.into(),
            nullable,
            position: 0,
            length: len,
            scale,
            key: None,
            comment: None,
        }
    }

    /// MySQL 的时间列要落到 Doris 的 datetime，小数秒精度按源保留
    #[test]
    fn mysql_datetime_keeps_fractional_seconds() {
        let t = |ty: &str| mcol("x", ty, true, None, None);
        assert_eq!(doris_type_for(&t("DATETIME"), "mysql"), "datetime");
        assert_eq!(doris_type_for(&t("DATETIME(3)"), "mysql"), "datetime(3)");
        assert_eq!(doris_type_for(&t("TIMESTAMP(6)"), "mysql"), "datetime(6)");
        assert_eq!(doris_type_for(&t("TIMESTAMP(9)"), "mysql"), "datetime(6)");
        assert_eq!(doris_type_for(&t("DATE"), "mysql"), "date");
    }

    /// MySQL 的无符号整数必须升一档，否则大值写进有符号列会溢出成负数
    #[test]
    fn mysql_unsigned_widens_to_avoid_overflow() {
        let m = |t: &str| mcol("x", t, true, Some(10), Some(0));
        assert_eq!(doris_type_for(&m("INT UNSIGNED"), "mysql"), "bigint");
        assert_eq!(doris_type_for(&m("BIGINT UNSIGNED"), "mysql"), "largeint");
        assert_eq!(doris_type_for(&m("TINYINT UNSIGNED"), "mysql"), "smallint");
        assert_eq!(doris_type_for(&m("SMALLINT UNSIGNED"), "mysql"), "int");
        assert_eq!(doris_type_for(&m("MEDIUMINT"), "mysql"), "int");
        assert_eq!(doris_type_for(&m("INT"), "mysql"), "int");
    }

    /// TINYINT(1) 是 MySQL 的事实布尔；TINYINT(4) 仍是数值
    #[test]
    fn mysql_tinyint1_is_boolean() {
        assert_eq!(
            doris_type_for(
                &mcol("flag", "TINYINT(1)", false, Some(1), Some(0)),
                "mysql"
            ),
            "boolean"
        );
        assert_eq!(
            doris_type_for(&mcol("n", "TINYINT(4)", false, Some(3), Some(0)), "mysql"),
            "tinyint"
        );
    }

    /// MySQL 的文本/二进制/JSON/时间类型
    #[test]
    fn mysql_text_binary_json_and_time() {
        let t = |ty: &str, len: Option<i64>| mcol("x", ty, true, len, Some(0));
        assert_eq!(
            doris_type_for(&t("LONGTEXT", Some(4294967295)), "mysql"),
            "text"
        );
        assert_eq!(doris_type_for(&t("BLOB", Some(65535)), "mysql"), "text");
        assert_eq!(
            doris_type_for(&t("VARBINARY", Some(16)), "mysql"),
            "varchar(32)"
        );
        assert_eq!(doris_type_for(&t("BIT", Some(10)), "mysql"), "varchar(4)");
        assert_eq!(doris_type_for(&t("JSON", None), "mysql"), "json");
        assert_eq!(doris_type_for(&t("YEAR", Some(4)), "mysql"), "smallint");
        assert_eq!(doris_type_for(&t("TIME", Some(0)), "mysql"), "varchar(32)");
        assert_eq!(doris_type_for(&t("FLOAT", Some(12)), "mysql"), "float");
        assert_eq!(
            doris_type_for(&t("VARCHAR", Some(20)), "mysql"),
            "varchar(80)"
        );
    }

    /// Doris decimal 最高 38 位精度，MySQL 的 DECIMAL(65,30) 必须截到 38
    #[test]
    fn mysql_decimal_clamps_to_38() {
        assert_eq!(
            doris_type_for(
                &mcol("d", "DECIMAL(65,30)", true, Some(65), Some(30)),
                "mysql"
            ),
            "decimal(38,30)"
        );
        assert_eq!(
            doris_type_for(
                &mcol("d2", "DECIMAL(10,2)", true, Some(10), Some(2)),
                "mysql"
            ),
            "decimal(10,2)"
        );
    }

    /// Doris 自己的 decimal 类型名（走 MySQL 协议读 Doris 时会出现）也要按 decimal 建
    #[test]
    fn mysql_accepts_doris_decimal_names() {
        assert_eq!(
            doris_type_for(
                &mcol("d", "DECIMALV3(11, 2)", true, Some(11), Some(2)),
                "mysql"
            ),
            "decimal(11,2)"
        );
        assert_eq!(
            doris_type_for(
                &mcol("d2", "DECIMALV3(15, 0)", true, Some(15), Some(0)),
                "mysql"
            ),
            "decimal(15,0)"
        );
    }

    /// JSON 列不能带 DEFAULT；无符号大整数在 MySQL 方言下建表正确
    #[test]
    fn mysql_build_skips_json_default() {
        let cols = vec![
            mcol("id", "BIGINT UNSIGNED", false, Some(20), Some(0)),
            mcol("doc", "JSON", true, None, None),
        ];
        let (ddl, _) = build(&DdlInput {
            src_kind: "mysql",
            target_db: "db",
            target_table: "t",
            columns: &cols,
            key_columns: &[],
            buckets: 2,
        });
        assert!(ddl.contains("`id` largeint NOT NULL"), "{ddl}");
        assert!(ddl.contains("`doc` json NULL"), "{ddl}");
        assert!(
            !ddl.contains("json NULL DEFAULT"),
            "JSON 列不能带 DEFAULT:\n{ddl}"
        );
    }

    /// 源表新增字段：只对目标表缺少的列生成 ADD COLUMN；已存在（大小写不敏感）的不动。
    /// 新加列统一可空、无 NOT NULL，旧行读 NULL；不改类型、不删列。
    #[test]
    fn auto_add_columns_plan_is_additive_and_nullable() {
        let mut note = col("NEW_NOTE", false, 12);
        note.comment = Some("备注 \"x\"".into());
        let desired = vec![
            ("MANDT".to_string(), col("MANDT", false, 3)),
            ("NEW_NOTE".to_string(), note),
        ];
        let existing = vec!["mandt".to_string(), "OLD_COL".to_string()];
        let plan = plan_add_columns(
            "hana",
            "sapdata",
            "t",
            &desired,
            &existing,
            &["MANDT".to_string()],
        )
        .unwrap();
        assert_eq!(plan.len(), 1, "只应补 NEW_NOTE：{plan:?}");
        assert_eq!(plan[0].0, "NEW_NOTE");
        let sql = &plan[0].1;
        assert!(
            sql.starts_with("ALTER TABLE `sapdata`.`t` ADD COLUMN `NEW_NOTE` varchar(48) NULL"),
            "{sql}"
        );
        assert!(sql.contains("COMMENT \"备注 \\\"x\\\"\""), "{sql}");
        assert!(sql.ends_with(';'), "{sql}");
        assert!(!sql.contains("NOT NULL"), "自动补列必须是可空列：{sql}");
        assert!(!sql.contains("DROP") && !sql.contains("MODIFY"), "{sql}");
    }

    #[test]
    fn auto_add_columns_tracks_existing_case_insensitively() {
        let desired = vec![("A".to_string(), col("A", true, 4))];
        let plan = plan_add_columns("hana", "db", "t", &desired, &["a".to_string()], &[]).unwrap();
        assert!(plan.is_empty(), "大小写不同也算已存在，不重复 ALTER");
    }

    /// 新字段如果是源表主键：不能在线加为 KEY 列 → 明确拒绝，且不产生任何 SQL。
    #[test]
    fn auto_add_columns_refuses_primary_key() {
        let desired = vec![("NEW_KEY".to_string(), col("NEW_KEY", false, 6))];
        let err = plan_add_columns("hana", "db", "t", &desired, &[], &["NEW_KEY".to_string()])
            .unwrap_err();
        assert!(err.contains("主键列"), "{err}");
        assert!(err.contains("ADD COLUMN"), "{err}");
    }

    /// 新字段沿用建表时的同一套 HANA/MySQL 类型映射；MySQL 无符号 INT 升 bigint。
    #[test]
    fn auto_add_columns_uses_same_type_mapping_as_create() {
        let desired = vec![
            (
                "qty".to_string(),
                mcol("qty", "INT UNSIGNED", false, None, None),
            ),
            (
                "amt".to_string(),
                mcol("amt", "DECIMAL(12,2)", true, Some(12), Some(2)),
            ),
        ];
        let plan = plan_add_columns("mysql", "db", "t", &desired, &[], &[]).unwrap();
        assert_eq!(plan.len(), 2);
        assert!(plan[0].1.contains("`qty` bigint NULL"), "{:?}", plan[0]);
        assert!(
            plan[1].1.contains("`amt` decimal(12,2) NULL"),
            "{:?}",
            plan[1]
        );
    }
}
