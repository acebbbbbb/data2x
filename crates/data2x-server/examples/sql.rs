//! 运维小工具：对着 MySQL/Doris 执行若干条 SQL（测试造数用，不参与发布）。
//!
//! 用法： cargo run --release --offline --example sql -- "mysql://root@127.0.0.1:9030/warehouses" "CREATE TABLE ..." "INSERT ..."
//! 或 `--env-dsn` 从 `D2X_SQL_DSN` 读取连接串（避免口令出现在 argv）。
//! 多条语句逐个执行，遇错即停并打印服务端的原始报错。

use mysql_async::prelude::*;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let first = args.next();
    let url = match first.as_deref() {
        Some("--env-dsn") => std::env::var("D2X_SQL_DSN")
            .map_err(|_| anyhow::anyhow!("--env-dsn 需要设置 D2X_SQL_DSN"))?,
        Some(u) => u.to_string(),
        None => "mysql://root@192.168.140.57:9030/warehouses".to_string(),
    };
    let stmts: Vec<String> = args.collect();
    if stmts.is_empty() {
        eprintln!("用法: example sql <url> <sql>...");
        std::process::exit(2);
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
