use super::tls::{self, TlsKind, TlsMode, TlsSettings};
use super::{ColumnInfo, ConnCfg, TableInfo};
use mysql_async::prelude::*;
use mysql_async::{OptsBuilder, Pool, Row, SslOpts};
use std::borrow::Cow;

/// MySQL/Doris 的字符串字面量内容（元数据查询里的 schema/表名同样可能含反斜杠）。
fn esc(s: &str) -> String {
    crate::sql_literal::mysql_escape(s)
}

/// 由解析后的 [`TlsSettings`] 构造 mysql_async 的 SSL 选项（P2-06）。
///
/// - `verify-full`：校验证书链 + 主机名（自定义 CA 时只信任给定 CA，不再混入系统根）；
/// - `verify-ca`：校验证书链，不校验主机名（显式降级，解析层已打 WARN）；
/// - `require`：只加密，不校验证书链与主机名（显式降级，解析层已打 WARN）；
/// - `disable`：返回 `None`（无 TLS；解析层要求 `DATA2X_TLS_ALLOW_DOWNGRADE=1` 才放行）。
pub(crate) fn ssl_opts_for(settings: &TlsSettings) -> Option<SslOpts> {
    let custom_ca = |mut o: SslOpts| -> SslOpts {
        if let Some(pem) = &settings.ca_pem {
            // 自定义 CA 时只信任它：避免系统根证书集合把非预期 CA 也放进来。
            o = o.with_disable_built_in_roots(true);
            o = o.with_root_certs(vec![pem.clone().into_bytes().into()]);
        }
        o
    };
    match settings.mode {
        TlsMode::Disable => None,
        TlsMode::Require => Some(
            SslOpts::default()
                .with_danger_accept_invalid_certs(true)
                .with_danger_skip_domain_validation(true),
        ),
        TlsMode::VerifyCa => Some(custom_ca(
            SslOpts::default().with_danger_skip_domain_validation(true),
        )),
        TlsMode::VerifyFull => {
            let mut o = custom_ca(SslOpts::default());
            // 期望主机名（默认=连接 host，可用 options.tls_hostname / env 覆盖）同时用于
            // SNI 与证书主机名校验；不覆盖时 mysql_async 默认也用 ip_or_hostname，显式写清。
            o = o.with_danger_tls_hostname_override(Some(Cow::Owned(settings.hostname.clone())));
            Some(o)
        }
    }
}

/// 构造 MySQL/Doris(mysql 协议) 的 `Opts`。TLS 配置非法（如无效 CA、未显式允许的明文）
/// 时返回错误而**不会**静默退回明文/跳过校验；连接实际建立前即 fail-closed。
pub fn opts(cfg: &ConnCfg) -> anyhow::Result<mysql_async::Opts> {
    let settings = tls::resolve(TlsKind::Mysql, &cfg.host, cfg.options.as_deref())?;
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
    if let Some(s) = ssl_opts_for(&settings) {
        b = b.ssl_opts(s);
    }
    tracing::debug!(
        target: "data2x::tls",
        engine = "mysql",
        host = %settings.hostname,
        mode = settings.mode.as_str(),
        encrypted = settings.mode != TlsMode::Disable,
        "MySQL 协议连接 TLS 参数"
    );
    Ok(b.into())
}

pub(crate) async fn conn(cfg: &ConnCfg) -> anyhow::Result<mysql_async::Conn> {
    let pool = Pool::new(opts(cfg)?);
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
    //! P2-06：MySQL 协议 TLS 配置单测。
    //!
    //! 这里断言的是**真正传给 mysql_async 的策略开关**（`SslOpts`）：默认 verify-full 必须
    //! 校验证书链 + 主机名；`require` 是唯一允许两个危险开关同时为 true 的档位；`verify-ca`
    //! 只跳主机名；`disable` 必须显式总开关且结果为 `None`（不升级 TLS）。证书链/主机名的
    //! 最终判定由 mysql_async 内部的 rustls/webpki 在握手时完成；真实 MySQL TLS 握手需要
    //! 服务端（未在单测里起 MySQL 协议 mock），因此"不匹配即拒绝"由这些开关 + 期望主机名
    //! 断言覆盖，见 `verify_full_shows_wrong_hostname_is_not_skipped`。
    use super::{bit_width, ssl_opts_for, type_name};
    use crate::meta::tls::{self, EnvVars, TlsKind, TlsMode};

    const CA_PEM: &str = include_str!("../../tests/fixtures/tls/ca.pem");

    fn ssl(
        host: &str,
        options: Option<&str>,
        env: EnvVars,
        allow_downgrade: bool,
    ) -> (tls::TlsSettings, Option<mysql_async::SslOpts>) {
        let s = tls::resolve_with(TlsKind::Mysql, host, options, &env, allow_downgrade)
            .expect("TLS 配置应可解析");
        let o = ssl_opts_for(&s);
        (s, o)
    }

    #[test]
    fn verify_full_ssl_opts_verify_chain_and_hostname() {
        let host = "mysql.example.test";
        let (s, o) = ssl(host, None, EnvVars::default(), false);
        assert_eq!(s.mode, TlsMode::VerifyFull);
        assert!(s.warnings.is_empty());
        let o = o.expect("默认 verify-full 必须启用 TLS");
        assert!(!o.skip_domain_validation(), "默认必须校验主机名");
        assert!(!o.accept_invalid_certs(), "默认必须校验证书链");
        assert!(!o.disable_built_in_roots(), "未配 CA 时使用系统内置根证书");
        assert!(o.root_certs().is_empty());
        assert_eq!(
            o.tls_hostname_override(),
            Some(host),
            "期望主机名默认=连接 host"
        );
    }

    #[test]
    fn verify_full_custom_ca_disables_builtin_roots_and_pins_the_ca() {
        let host = "mysql.example.test";
        let opts =
            serde_json::json!({ "tls_mode": "verify-full", "tls_ca_pem": CA_PEM }).to_string();
        let (s, o) = ssl(host, Some(&opts), EnvVars::default(), false);
        assert_eq!(s.mode, TlsMode::VerifyFull);
        let o = o.expect("verify-full 必须启用 TLS");
        assert!(
            !o.skip_domain_validation(),
            "自定义 CA 不能顺带跳过主机名校验"
        );
        assert!(!o.accept_invalid_certs());
        assert!(
            o.disable_built_in_roots(),
            "配了自定义 CA 后不应再信任系统根证书"
        );
        assert_eq!(o.root_certs().len(), 1, "只应注入给定的 1 个 CA");
        let dbg = format!("{:?}", o.root_certs()[0]);
        assert!(
            dbg.starts_with("Buf(") && dbg.contains("45, 45, 45, 45, 45"),
            "CA 应以内存 PEM 字节传给驱动（----- 开头），实际: {dbg}"
        );
        assert_eq!(o.tls_hostname_override(), Some(host));
    }

    #[test]
    fn verify_full_shows_wrong_hostname_is_not_skipped() {
        // 证书主机名不匹配时：默认 verify-full 下 skip_domain_validation=false 且期望主机名
        // 明确传给驱动（默认=连接 host；可用 tls_hostname 显式改为证书里的名字）。
        let host = "mysql.example.test";
        let (s, o) = ssl(
            host,
            Some(r#"{"tls_hostname":"db.internal"}"#),
            EnvVars::default(),
            false,
        );
        assert_eq!(s.hostname, "db.internal");
        assert_eq!(s.hostname_source, "connection.options.tls_hostname");
        let o = o.expect("verify-full 必须启用 TLS");
        assert!(
            !o.skip_domain_validation(),
            "主机名不匹配必须被驱动拒绝，不能跳过校验"
        );
        assert!(!o.accept_invalid_certs());
        assert_eq!(o.tls_hostname_override(), Some("db.internal"));
    }

    #[test]
    fn require_opts_encrypt_without_verification_and_warn() {
        let host = "mysql.example.test";
        for (opts, env) in [
            (
                Some(r#"{"tls_mode":"require"}"#.to_string()),
                EnvVars::default(),
            ),
            (
                None,
                EnvVars {
                    mode: Some("require".into()),
                    ..Default::default()
                },
            ),
        ] {
            let (s, o) = ssl(host, opts.as_deref(), env, false);
            assert_eq!(s.mode, TlsMode::Require);
            assert!(
                s.warnings
                    .iter()
                    .any(|w| w.contains("TLS 降级告警") && w.contains("require")),
                "require 必须产生醒目降级告警: {:?}",
                s.warnings
            );
            let o = o.expect("require 仍然要加密");
            assert!(o.skip_domain_validation() && o.accept_invalid_certs());
            assert!(o.root_certs().is_empty());
            let info = s.info();
            assert!(info.encrypted && !info.verify_certificate && !info.verify_hostname);
            assert!(info.downgraded && info.warning.is_some());
        }
    }

    #[test]
    fn verify_ca_opts_skip_hostname_only_and_warn() {
        let host = "mysql.example.test";
        let opts = serde_json::json!({ "tls_mode": "verify-ca", "tls_ca_pem": CA_PEM }).to_string();
        let (s, o) = ssl(host, Some(&opts), EnvVars::default(), false);
        assert_eq!(s.mode, TlsMode::VerifyCa);
        assert!(
            s.warnings
                .iter()
                .any(|w| w.contains("TLS 降级告警") && w.contains("verify-ca")),
            "verify-ca 必须告警不校验主机名: {:?}",
            s.warnings
        );
        let o = o.expect("verify-ca 仍然加密");
        assert!(o.skip_domain_validation(), "verify-ca 只跳过主机名校验");
        assert!(!o.accept_invalid_certs(), "verify-ca 仍必须校验证书链");
        assert!(o.disable_built_in_roots() && o.root_certs().len() == 1);
        let info = s.info();
        assert!(info.encrypted && info.verify_certificate && !info.verify_hostname);
        assert!(info.downgraded);
    }

    #[test]
    fn disable_opts_none_and_refused_unless_explicitly_allowed() {
        let host = "mysql.example.test";
        let opts = r#"{"tls_mode":"disable"}"#;

        let err = tls::resolve_with(TlsKind::Mysql, host, Some(opts), &EnvVars::default(), false)
            .expect_err("未显式允许时 disable 必须被拒绝");
        let msg = format!("{err:#}");
        assert!(
            msg.contains("拒绝以明文连接 MySQL"),
            "错误应明确拒绝: {msg}"
        );
        assert!(
            msg.contains("DATA2X_TLS_ALLOW_DOWNGRADE=1"),
            "应指明显式开关: {msg}"
        );
        assert!(msg.contains("TLS 降级告警"), "告警应醒目: {msg}");
        let env = EnvVars {
            mode: Some("disable".into()),
            ..Default::default()
        };
        assert!(tls::resolve_with(TlsKind::Mysql, host, None, &env, false).is_err());

        let (s, o) = ssl(host, Some(opts), EnvVars::default(), true);
        assert_eq!(s.mode, TlsMode::Disable);
        assert!(
            o.is_none(),
            "disable 不得给驱动传 SslOpts（不能悄悄升级成 TLS）"
        );
        assert!(s
            .warnings
            .iter()
            .any(|w| w.contains("TLS 降级告警") && w.contains("已禁用 TLS")));
        assert!(s.info().downgraded && !s.info().encrypted);
    }

    #[test]
    fn invalid_ca_is_rejected_before_driver_is_invoked() {
        let bad = "-----BEGIN CERTIFICATE-----\nQUJDREVGRw==\n-----END CERTIFICATE-----\n";
        let opts = serde_json::json!({ "tls_ca_pem": bad }).to_string();
        let err = tls::resolve_with(
            TlsKind::Mysql,
            "mysql.example.test",
            Some(&opts),
            &EnvVars::default(),
            false,
        )
        .expect_err("无效 CA 必须导致配置解析失败");
        let msg = format!("{err:#}");
        assert!(msg.contains("CA 证书无效"), "错误应说明 CA 无效: {msg}");
    }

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
