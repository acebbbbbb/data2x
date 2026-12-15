use serde::{Deserialize, Serialize};

pub mod hana;
pub mod mysql;
pub mod tls;

/// SAP 数据所在的 Doris 库名（2026-12-11 由 `warehouses` 改名而来）。
///
/// 默认库名集中在这一处，避免散落在 mv / probe / modeling / health 各模块；
/// 连接里配了 `database` 的地方优先用连接自己的值。下次再改名只改这里。
pub const DEFAULT_DORIS_DB: &str = "SAPDATA";

#[derive(Debug, Clone)]
pub struct ConnCfg {
    pub kind: String,
    pub host: String,
    pub port: u16,
    pub database: Option<String>,
    pub username: String,
    pub password: String,
    pub options: Option<String>,
    /// SEC-04：Doris Stream Load 的传输安全配置（`conn` 表同名列，旧库升级默认 HTTPS + 校验证书）。
    /// `None` 一律按安全默认（https / 校验开）。
    pub doris_scheme: Option<String>,
    pub doris_tls_verify: Option<bool>,
    /// 允许重定向到的 BE 主机/IP（逗号或换行分隔；`host` 默认端口 8040/8041，其它写 `host:port`）。
    pub doris_be_hosts: Option<String>,
    /// 额外的受信 CA 证书 PEM（自签/私有 CA 的 Doris 用），仅在开启校验时生效。
    pub doris_ca_pem: Option<String>,
}

impl ConnCfg {
    pub fn url_hana(&self) -> String {
        // hdbconnect 0.33 只认 hdbsql:// 与 hdbsqls:// 两种 scheme
        format!(
            "hdbsql://{}:{}@{}:{}",
            urlencoding::encode(&self.username),
            urlencoding::encode(&self.password),
            self.host,
            self.port
        )
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TableInfo {
    pub schema: String,
    pub name: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rows: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub position: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub length: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct TestResult {
    pub ok: bool,
    pub server: String,
    pub elapsed_ms: u128,
    pub message: String,
    /// P2-06：本次连接实际生效的 TLS 状态（模式、是否校验证书/主机名、是否降级）。
    /// 配置解析失败（如无效 CA）时无连接可谈，为 `None`，原因在 `message` 里。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tls: Option<tls::TlsInfo>,
}

pub fn esc(s: &str) -> String {
    s.replace('\'', "''")
}

/// Doris Stream Load 走 FE 的 HTTP 端口（默认 query_port - 1000 = 8030）
pub fn doris_http_port(cfg: &ConnCfg) -> u16 {
    if let Some(o) = cfg.options.as_deref() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(o) {
            if let Some(p) = v.get("http_port").and_then(|x| x.as_u64()) {
                return p as u16;
            }
        }
    }
    if cfg.port > 1000 {
        cfg.port - 1000
    } else {
        8030
    }
}

pub fn kind_of(kind: &str) -> Kind {
    match kind.to_ascii_lowercase().as_str() {
        "hana" | "saphana" => Kind::Hana,
        "doris" => Kind::Doris,
        _ => Kind::Mysql,
    }
}

#[derive(PartialEq, Eq, Clone, Copy)]
pub enum Kind {
    Hana,
    Mysql,
    Doris,
}

/// 该类连接对应哪套 TLS 配置（HANA 独立一套；MySQL 与 Doris 的 MySQL 协议端口共用 `DATA2X_MYSQL_TLS_*`）。
pub fn tls_kind_of(cfg: &ConnCfg) -> tls::TlsKind {
    match kind_of(&cfg.kind) {
        Kind::Hana => tls::TlsKind::Hana,
        _ => tls::TlsKind::Mysql,
    }
}

pub async fn test(cfg: &ConnCfg) -> anyhow::Result<TestResult> {
    let t0 = std::time::Instant::now();
    // P2-06：先解析 TLS 配置（默认 verify-full）；无效 CA / 非法模式 / 未显式允许的明文
    // 都在建连之前 fail-closed，不会退化成不校验或明文。
    let tls = tls::resolve(tls_kind_of(cfg), &cfg.host, cfg.options.as_deref())?;
    let info = tls.info();
    // 注意：空密码是合法的（Doris/MySQL root 常常没密码），不做前置拦截，
    // 只在真正失败时由调用方补充提示。
    let server = match kind_of(&cfg.kind) {
        Kind::Hana => {
            tokio::task::spawn_blocking({
                let cfg = cfg.clone();
                move || hana::server_version(&cfg)
            })
            .await??
        }
        _ => mysql::server_version(cfg).await?,
    };
    Ok(TestResult {
        ok: true,
        server,
        elapsed_ms: t0.elapsed().as_millis(),
        message: format!("连接成功（{}）", info.summary()),
        tls: Some(info),
    })
}

pub async fn schemas(cfg: &ConnCfg) -> anyhow::Result<Vec<String>> {
    match kind_of(&cfg.kind) {
        Kind::Hana => {
            let cfg = cfg.clone();
            tokio::task::spawn_blocking(move || hana::schemas(&cfg)).await?
        }
        _ => mysql::schemas(cfg).await,
    }
}

/// 返回 (当前页, 总数)。q 为表名包含匹配（不区分大小写）
pub async fn tables(
    cfg: &ConnCfg,
    schema: &str,
    q: Option<&str>,
    limit: i64,
    offset: i64,
) -> anyhow::Result<(Vec<TableInfo>, i64)> {
    match kind_of(&cfg.kind) {
        Kind::Hana => {
            let (cfg, schema, q) = (cfg.clone(), schema.to_string(), q.map(|s| s.to_string()));
            tokio::task::spawn_blocking(move || {
                hana::tables(&cfg, &schema, q.as_deref(), limit, offset)
            })
            .await?
        }
        _ => mysql::tables(cfg, schema, q, limit, offset).await,
    }
}

/// 目标表是否存在。用 information_schema 查，不做「先试后错」——
/// Doris 的 stream load 对不存在的表会自动建表，试一次就多一张垃圾表。
pub async fn table_exists(cfg: &ConnCfg, schema: &str, table: &str) -> anyhow::Result<bool> {
    let sql = format!(
        "SELECT table_name FROM information_schema.tables \
         WHERE table_schema = '{}' AND table_name = '{}' LIMIT 1",
        esc(schema),
        esc(table)
    );
    match kind_of(&cfg.kind) {
        Kind::Hana => {
            let (c1, q1) = (cfg.clone(), sql);
            let r = tokio::task::spawn_blocking(move || hana::query_rows(&c1, &q1)).await??;
            Ok(!r.is_empty())
        }
        _ => {
            let r = mysql::query_rows(cfg, &sql).await?;
            Ok(!r.is_empty())
        }
    }
}

pub async fn columns(cfg: &ConnCfg, schema: &str, table: &str) -> anyhow::Result<Vec<ColumnInfo>> {
    match kind_of(&cfg.kind) {
        Kind::Hana => {
            let (c1, s1, t1) = (cfg.clone(), schema.to_string(), table.to_string());
            let (cols, _pk) =
                tokio::task::spawn_blocking(move || hana::columns_with_pk(&c1, &s1, &t1)).await??;
            Ok(cols)
        }
        _ => mysql::columns(cfg, schema, table).await,
    }
}

/// 视图 / 存储过程列表（目前只有 HANA 源支持）
pub async fn objects(
    cfg: &ConnCfg,
    schema: &str,
    kind: &str,
    q: Option<&str>,
    limit: i64,
    offset: i64,
) -> anyhow::Result<(Vec<hana::ObjectInfo>, i64)> {
    match kind_of(&cfg.kind) {
        Kind::Hana => {
            let (cfg, schema, kind, q) = (
                cfg.clone(),
                schema.to_string(),
                kind.to_string(),
                q.map(|s| s.to_string()),
            );
            tokio::task::spawn_blocking(move || {
                hana::objects(&cfg, &schema, &kind, q.as_deref(), limit, offset)
            })
            .await?
        }
        _ => anyhow::bail!("只有 HANA 源支持选择视图 / 存储过程"),
    }
}

/// 视图 / 存储过程用到的基础表
pub async fn object_deps(
    cfg: &ConnCfg,
    schema: &str,
    name: &str,
) -> anyhow::Result<(Vec<TableInfo>, Vec<String>)> {
    match kind_of(&cfg.kind) {
        Kind::Hana => {
            let (cfg, schema, name) = (cfg.clone(), schema.to_string(), name.to_string());
            tokio::task::spawn_blocking(move || hana::object_deps(&cfg, &schema, &name)).await?
        }
        _ => anyhow::bail!("只有 HANA 源支持解析视图 / 存储过程用到哪些表"),
    }
}

/// 主键列（生成 Doris 建表语句用）
pub async fn primary_key(cfg: &ConnCfg, schema: &str, table: &str) -> anyhow::Result<Vec<String>> {
    match kind_of(&cfg.kind) {
        Kind::Hana => {
            let (cfg, schema, table) = (cfg.clone(), schema.to_string(), table.to_string());
            tokio::task::spawn_blocking(move || hana::primary_key(&cfg, &schema, &table)).await?
        }
        _ => mysql::primary_key(cfg, schema, table).await,
    }
}

/// 行数统计（可带 WHERE），用于同步后校验
pub async fn count_rows(
    cfg: &ConnCfg,
    schema: &str,
    table: &str,
    filter: Option<&str>,
) -> anyhow::Result<i64> {
    let q = |s: &str| match kind_of(&cfg.kind) {
        Kind::Hana => format!("\"{}\"", s.replace('"', "\"\"")),
        _ => format!("`{}`", s.replace('`', "``")),
    };
    let mut sql = format!("SELECT COUNT(*) FROM {}.{}", q(schema), q(table));
    if let Some(f) = filter.map(str::trim).filter(|f| !f.is_empty()) {
        let f = f
            .strip_prefix("WHERE ")
            .or_else(|| f.strip_prefix("where "))
            .unwrap_or(f);
        sql.push_str(&format!(" WHERE {f}"));
    }
    match kind_of(&cfg.kind) {
        Kind::Hana => {
            let cfg = cfg.clone();
            tokio::task::spawn_blocking(move || hana::scalar_i64(&cfg, &sql)).await?
        }
        _ => mysql::scalar_i64(cfg, &sql).await,
    }
}

/// 标识符加引号（HANA 用双引号，MySQL/Doris 用反引号）
pub fn quote_ident(kind: &str, s: &str) -> String {
    match kind_of(kind) {
        Kind::Hana => format!("\"{}\"", s.replace('"', "\"\"")),
        _ => format!("`{}`", s.replace('`', "``")),
    }
}

/// 拉若干列回来（对账用）。cols 会被当标识符加引号。
pub async fn fetch_rows(
    cfg: &ConnCfg,
    schema: &str,
    table: &str,
    cols: &[String],
    filter: Option<&str>,
    limit: usize,
) -> anyhow::Result<Vec<Vec<String>>> {
    let exprs: Vec<String> = cols.iter().map(|c| quote_ident(&cfg.kind, c)).collect();
    fetch_expr(cfg, schema, table, &exprs, filter, limit).await
}

/// 同上，但列表达式原样拼进去（MIN()/MAX() 这类）
pub async fn fetch_expr(
    cfg: &ConnCfg,
    schema: &str,
    table: &str,
    exprs: &[String],
    filter: Option<&str>,
    limit: usize,
) -> anyhow::Result<Vec<Vec<String>>> {
    if exprs.is_empty() {
        anyhow::bail!("没有要读取的列");
    }
    let head = exprs.join(", ");
    let from = format!(
        "{}.{}",
        quote_ident(&cfg.kind, schema),
        quote_ident(&cfg.kind, table)
    );
    let where_sql = filter
        .map(str::trim)
        .filter(|f| !f.is_empty())
        .map(|f| {
            let f = f
                .strip_prefix("WHERE ")
                .or_else(|| f.strip_prefix("where "))
                .unwrap_or(f);
            format!(" WHERE {f}")
        })
        .unwrap_or_default();
    match kind_of(&cfg.kind) {
        Kind::Hana => {
            // HANA 没有 LIMIT，用 TOP
            let sql = format!("SELECT TOP {limit} {head} FROM {from}{where_sql}");
            let cfg = cfg.clone();
            tokio::task::spawn_blocking(move || hana::query_rows(&cfg, &sql)).await?
        }
        _ => {
            let sql = format!("SELECT {head} FROM {from}{where_sql} LIMIT {limit}");
            mysql::query_rows(cfg, &sql).await
        }
    }
}
