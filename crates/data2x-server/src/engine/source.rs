//! 源端流式读取（原生引擎用）。一次一行回调，不在内存里攒全表。

use crate::meta::ConnCfg;
use hdbconnect::HdbValue;

pub fn is_hana(kind: &str) -> bool {
    matches!(kind.to_ascii_lowercase().as_str(), "hana" | "saphana")
}

/// 二进制按**大写十六进制**写出（16 字节 GUID → 32 位）。
///
/// 以前这里是 `String::from_utf8_lossy`：任何非 UTF-8 字节都会被换成 U+FFFD，
/// 而且**不可逆** —— BUT000.PARTNER_GUID / DB_KEY 都是 VARBINARY(16)，
/// 同步到 Doris 就成了一串 `EFBFBD` 乱码，源端的字节再也找不回来。
pub fn hex_upper(b: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        s.push(HEX[(x >> 4) as usize] as char);
        s.push(HEX[(x & 0x0f) as usize] as char);
    }
    s
}

/// HANA 的字符串是 CESU-8（U+10000 以上用代理对表示），先按 UTF-8 试，
/// 失败再按 CESU-8 解；两条都失败才退回有损转换（此时确实不是文本）。
pub fn hana_text(b: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(b) {
        return s.to_string();
    }
    match cesu8::from_cesu8(b) {
        Ok(s) => s.into_owned(),
        Err(_) => String::from_utf8_lossy(b).into_owned(),
    }
}

/// HANA：hdbconnect 游标逐行读，行数据以 `HdbValue` 切片交给回调。
///
/// 连接从 [`crate::meta::hana::connect`] 的池子里借：切片并发读时每条 reader
/// 线程各借一条，读完还回去，避免每次同步都重新握手认证。
pub fn stream_hana(
    cfg: &ConnCfg,
    sql: &str,
    on_row: impl FnMut(&[HdbValue<'static>]) -> anyhow::Result<()>,
) -> anyhow::Result<u64> {
    let mut pc = crate::meta::hana::connect(cfg)?;
    match stream_hana_conn(&mut pc, sql, on_row) {
        Ok(n) => Ok(n),
        // 查询中途失败，这条连接上可能还有未读完的结果集，绝不能还给池子。
        Err(e) => {
            pc.discard();
            Err(e)
        }
    }
}

/// 在一条已经拿到的连接上流式读（切片并发时由调用方持有连接）。
pub fn stream_hana_conn(
    conn: &mut hdbconnect::Connection,
    sql: &str,
    mut on_row: impl FnMut(&[HdbValue<'static>]) -> anyhow::Result<()>,
) -> anyhow::Result<u64> {
    let mut rs = conn.query(sql)?;
    let mut rows: u64 = 0;
    let mut cells: Vec<HdbValue<'static>> = Vec::with_capacity(64);
    while let Some(row) = rs.next_row()? {
        cells.clear();
        for v in row {
            cells.push(v);
        }
        on_row(&cells)?;
        rows += 1;
    }
    Ok(rows)
}

/// 一列在 CSV 里该怎么写：文本要加引号，数值裸写，二进制先 hex 再当文本。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CellKind {
    Text,
    Number,
    Binary,
}

/// 判断一列是不是'二进制'。
///
/// 只看 character_set == 63 是错的：MySQL 文本协议下 INT / DATETIME 这类列在列元数据里
/// 同样是 binary charset（63），值也以 Bytes 返回。照那样 hex 之后 10000 变成
/// "3130303030"，写进 Doris 的 int 列解析失败成 NULL，整批报
/// [DATA_QUALITY_ERROR] column(...) values is null while columns is not nullable。
/// 所以先按列类型把数值/时间挑出来，只剩真正的二进制类型才 hex。
pub fn mysql_cell_kind(ct: mysql_async::consts::ColumnType, charset: u16) -> CellKind {
    use mysql_async::consts::ColumnType as T;
    match ct {
        T::MYSQL_TYPE_TINY
        | T::MYSQL_TYPE_SHORT
        | T::MYSQL_TYPE_LONG
        | T::MYSQL_TYPE_LONGLONG
        | T::MYSQL_TYPE_INT24
        | T::MYSQL_TYPE_FLOAT
        | T::MYSQL_TYPE_DOUBLE
        | T::MYSQL_TYPE_DECIMAL
        | T::MYSQL_TYPE_NEWDECIMAL
        | T::MYSQL_TYPE_YEAR => CellKind::Number,
        T::MYSQL_TYPE_DATE
        | T::MYSQL_TYPE_NEWDATE
        | T::MYSQL_TYPE_TIME
        | T::MYSQL_TYPE_DATETIME
        | T::MYSQL_TYPE_TIMESTAMP => CellKind::Text,
        // BIT / GEOMETRY 走 hex（见 ddl.rs 的映射约定：varchar(2×字节数) / text）
        T::MYSQL_TYPE_BIT | T::MYSQL_TYPE_GEOMETRY => CellKind::Binary,
        _ if charset == 63 => CellKind::Binary,
        _ => CellKind::Text,
    }
}

/// MySQL：mysql_async 是异步的，这里用当前线程的 runtime 把它桥成同步流。
pub fn stream_mysql(
    cfg: &ConnCfg,
    sql: &str,
    mut on_row: impl FnMut(&[mysql_async::Value], &[CellKind]) -> anyhow::Result<()>,
) -> anyhow::Result<u64> {
    use mysql_async::prelude::*;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    rt.block_on(async move {
        // P2-06：TLS 配置非法时 fail-closed（不静默退回明文/跳过证书校验）
        let opts = crate::meta::mysql::opts(cfg)?;
        let pool = mysql_async::Pool::new(opts);
        let mut conn = pool.get_conn().await?;
        let mut rows: u64 = 0;
        let mut batch: Vec<mysql_async::Row> = Vec::new();
        {
            let mut result = conn.query_iter(sql).await?;
            // 每列怎么编码见 mysql_cell_kind：数值/时间按类型挑出来，不能因为
            // character_set == 63 就把 "10000" hex 成 "3130303030"（那会让 Doris 把
            // int 列解析成 NULL，整批 DATA_QUALITY_ERROR）。
            let bins: Vec<CellKind> = result
                .columns()
                .map(|cols| {
                    cols.iter()
                        .map(|c| mysql_cell_kind(c.column_type(), c.character_set()))
                        .collect()
                })
                .unwrap_or_default();
            while let Some(row) = result.next().await? {
                batch.push(row);
                if batch.len() >= 512 {
                    for r in batch.drain(..) {
                        let vals = row_values(r)?;
                        on_row(&vals, &bins)?;
                        rows += 1;
                    }
                }
            }
            for r in batch.drain(..) {
                let vals = row_values(r)?;
                on_row(&vals, &bins)?;
                rows += 1;
            }
        }
        drop(conn);
        pool.disconnect().await.ok();
        Ok(rows)
    })
}

/// 把 HANA 值写进 CSV 缓冲（字符串类型加引号，数值裸写，NULL 写 `\N`）。
pub fn hana_cell(buf: &mut Vec<u8>, v: &HdbValue<'static>, first: bool) {
    use crate::engine::csv::{self, QuoteStyle};
    use HdbValue::*;
    if !first {
        csv::push_sep(buf);
    }
    match v {
        NULL => csv::push_null(buf),
        STRING(s) => csv::push_text(buf, s, QuoteStyle::Double),
        DBSTRING(b) => csv::push_text(buf, &hana_text(b), QuoteStyle::Double),
        BINARY(b) => csv::push_text(buf, &hex_upper(b), QuoteStyle::Double),
        other => {
            let s = other.to_string();
            if matches!(
                other,
                TINYINT(_) | SMALLINT(_) | INT(_) | BIGINT(_) | REAL(_) | DOUBLE(_) | DECIMAL(_)
            ) {
                csv::push_number(buf, &s)
            } else if matches!(other, BOOLEAN(_)) {
                csv::push_number(
                    buf,
                    if s.eq_ignore_ascii_case("TRUE") {
                        "1"
                    } else {
                        "0"
                    },
                )
            } else {
                csv::push_text(buf, &s, QuoteStyle::Double)
            }
        }
    }
}

/// 把 MySQL 值写进 CSV 缓冲。
pub fn mysql_cell(buf: &mut Vec<u8>, v: &mysql_async::Value, kind: CellKind, first: bool) {
    use crate::engine::csv::{self, QuoteStyle};
    use mysql_async::Value as V;
    if !first {
        csv::push_sep(buf);
    }
    match v {
        V::NULL => csv::push_null(buf),
        V::Bytes(b) => match kind {
            CellKind::Binary => csv::push_text(buf, &hex_upper(b), QuoteStyle::Double),
            CellKind::Number => csv::push_number(buf, &hana_text(b)),
            CellKind::Text => csv::push_text(buf, &hana_text(b), QuoteStyle::Double),
        },
        other => {
            let s = crate::meta::mysql::value_to_string(other);
            match kind {
                CellKind::Text => csv::push_text(buf, &s, QuoteStyle::Double),
                CellKind::Binary => {
                    csv::push_text(buf, &hex_upper(s.as_bytes()), QuoteStyle::Double)
                }
                CellKind::Number => csv::push_number(buf, &s),
            }
        }
    }
}

/// 把 mysql_async 的 Row 转成值列表。
///
/// `Row::unwrap` 只在「0 列」时 panic，而 `next()` 出来的行必然来自一次查询，
/// 这里的判断就是那条不变量的显式检查——宁可报错，也不要在数据线程里 unwind。
fn row_values(r: mysql_async::Row) -> anyhow::Result<Vec<mysql_async::Value>> {
    if r.is_empty() {
        anyhow::bail!("MySQL 返回了 0 列的行，无法取值");
    }
    Ok(r.unwrap())
}

#[cfg(test)]
mod mysql_cell_tests {
    use super::*;
    use mysql_async::consts::ColumnType as T;

    /// 数值/时间列在文本协议里也是 binary charset，但不能被 hex
    #[test]
    fn numeric_and_temporal_are_not_binary() {
        assert_eq!(mysql_cell_kind(T::MYSQL_TYPE_LONG, 63), CellKind::Number);
        assert_eq!(
            mysql_cell_kind(T::MYSQL_TYPE_LONGLONG, 63),
            CellKind::Number
        );
        assert_eq!(
            mysql_cell_kind(T::MYSQL_TYPE_NEWDECIMAL, 63),
            CellKind::Number
        );
        assert_eq!(mysql_cell_kind(T::MYSQL_TYPE_DATETIME, 63), CellKind::Text);
        assert_eq!(mysql_cell_kind(T::MYSQL_TYPE_DATE, 63), CellKind::Text);
        // 真正的二进制列仍然是 hex
        assert_eq!(
            mysql_cell_kind(T::MYSQL_TYPE_VAR_STRING, 63),
            CellKind::Binary
        );
        assert_eq!(mysql_cell_kind(T::MYSQL_TYPE_BLOB, 63), CellKind::Binary);
        assert_eq!(mysql_cell_kind(T::MYSQL_TYPE_BIT, 63), CellKind::Binary);
        // 带文本字符集的 varchar / text 走文本
        assert_eq!(
            mysql_cell_kind(T::MYSQL_TYPE_VAR_STRING, 255),
            CellKind::Text
        );
        assert_eq!(mysql_cell_kind(T::MYSQL_TYPE_BLOB, 255), CellKind::Text);
    }

    #[test]
    fn int_bytes_are_written_verbatim() {
        let mut b = Vec::new();
        mysql_cell(
            &mut b,
            &mysql_async::Value::Bytes(b"10000".to_vec()),
            CellKind::Number,
            true,
        );
        assert_eq!(String::from_utf8(b).unwrap(), "10000");
    }

    #[test]
    fn datetime_bytes_are_quoted_text() {
        let mut b = Vec::new();
        mysql_cell(
            &mut b,
            &mysql_async::Value::Bytes(b"2024-06-11 00:00:00".to_vec()),
            CellKind::Text,
            true,
        );
        assert_eq!(String::from_utf8(b).unwrap(), "\"2024-06-11 00:00:00\"");
    }

    #[test]
    fn varbinary_bytes_are_hexed() {
        let mut b = Vec::new();
        mysql_cell(
            &mut b,
            &mysql_async::Value::Bytes(vec![0xab, 0xcd]),
            CellKind::Binary,
            true,
        );
        assert_eq!(String::from_utf8(b).unwrap(), "\"ABCD\"");
    }
}
