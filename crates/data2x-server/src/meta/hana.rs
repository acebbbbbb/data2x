use super::{esc, ColumnInfo, ConnCfg, TableInfo};
use hdbconnect::{Connection, HdbValue};
use std::collections::HashMap;
use std::ops::{Deref, DerefMut};
use std::sync::{Mutex, OnceLock};

/// 空闲连接上限：每个源库最多留 8 条、全进程最多留 32 条。
///
/// 为什么要池：实测（2026-12-04）单条查询 HANA 侧只要 0.41 s，但并发 4 路时
/// 端到端 1.8 s ≈ 四路之和——瓶颈不是查询，而是**每个请求都重新建连**
/// （hdbconnect 建连要 TCP 握手 + 认证）。大表按切片并发读时连接数要乘以切片数，
/// 每次重新握手会把并发的收益吃掉。
const IDLE_PER_KEY: usize = 8;
const IDLE_TOTAL: usize = 32;

fn idle_pool() -> &'static Mutex<HashMap<String, Vec<Connection>>> {
    static POOL: OnceLock<Mutex<HashMap<String, Vec<Connection>>>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 池子里现在有多少条空闲连接（诊断用；测试/巡检可打点看是否在复用）。
pub fn idle_len() -> usize {
    let g = idle_pool().lock().unwrap_or_else(|e| e.into_inner());
    g.values().map(|v| v.len()).sum()
}

fn connect_fresh(cfg: &ConnCfg) -> anyhow::Result<Connection> {
    let url = cfg.url_hana();
    let conn = Connection::new(url.as_str())?;
    // 一次 fetch 拉多少行。默认 10_000；大表全表同步时调大能少几个来回。
    let fs = std::env::var("DATA2X_FETCH_SIZE")
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .unwrap_or(10_000)
        .clamp(100, 1_000_000);
    let _ = conn.set_fetch_size(fs);
    Ok(conn)
}

/// 借一条连接；Drop 时自动还回池子（除非调用过 [`PooledConn::discard`]）。
///
/// 从池子里拿到的连接先探活（`SELECT 1 FROM DUMMY`）：hdbconnect 没有暴露
/// 「这条连接是否还活着」的查询接口，而网络闪断/HANA 重启都会留下一条
/// 表面正常、其实已经断掉的连接。探活一次约 1 ms，比握手（几百毫秒）便宜；
/// 真要压测可以 `DATA2X_POOL_PROBE=0` 关掉。
pub(crate) fn connect(cfg: &ConnCfg) -> anyhow::Result<PooledConn> {
    let key = cfg.url_hana();
    let probe = std::env::var("DATA2X_POOL_PROBE")
        .map(|v| v.trim() != "0")
        .unwrap_or(true);
    // 最多试两次：池子里那条是坏的，丢掉后新建一条。
    for _ in 0..2 {
        let reused = {
            let mut g = idle_pool().lock().unwrap_or_else(|e| e.into_inner());
            g.get_mut(&key).and_then(|v| v.pop())
        };
        let conn = match reused {
            Some(mut c) => {
                if probe && !healthy(&mut c) {
                    tracing::debug!("池中的 HANA 连接已失效，丢弃后重建");
                    continue;
                }
                c
            }
            None => connect_fresh(cfg)?,
        };
        return Ok(PooledConn {
            key,
            conn: Some(conn),
            reuse: true,
        });
    }
    // 两次都是坏连接（说明握手后立刻断开），最后再直连一次，失败就如实报错。
    let conn = connect_fresh(cfg)?;
    Ok(PooledConn {
        key,
        conn: Some(conn),
        reuse: true,
    })
}

/// 探活：把结果集读完，避免留下一个「有未读结果」的连接。
fn healthy(c: &mut Connection) -> bool {
    match c.query("SELECT 1 FROM DUMMY") {
        Ok(mut rs) => loop {
            match rs.next_row() {
                Ok(Some(_)) => {}
                Ok(None) => return true,
                Err(_) => return false,
            }
        },
        Err(_) => false,
    }
}

/// 一条从池子里借来的 HANA 连接。
///
/// `discard()` 用于「这条连接已经不可信」的场合（查询报错、网络中断）：
/// 坏连接绝不能还回池子，否则下一次借用会立刻在同一条坏连接上失败。
pub(crate) struct PooledConn {
    key: String,
    conn: Option<Connection>,
    reuse: bool,
}

impl PooledConn {
    /// 丢掉底层连接（不还池）。之后不能再解引用，否则 panic —— 这是有意的：
    /// 拿坏连接继续用，只会把一个真实的网络错误掩盖成下一次的「莫名其妙失败」。
    pub fn discard(&mut self) {
        self.reuse = false;
        self.conn = None;
    }

    fn raw(&self) -> &Connection {
        self.conn
            .as_ref()
            .expect("PooledConn 已被 discard，不能再使用")
    }
    fn raw_mut(&mut self) -> &mut Connection {
        self.conn
            .as_mut()
            .expect("PooledConn 已被 discard，不能再使用")
    }
}

impl Deref for PooledConn {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.raw()
    }
}

impl DerefMut for PooledConn {
    fn deref_mut(&mut self) -> &mut Connection {
        self.raw_mut()
    }
}

impl Drop for PooledConn {
    fn drop(&mut self) {
        let Some(conn) = self.conn.take() else { return };
        if !self.reuse {
            return;
        }
        let mut g = idle_pool().lock().unwrap_or_else(|e| e.into_inner());
        // 全局上限：超过就只保留一份，其余直接关掉（连接是稀缺资源，不能无限攥着）。
        let total: usize = g.values().map(|v| v.len()).sum();
        if total >= IDLE_TOTAL {
            return;
        }
        let slot = g.entry(self.key.clone()).or_default();
        if slot.len() < IDLE_PER_KEY {
            slot.push(conn);
        }
    }
}

/// 找出适合做并发切片的「年份类」列，并列出它的所有取值。
///
/// 为什么用年份列而不是主键区间：SAP 大表（BSEG / ACDOCA / MATDOC）在 HANA 上
/// 就是按 GJAHR 这类年份分区的，按年份切片等于让每个 reader 只扫自己的分区；
/// 而按主键做区间，HANA 还得自己去找边界，收益不确定。
///
/// 返回值 `None` 表示这张表不适合切片（没有年份列、或取值太多/太少）。
/// 一个并发切片的谓词：`label` 只用于日志，`predicate` 会拼进源库 SQL。
pub struct SliceItem {
    pub label: String,
    pub predicate: String,
}

/// 一张表的并发切片方案。`label` 是切分依据的可读描述（如 `GJAHR` 或 `SUBSTR(BUDAT,1,4)`）。
pub struct SlicePlan {
    pub label: String,
    pub items: Vec<SliceItem>,
}

/// 给大表挑一个「能把全表切成 2~12 段」的列，用作并发读的切分键。
///
/// 为什么按「年」切：SAP 的事实表（BSEG/ACDOCA/MATDOC/VBAK…）本来就按年度组织，
/// 源库分区也大概率按年度，每段基本命中一个分区，比按主键取模更省 IO。
/// 优先用年度列（GJAHR 一类，整列就是键），没有就退而用日期列的前 4 位。
pub fn slice_plan(cfg: &ConnCfg, schema: &str, table: &str) -> anyhow::Result<Option<SlicePlan>> {
    let cols = columns(cfg, schema, table)?;

    // 1. 年度列：谓词最简单，源库索引也最可能直接命中。
    for cand in ["GJAHR", "RYEAR", "POPER", "MJAHR", "LFGJA", "GJAHR_V"] {
        let Some(c) = cols.iter().find(|c| c.name.eq_ignore_ascii_case(cand)) else {
            continue;
        };
        let q = format!(
            "SELECT DISTINCT {} FROM {}.{} WHERE {} IS NOT NULL ORDER BY 1",
            ident(&c.name),
            ident(schema),
            ident(table),
            ident(&c.name)
        );
        let Some(vals) = distinct_vals(cfg, &q)? else {
            continue;
        };
        if vals.len() < 2 || vals.len() > 12 {
            continue;
        }
        let items = vals
            .into_iter()
            .map(|v| SliceItem {
                label: format!("{}={}", c.name, v),
                predicate: format!("{}='{}'", ident(&c.name), esc_str(&v)),
            })
            .collect();
        return Ok(Some(SlicePlan {
            label: c.name.clone(),
            items,
        }));
    }

    // 2. 日期列：SAP 的 DATS 在 HANA 里是 8 位字符串（YYYYMMDD），取前 4 位就是年。
    //    只对字符类型这么做；真正的 DATE/TIMESTAMP 用 YEAR()。
    for c in cols.iter() {
        if !date_like(&c.name) {
            continue;
        }
        let dt = c.data_type.to_ascii_uppercase();
        let charish = dt.contains("CHAR") || dt.contains("CLOB") || dt.contains("STRING");
        let (expr, expr_label) = if charish {
            (
                format!("SUBSTR({},1,4)", ident(&c.name)),
                format!("SUBSTR({},1,4)", c.name),
            )
        } else if dt.contains("DATE") || dt.contains("TIMESTAMP") {
            (
                format!("TO_VARCHAR(YEAR({}))", ident(&c.name)),
                format!("YEAR({})", c.name),
            )
        } else {
            continue;
        };
        let q = format!(
            "SELECT DISTINCT {} FROM {}.{} WHERE {} IS NOT NULL ORDER BY 1",
            expr,
            ident(schema),
            ident(table),
            ident(&c.name)
        );
        let Some(vals) = distinct_vals(cfg, &q)? else {
            continue;
        };
        // 只认 4 位数字（年份）；混进 '0000' 之类脏值就跳过这一列。
        let vals: Vec<String> = vals
            .into_iter()
            .filter(|v| v.len() == 4 && v.chars().all(|ch| ch.is_ascii_digit()))
            .collect();
        if vals.len() < 2 || vals.len() > 12 {
            continue;
        }
        // 切片谓词必须「可走索引」：`SUBSTR("ERDAT",1,4)='2021'` 会让 HANA 对每个分片
        // 都整体扫一遍表（实测 LIPS 6 个分片等于扫 6 遍，8M 行跑了 30 分钟）。
        // 改成对原列的范围比较，HANA 才能按年份分区/索引裁剪。
        let items = vals
            .into_iter()
            .map(|v| {
                let next = format!("{:04}", v.parse::<i32>().unwrap_or(0) + 1);
                let predicate = if charish {
                    format!(
                        "{c} >= '{}0101' AND {c} < '{}0101'",
                        esc_str(&v),
                        esc_str(&next),
                        c = ident(&c.name)
                    )
                } else {
                    format!(
                        "{c} >= '{}-01-01' AND {c} < '{}-01-01'",
                        esc_str(&v),
                        esc_str(&next),
                        c = ident(&c.name)
                    )
                };
                SliceItem {
                    label: format!("{}={}", expr_label, v),
                    predicate,
                }
            })
            .collect();
        return Ok(Some(SlicePlan {
            label: expr_label,
            items,
        }));
    }
    Ok(None)
}

/// 取一列不同值；查询失败（权限/函数不支持）返回 None，让调用方换下一列，
/// 而不是把整张表的同步拖失败。
fn distinct_vals(cfg: &ConnCfg, q: &str) -> anyhow::Result<Option<Vec<String>>> {
    let rows = match query_rows(cfg, q) {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!("取切分列取值失败，换下一列：{e:#}");
            return Ok(None);
        }
    };
    Ok(Some(
        rows.into_iter()
            .filter_map(|r| r.into_iter().next())
            .filter(|v| !v.trim().is_empty())
            .collect(),
    ))
}

/// 这些字段名按「日期」处理：SAP 里 DAT/DAY 结尾的多是日期列。
fn date_like(name: &str) -> bool {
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

fn esc_str(v: &str) -> String {
    v.replace('\'', "''")
}

fn ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

/// hdbconnect 的 Display 只有一句 "Database server responded with an error"，
/// 真正的 SQL 报错在 Debug 里，这里统一转成可读错误。
fn err(e: hdbconnect::HdbError) -> anyhow::Error {
    let d = format!("{e:?}");
    let brief = d
        .lines()
        .find(|l| l.contains("SAP DBTech") || l.contains("error") || l.contains("msg"))
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| d.chars().take(300).collect());
    anyhow::anyhow!("{brief}")
}

type It = std::vec::IntoIter<HdbValue<'static>>;

fn conv<T: serde::de::DeserializeOwned>(it: &mut It) -> Option<T> {
    let v = it.next()?;
    v.try_into::<Option<T>>().ok().flatten()
}

fn collect(row: hdbconnect::Row) -> It {
    row.collect::<Vec<HdbValue<'static>>>().into_iter()
}

/// 取任意查询的字符串结果（对账用）。NULL 返回空串，
/// 二进制/字符串统一走 UTF-8 lossy，其余类型用 Display。
pub fn query_rows(cfg: &ConnCfg, sql: &str) -> anyhow::Result<Vec<Vec<String>>> {
    let conn = connect(cfg)?;
    let mut rs = conn.query(sql).map_err(err)?;
    let mut out: Vec<Vec<String>> = Vec::new();
    while let Some(row) = rs.next_row().map_err(err)? {
        let mut cells = Vec::new();
        for v in row {
            cells.push(match v {
                HdbValue::NULL => String::new(),
                HdbValue::STRING(s) => s,
                HdbValue::DBSTRING(b) => crate::engine::source::hana_text(&b),
                HdbValue::BINARY(b) => crate::engine::source::hex_upper(&b),
                other => other.to_string(),
            });
        }
        out.push(cells);
    }
    Ok(out)
}

pub fn server_version(cfg: &ConnCfg) -> anyhow::Result<String> {
    let conn = connect(cfg)?;
    let mut rs = conn
        .query("SELECT VERSION FROM SYS.M_DATABASE")
        .map_err(err)?;
    let mut version = String::from("HANA");
    if let Some(row) = rs.next_row().map_err(err)? {
        let mut it = collect(row);
        version = conv::<String>(&mut it).unwrap_or(version);
    }
    Ok(version)
}

pub fn schemas(cfg: &ConnCfg) -> anyhow::Result<Vec<String>> {
    let conn = connect(cfg)?;
    let mut out = Vec::new();
    for row in conn
        .query("SELECT SCHEMA_NAME FROM SYS.SCHEMAS ORDER BY SCHEMA_NAME")
        .map_err(err)?
    {
        let mut it = collect(row.map_err(err)?);
        if let Some(s) = conv::<String>(&mut it) {
            out.push(s);
        }
    }
    Ok(out)
}

/// SYS.TABLES 只有 TABLE_TYPE（ROW/COLUMN），行数在监控视图 SYS.M_TABLES 里。
/// M_TABLES 整体扫一遍要 5 秒，所以只对当前页（≤200 张）按表名点查。
fn fill_record_counts(conn: &Connection, schema: &str, out: &mut [TableInfo]) {
    if out.is_empty() {
        return;
    }
    let names = out
        .iter()
        .take(200)
        .map(|t| format!("'{}'", esc(&t.name)))
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT TABLE_NAME, RECORD_COUNT FROM SYS.M_TABLES \
         WHERE SCHEMA_NAME = '{}' AND TABLE_NAME IN ({})",
        esc(schema),
        names
    );
    let mut counts = std::collections::HashMap::new();
    if let Ok(rs) = conn.query(sql) {
        for row in rs {
            let Ok(row) = row else { continue };
            let mut it = collect(row);
            let name: String = conv::<String>(&mut it).unwrap_or_default();
            let n: Option<i64> = conv::<i64>(&mut it);
            if name.is_empty() {
                continue;
            }
            // M_TABLES 里 -1 表示统计信息没收集，别当成行数
            counts.insert(name, n.filter(|v| *v >= 0));
        }
    }
    for t in out.iter_mut() {
        if let Some(n) = counts.remove(&t.name) {
            t.rows = n;
        }
    }
}

pub fn tables(
    cfg: &ConnCfg,
    schema: &str,
    q: Option<&str>,
    limit: i64,
    offset: i64,
) -> anyhow::Result<(Vec<TableInfo>, i64)> {
    let conn = connect(cfg)?;
    let filter = match q.map(str::trim).filter(|s| !s.is_empty()) {
        Some(k) => format!(
            " AND UPPER(t.TABLE_NAME) LIKE UPPER('%{}%')",
            esc(&k.replace('\'', ""))
        ),
        None => String::new(),
    };
    let total_sql = format!(
        "SELECT COUNT(*) FROM SYS.TABLES t WHERE t.SCHEMA_NAME = '{}'{}",
        esc(schema),
        filter
    );
    let total = scalar_i64_conn(&conn, &total_sql).unwrap_or(0);

    let sql = format!(
        // 不在这里 JOIN SYS.M_TABLES：这个监控视图整 schema 扫一遍要 5 秒，
        // 先把当前页的表名查出来，再按名字点查行数（几毫秒）。
        "SELECT t.TABLE_NAME, t.TABLE_TYPE, t.COMMENTS \
         FROM SYS.TABLES t \
         WHERE t.SCHEMA_NAME = '{}'{} ORDER BY t.TABLE_NAME LIMIT {} OFFSET {}",
        esc(schema),
        filter,
        limit.max(1),
        offset.max(0)
    );
    let mut out = Vec::new();
    for row in conn.query(sql).map_err(err)? {
        let mut it = collect(row.map_err(err)?);
        let name: String = conv::<String>(&mut it).unwrap_or_default();
        if name.is_empty() {
            continue;
        }
        let kind: String = conv::<String>(&mut it).unwrap_or_else(|| "TABLE".into());
        let comment: Option<String> = conv::<String>(&mut it);
        out.push(TableInfo {
            schema: schema.to_string(),
            name,
            kind,
            rows: None,
            comment,
        });
    }
    fill_record_counts(&conn, schema, &mut out);
    Ok((out, total))
}

fn scalar_i64_conn(conn: &Connection, sql: &str) -> anyhow::Result<i64> {
    let mut rs = conn.query(sql).map_err(err)?;
    if let Some(row) = rs.next_row().map_err(err)? {
        let mut it = collect(row);
        return Ok(conv::<i64>(&mut it).unwrap_or(0));
    }
    Ok(0)
}

/// SAP 表在 HANA 上通常没有声明式主键，而是形如 `T001W~0` 的唯一索引，
/// 所以按 SYS.INDEXES.CONSTRAINT = 'PRIMARY KEY' 取。
pub fn primary_key(cfg: &ConnCfg, schema: &str, table: &str) -> anyhow::Result<Vec<String>> {
    let conn = connect(cfg)?;
    let sql = format!(
        // ic 侧必须一并带上 TABLE_NAME：只按 INDEX_NAME 关联会让 HANA 去扫整张
        // SYS.INDEX_COLUMNS（实测 1.1 秒 → 60 毫秒）
        "SELECT ic.COLUMN_NAME FROM SYS.INDEXES i \
         JOIN SYS.INDEX_COLUMNS ic ON ic.SCHEMA_NAME = i.SCHEMA_NAME \
              AND ic.TABLE_NAME = i.TABLE_NAME AND ic.INDEX_NAME = i.INDEX_NAME \
         WHERE i.\"CONSTRAINT\" = 'PRIMARY KEY' AND i.SCHEMA_NAME = '{}' AND i.TABLE_NAME = '{}' \
         ORDER BY ic.POSITION",
        esc(schema),
        esc(table)
    );
    let mut out = Vec::new();
    for row in conn.query(sql).map_err(err)? {
        let mut it = collect(row.map_err(err)?);
        if let Some(c) = conv::<String>(&mut it) {
            out.push(c);
        }
    }
    Ok(out)
}

/// 执行一条返回单个整数的 SQL（行数校验用）
pub fn scalar_i64(cfg: &ConnCfg, sql: &str) -> anyhow::Result<i64> {
    let conn = connect(cfg)?;
    let mut rs = conn.query(sql).map_err(err)?;
    if let Some(row) = rs.next_row().map_err(err)? {
        let mut it = collect(row);
        return Ok(conv::<i64>(&mut it).unwrap_or(0));
    }
    Ok(0)
}

/// 列 + 主键一次取完（共用一条连接，少一次 TLS 握手）
pub fn columns_with_pk(
    cfg: &ConnCfg,
    schema: &str,
    table: &str,
) -> anyhow::Result<(Vec<ColumnInfo>, Vec<String>)> {
    let pk = primary_key(cfg, schema, table).unwrap_or_default();
    let mut cols = columns(cfg, schema, table)?;
    for c in cols.iter_mut() {
        if pk.iter().any(|k| k == &c.name) {
            c.key = Some(true);
        }
    }
    Ok((cols, pk))
}

pub fn columns(cfg: &ConnCfg, schema: &str, table: &str) -> anyhow::Result<Vec<ColumnInfo>> {
    let t0 = std::time::Instant::now();
    // 源表写成「(SELECT …) AS B_VIEW」这种派生表时（管道任务用它做跨表 join），
    // SYS.TABLE_COLUMNS 里当然没有它。此时退回 `SELECT * FROM (<子查询>) WHERE 1=0`
    // 读结果集元数据——HANA 不执行取数（条件是恒假），列名/类型/长度都能拿到。
    // 主键拿不到（派生表没有约束），调用方本来就有 unwrap_or_default 兜着。
    let derived = table.trim_start().starts_with('(');
    let conn = connect(cfg)?;
    let t1 = std::time::Instant::now();
    if derived {
        let sql = format!(
            "SELECT * FROM (SELECT * FROM {} ) AS \"_D2X_META\" WHERE 1 = 0",
            table.trim()
        );
        // 让 HANA 返回一行「零列」也行不通，索性取一条真结果：条件恒假 → 不返回行，
        // 但 HdbResponse 的元数据还在。用 query() 拿到结果集后读 Row::metadata()。
        let rs = conn.query(sql).map_err(err)?;
        let mut out = Vec::new();
        // 空结果集也带元数据：hdbconnect 的 ResultSetMetadata deref 到 Vec<FieldMetadata>
        let md: Vec<hdbconnect::FieldMetadata> = rs.metadata().iter().cloned().collect();
        for (i, f) in md.iter().enumerate() {
            let precision = f.precision();
            out.push(ColumnInfo {
                name: f.displayname().to_string(),
                data_type: format!("{:?}", f.type_id()).to_uppercase(),
                nullable: f.is_nullable(),
                length: if precision > 0 {
                    Some(precision as i64)
                } else {
                    None
                },
                scale: Some(f.scale() as i64),
                position: (i + 1) as i32,
                key: None,
                comment: None,
            });
        }
        tracing::debug!(
            "派生表元数据 {} 列，{:.0}ms",
            out.len(),
            t0.elapsed().as_secs_f64() * 1000.0
        );
        return Ok(out);
    }
    // COMMENTS 在 SYS.TABLE_COLUMNS 里是 NVARCHAR(5000)，HANA 会按 LOB 逐行取，
    // 一张 328 列的表能拖到 1 秒以上；截断成 NVARCHAR(200) 后走普通字符串。
    let sql = format!(
        "SELECT COLUMN_NAME, DATA_TYPE_NAME, IS_NULLABLE, \"LENGTH\", SCALE, POSITION, \
         CAST(COMMENTS AS NVARCHAR(200)) \
         FROM SYS.TABLE_COLUMNS WHERE SCHEMA_NAME = '{}' AND TABLE_NAME = '{}' ORDER BY POSITION",
        esc(schema),
        esc(table)
    );
    let mut out = Vec::new();
    for row in conn.query(sql).map_err(err)? {
        let mut it = collect(row.map_err(err)?);
        let name: String = conv::<String>(&mut it).unwrap_or_default();
        let data_type: String = conv::<String>(&mut it).unwrap_or_default();
        let nullable: bool = conv::<String>(&mut it).map(|v| v == "TRUE").unwrap_or(true);
        let length: Option<i32> = conv::<i32>(&mut it);
        let scale: Option<i32> = conv::<i32>(&mut it);
        let position: i32 = conv::<i32>(&mut it).unwrap_or(0);
        let comment: Option<String> = conv::<String>(&mut it);
        out.push(ColumnInfo {
            name,
            data_type,
            nullable,
            length: length.map(|v| v as i64),
            scale: scale.map(|v| v as i64),
            position,
            key: None,
            comment,
        });
    }
    if std::env::var_os("DATA2X_META_DEBUG").is_some() {
        eprintln!(
            "[meta] columns {}.{}: connect {}ms, 其余 {}ms, {} 列",
            schema,
            table,
            (t1 - t0).as_millis(),
            (std::time::Instant::now() - t1).as_millis(),
            out.len()
        );
    }
    Ok(out)
}

// ---------- 视图 / 存储过程：列表 + 依赖解析 ----------

#[derive(Debug, Clone, serde::Serialize)]
pub struct ObjectInfo {
    pub schema: String,
    pub name: String,
    /// view / procedure
    pub kind: String,
    /// HANA 自己报的类型（ROW / COLUMN / SQLSCRIPT2 ...）
    pub object_type: String,
    pub valid: bool,
}

/// 列出一个 schema 里的视图或存储过程（分页 + 名字包含匹配）
pub fn objects(
    cfg: &ConnCfg,
    schema: &str,
    kind: &str,
    q: Option<&str>,
    limit: i64,
    offset: i64,
) -> anyhow::Result<(Vec<ObjectInfo>, i64)> {
    let conn = connect(cfg)?;
    let is_proc = matches!(kind, "procedure" | "proc" | "sp");
    let (table, name_col, type_col) = if is_proc {
        ("SYS.PROCEDURES", "PROCEDURE_NAME", "PROCEDURE_TYPE")
    } else {
        ("SYS.VIEWS", "VIEW_NAME", "VIEW_TYPE")
    };
    let like = q.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let filter = match like {
        Some(v) => format!(" AND {name_col} LIKE '%{}%'", esc(&v.to_uppercase())),
        None => String::new(),
    };
    let total = scalar_i64_conn(
        &conn,
        &format!(
            "SELECT COUNT(*) FROM {table} WHERE SCHEMA_NAME = '{}'{filter}",
            esc(schema)
        ),
    )
    .unwrap_or(0);

    let sql = format!(
        "SELECT {name_col}, {type_col}, IS_VALID FROM {table} \
         WHERE SCHEMA_NAME = '{}'{filter} ORDER BY {name_col} LIMIT {limit} OFFSET {offset}",
        esc(schema)
    );
    let mut out = Vec::new();
    for row in conn.query(sql.as_str()).map_err(err)? {
        let mut it = collect(row.map_err(err)?);
        let name: String = conv::<String>(&mut it).unwrap_or_default();
        if name.is_empty() {
            continue;
        }
        let object_type: String = conv::<String>(&mut it).unwrap_or_default();
        let valid: bool = conv::<String>(&mut it).map(|v| v == "TRUE").unwrap_or(true);
        out.push(ObjectInfo {
            schema: schema.to_string(),
            name,
            kind: if is_proc { "procedure" } else { "view" }.to_string(),
            object_type,
            valid,
        });
    }
    Ok((out, total))
}

/// 内部产物（AMDP 临时表类型、列视图包装、ABAP 生成物）不是真正的业务表，直接跳过
fn real_object(name: &str) -> bool {
    !name.is_empty()
        && !name.contains("=>")
        && !name.contains('#')
        && !name.contains("::")
        && !name.contains('\\')
}

/// 解析一个视图/存储过程用到的基础表：沿 SYS.OBJECT_DEPENDENCIES 逐层展开，
/// 直到只剩 TABLE。返回 (基础表, 没有记录依赖的对象名)。
///
/// 每次展开要扫一遍依赖表（82 万行，单次约 0.5 秒），所以结果缓存 10 分钟：
/// 反复点开同一个视图不用重算。
pub fn object_deps(
    cfg: &ConnCfg,
    schema: &str,
    name: &str,
) -> anyhow::Result<(Vec<TableInfo>, Vec<String>)> {
    use std::sync::{Mutex, OnceLock};
    struct Entry {
        t: std::time::Instant,
        items: Vec<TableInfo>,
        unresolved: Vec<String>,
    }
    static CACHE: OnceLock<Mutex<std::collections::HashMap<String, Entry>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    let key = format!("{}|{schema}|{name}", cfg.host);
    if let Ok(c) = cache.lock() {
        if let Some(e) = c.get(&key) {
            if e.t.elapsed() < std::time::Duration::from_secs(600) {
                return Ok((e.items.clone(), e.unresolved.clone()));
            }
        }
    }
    let out = object_deps_uncached(cfg, schema, name)?;
    if let Ok(mut c) = cache.lock() {
        if c.len() > 500 {
            c.clear();
        }
        c.insert(
            key,
            Entry {
                t: std::time::Instant::now(),
                items: out.0.clone(),
                unresolved: out.1.clone(),
            },
        );
    }
    Ok(out)
}

fn object_deps_uncached(
    cfg: &ConnCfg,
    schema: &str,
    name: &str,
) -> anyhow::Result<(Vec<TableInfo>, Vec<String>)> {
    let conn = connect(cfg)?;
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    seen.insert(name.to_string());
    let mut level: Vec<String> = vec![name.to_string()];
    let mut found_tables: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut unresolved: Vec<String> = Vec::new();

    for _depth in 0..4 {
        if level.is_empty() {
            break;
        }
        // 一次查一层：DEPENDENT_OBJECT_NAME IN (...)
        let list = level
            .iter()
            .map(|n| format!("'{}'", esc(n)))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT DEPENDENT_OBJECT_NAME, BASE_SCHEMA_NAME, BASE_OBJECT_NAME, BASE_OBJECT_TYPE \
             FROM SYS.OBJECT_DEPENDENCIES \
             WHERE DEPENDENT_SCHEMA_NAME = '{}' AND DEPENDENT_OBJECT_NAME IN ({list})",
            esc(schema)
        );
        let mut hit: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut next: Vec<String> = Vec::new();
        for row in conn.query(sql.as_str()).map_err(err)? {
            let mut it = collect(row.map_err(err)?);
            let dep: String = conv::<String>(&mut it).unwrap_or_default();
            let base_schema: String = conv::<String>(&mut it).unwrap_or_default();
            let base_name: String = conv::<String>(&mut it).unwrap_or_default();
            let base_type: String = conv::<String>(&mut it).unwrap_or_default();
            hit.insert(dep);
            if !real_object(&base_name) {
                continue;
            }
            let t = base_type.to_ascii_uppercase();
            if t.starts_with("TABLE") {
                found_tables.insert(format!("{base_schema}\u{1}{base_name}"));
            } else if t.contains("VIEW") && seen.insert(base_name.clone()) {
                next.push(base_name);
            }
        }
        for n in &level {
            if n != name && !hit.contains(n) {
                unresolved.push(n.clone());
            }
        }
        level = next;
    }

    let mut out: Vec<TableInfo> = found_tables
        .into_iter()
        .map(|k| {
            let mut parts = k.splitn(2, '\u{1}');
            let s = parts.next().unwrap_or_default().to_string();
            let n = parts.next().unwrap_or_default().to_string();
            TableInfo {
                schema: s,
                name: n,
                kind: "TABLE".into(),
                rows: None,
                comment: None,
            }
        })
        .collect();
    // 行数：只补同一个 schema 的（跨 schema 的情况少见）
    let mut same: Vec<TableInfo> = out
        .iter()
        .filter(|t| t.schema.eq_ignore_ascii_case(schema))
        .cloned()
        .collect();
    fill_record_counts(&conn, schema, &mut same);
    let row_map: std::collections::HashMap<String, Option<i64>> =
        same.into_iter().map(|t| (t.name, t.rows)).collect();
    for t in out.iter_mut() {
        if t.schema.eq_ignore_ascii_case(schema) {
            t.rows = row_map.get(&t.name).copied().flatten();
        }
    }
    unresolved.sort();
    unresolved.dedup();
    Ok((out, unresolved))
}
