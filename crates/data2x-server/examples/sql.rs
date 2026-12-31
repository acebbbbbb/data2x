//! 运维小工具：对着 MySQL/Doris 执行若干条 SQL（测试造数用，不参与发布）。
//!
//! 用法：
//!   cargo run --release --offline --example sql -- --env-dsn "CREATE TABLE ..." "INSERT ..."
//!   cargo run --release --offline --example sql -- "mysql://<user>:<password>@<host>:<port>/<db>" "SELECT 1"
//!
//! 推荐用 `--env-dsn` 从环境变量 `DATA2X_SQL_DSN` 读取连接串（避免口令出现在 argv）。
//! 源码**不内置任何默认地址或默认账号**：未提供连接串时只打印用法并以退出码 2 结束。
//! 多条语句逐个执行，遇错即停并打印服务端的原始报错。

use mysql_async::prelude::*;

/// 连接串环境变量名。不设置时示例不会连接任何默认地址。
const DSN_ENV: &str = "DATA2X_SQL_DSN";

fn usage() -> ! {
    eprintln!(
        "用法:\n  \
         {DSN_ENV}='mysql://<user>:<password>@<host>:<port>/<db>' cargo run --example sql -- --env-dsn <sql>...\n  \
         cargo run --example sql -- <mysql-url> <sql>...\n\
         说明: 推荐通过环境变量 {DSN_ENV} 传连接串（口令不出现在 argv）；未提供连接串时不会连接任何默认地址。"
    );
    std::process::exit(2);
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let first = args.next();
    let url = match first.as_deref() {
        None | Some("-h") | Some("--help") => usage(),
        Some("--env-dsn") => match std::env::var(DSN_ENV).ok().filter(|v| !v.trim().is_empty()) {
            Some(v) => v,
            None => {
                eprintln!("[错误] --env-dsn 需要设置环境变量 {DSN_ENV}");
                usage();
            }
        },
        Some(u) if u.starts_with("--") => usage(),
        Some(u) => u.to_string(),
    };
    let stmts: Vec<String> = args.collect();
    if stmts.is_empty() {
        usage();
    }
    let opts = mysql_async::Opts::from_url(&url)?;
    let pool = mysql_async::Pool::new(opts);
    let mut conn = pool.get_conn().await?;
    for (i, s) in stmts.iter().enumerate() {
        let t0 = std::time::Instant::now();
        match conn.query_iter(s.as_str()).await {
            Ok(mut r) => {
                let rows: Vec<mysql_async::Row> = r.collect().await.unwrap_or_default();
                println!(
                    "[{}] ok {}ms  行数={}  {}",
                    i + 1,
                    t0.elapsed().as_millis(),
                    rows.len(),
                    brief(s)
                );
                for row in rows.iter().take(20) {
                    let cells: Vec<String> = (0..row.columns_ref().len())
                        .map(|c| match row.as_ref(c) {
                            Some(mysql_async::Value::NULL) | None => "NULL".to_string(),
                            Some(v) => crate::fmt(v),
                        })
                        .collect();
                    println!("      {}", cells.join(" | "));
                }
            }
            Err(e) => {
                println!(
                    "[{}] FAIL {}ms  {}",
                    i + 1,
                    t0.elapsed().as_millis(),
                    brief(s)
                );
                println!("    {e}");
                drop(conn);
                pool.disconnect().await.ok();
                std::process::exit(1);
            }
        }
    }
    drop(conn);
    pool.disconnect().await.ok();
    Ok(())
}

fn brief(s: &str) -> String {
    let one = s.split_whitespace().collect::<Vec<_>>().join(" ");
    one.chars().take(110).collect()
}
fn fmt(v: &mysql_async::Value) -> String {
    use mysql_async::Value::*;
    match v {
        NULL => "NULL".into(),
        Bytes(b) => String::from_utf8_lossy(b).to_string(),
        other => other.as_sql(true).to_string(),
    }
}
