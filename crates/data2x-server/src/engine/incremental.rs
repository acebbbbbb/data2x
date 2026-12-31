//! 增量语义：看一张源表长什么样，告诉用户「这张表该用哪种同步方式」。
//!
//! 这里的判断都是**确定性规则**，不依赖大模型：SAP 表的结构套路很强，
//! 有没有年度列 / 日期列 / 主键，基本就能决定该用时间戳增量、窗口增量还是
//! 整表快照。把规则写死的好处是结果可解释、可测试，用户也能看懂为什么。

use crate::meta::ColumnInfo;
use serde::{Deserialize, Serialize};

/// 同步方式建议。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Advice {
    /// `timestamp` 时间戳/窗口增量 · `year_slice` 按年度切片整表 · `full` 整表快照
    pub mode: String,
    /// 用来做增量条件的列（mode=timestamp 时才有）
    pub date_column: Option<String>,
    /// 用来并发切片整表的列（mode=year_slice 时才有）
    pub slice_column: Option<String>,
    /// 建议的读并发
    pub readers: usize,
    /// 直接可粘贴的 WHERE 模板（空表示整表）
    pub where_condition: Option<String>,
    /// 这个模板用到的占位符
    pub params: Vec<String>,
    /// 判断依据，按顺序展示给用户
    pub reasons: Vec<String>,
}

const YEAR_COLS: [&str; 6] = ["GJAHR", "RYEAR", "POPER", "MJAHR", "LFGJA", "GJAHR_V"];

fn is_year_col(name: &str) -> bool {
    YEAR_COLS.iter().any(|c| c.eq_ignore_ascii_case(name))
}

fn is_date_like(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    const EXACT: [&str; 12] = [
        "BUDAT", "ERDAT", "AEDAT", "CPUDT", "FKDAT", "BLDAT", "WADAT", "LFDAT", "PRDAT", "UDATE",
        "ADATUM", "ERSDA",
    ];
    EXACT.contains(&n.as_str())
        || n.ends_with("DAT")
        || n.ends_with("DATE")
        || n.ends_with("_DT")
        || n.ends_with("TIMESTAMP")
        || n.ends_with("DATUM")
}

fn is_charish(c: &ColumnInfo) -> bool {
    let t = c.data_type.to_ascii_uppercase();
    t.contains("CHAR") || t.contains("CLOB") || t.contains("STRING")
}

fn is_datetime(c: &ColumnInfo) -> bool {
    let t = c.data_type.to_ascii_uppercase();
    t.contains("TIMESTAMP") || t == "DATE" || t.starts_with("SECONDDATE")
}

/// 纯规则函数：不查库，方便单测。
///
/// 判定顺序就是用户的决策顺序：
/// 1. 有日期列 → 时间戳/窗口增量（最小代价、最贴合「只同步变化」）；
/// 2. 没有日期列但有年度列 → 每轮整表，但按年度切片并行读（年度不可变，切片稳定）；
/// 3. 都没有 → 整表快照 + 主键分片（只能全量，靠 spool 断点续传兜崩溃）。
pub fn suggest(cols: &[ColumnInfo], pk: &[String], row_count: i64) -> Advice {
    let mut reasons = Vec::new();
    if row_count > 0 {
        reasons.push(format!("源表约 {row_count} 行"));
    }
    if !pk.is_empty() {
        reasons.push(format!("主键 {}", pk.join(",")));
    }

    // 1. 日期列优先：能算「自上次以来」，就只取增量。
    let date_col = cols
        .iter()
        .filter(|c| is_date_like(&c.name))
        .min_by_key(|c| match c.name.to_ascii_uppercase().as_str() {
            // BUDAT/ERDAT 是最常规的业务日期，优先选它们，避免挑到技术字段
            "BUDAT" => 0,
            "ERDAT" => 1,
            "AEDAT" => 2,
            "CPUDT" => 3,
            _ => 4,
        });
    if let Some(c) = date_col {
        let charish = is_charish(c) || is_datetime(c);
        if charish {
            reasons.push(format!(
                "有日期列 {}（{}），可以按时间窗口只同步变化的行",
                c.name, c.data_type
            ));
            let readers = if row_count > 2_000_000 { 4 } else { 2 };
            if row_count > 2_000_000 {
                reasons.push("表较大，建议 4 个并发读".into());
            }
            return Advice {
                mode: "timestamp".into(),
                where_condition: Some(format!("\"{}\" >= :since_date", c.name)),
                params: vec!["since_date".into()],
                date_column: Some(c.name.clone()),
                slice_column: None,
                readers,
                reasons,
            };
        }
    }

    // 2. 没有日期列：看年度列，整表同步 + 按年度切片并行。
    if let Some(c) = cols.iter().find(|c| is_year_col(&c.name)) {
        reasons.push(format!(
            "没有日期列，但有年度列 {}：只能整表同步，按年度切片并行读",
            c.name
        ));
        reasons.push("年度列不可变，切片边界稳定，崩溃后可以只补没跑完的切片".into());
        return Advice {
            mode: "year_slice".into(),
            where_condition: None,
            params: vec!["readers".into()],
            date_column: None,
            slice_column: Some(c.name.clone()),
            readers: 4,
            reasons,
        };
    }

    // 3. 什么都没有：整表快照，靠主键/分片 + spool 断点续传保证可恢复。
    if pk.is_empty() {
        reasons.push("没有日期列也没有主键：只能整表覆盖，且无法按主键校验重复".into());
    } else {
        reasons.push("没有日期列也没有年度列：每轮整表覆盖（有主键则按主键幂等覆盖）".into());
    }
    if row_count > 1_000_000 {
        reasons.push("表超过 100 万行，建议开落盘缓冲（spool）避免中途失败全表重来".into());
    }
    Advice {
        mode: "full".into(),
        where_condition: None,
        params: vec!["readers".into()],
        date_column: None,
        slice_column: None,
        readers: if row_count > 1_000_000 { 4 } else { 1 },
        reasons,
    }
}

/// 连源库读元数据后给建议：表不存在返回 Err，行数取不到就按 0 处理（规则仍然成立）。
///
/// 先按连接类型（`conn.kind`）分支：HANA 源的元数据读取是同步驱动调用，必须放进
/// `spawn_blocking`；MySQL/Doris 源走 MySQL 元数据接口，不再误发 HANA 目录 SQL。
pub async fn analyze(
    state: &crate::state::AppState,
    conn_id: i64,
    schema: &str,
    table: &str,
) -> anyhow::Result<Advice> {
    let cfg = crate::api::connections::load_cfg(&state.db, conn_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.message))?;
    let (cols, pk) = match crate::meta::kind_of(&cfg.kind) {
        crate::meta::Kind::Hana => {
            // 同步 HANA 驱动调用：放到 blocking 池，避免占住 tokio worker。
            let (c, s, t) = (cfg.clone(), schema.to_string(), table.to_string());
            tokio::task::spawn_blocking(move || crate::meta::hana::columns_with_pk(&c, &s, &t))
                .await
                .map_err(|e| anyhow::anyhow!("读取源表元数据任务异常终止：{e}"))??
        }
        _ => {
            let cols = crate::meta::columns(&cfg, schema, table).await?;
            let pk = crate::meta::primary_key(&cfg, schema, table).await?;
            (cols, pk)
        }
    };
    if cols.is_empty() {
        anyhow::bail!("表 {schema}.{table} 不存在或没有列");
    }
    let row_count = crate::meta::count_rows(&cfg, schema, table, None)
        .await
        .unwrap_or(0);
    Ok(suggest(&cols, &pk, row_count))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, t: &str) -> ColumnInfo {
        ColumnInfo {
            name: name.into(),
            data_type: t.into(),
            nullable: true,
            position: 0,
            length: None,
            scale: None,
            key: None,
            comment: None,
        }
    }

    #[test]
    fn date_column_wins() {
        let cols = vec![
            col("MANDT", "NVARCHAR"),
            col("VBELN", "NVARCHAR"),
            col("ERDAT", "NVARCHAR"),
            col("GJAHR", "NVARCHAR"),
        ];
        let a = suggest(&cols, &["MANDT".into(), "VBELN".into()], 1000);
        assert_eq!(a.mode, "timestamp");
        assert_eq!(a.date_column.as_deref(), Some("ERDAT"));
        assert_eq!(
            a.where_condition.as_deref(),
            Some("\"ERDAT\" >= :since_date")
        );
    }

    #[test]
    fn year_column_gives_slicing() {
        let cols = vec![col("MANDT", "NVARCHAR"), col("GJAHR", "NVARCHAR")];
        let a = suggest(&cols, &[], 5_000_000);
        assert_eq!(a.mode, "year_slice");
        assert_eq!(a.slice_column.as_deref(), Some("GJAHR"));
        assert_eq!(a.readers, 4);
        assert!(a.where_condition.is_none());
    }

    #[test]
    fn bare_table_is_full_snapshot() {
        let cols = vec![col("MATNR", "NVARCHAR"), col("MAKTX", "NVARCHAR")];
        let a = suggest(&cols, &["MATNR".into()], 2_000_000);
        assert_eq!(a.mode, "full");
        assert_eq!(a.readers, 4);
        assert!(a.reasons.iter().any(|r| r.contains("spool")));
    }

    #[test]
    fn technical_datetime_column_is_detected() {
        let cols = vec![col("ZUPDTIMESTAMP", "TIMESTAMP")];
        let a = suggest(&cols, &[], 10);
        assert_eq!(a.mode, "timestamp");
    }
}
