//! Doris stream load 客户端（原生直连用）。
//!
//! 为什么不用 reqwest：Doris 强制要求 `Expect: 100-continue`，并且首次请求会
//! 307 到 BE 节点。这里用裸 TCP 手写 HTTP/1.1，行为完全可控，也省掉 TLS/hyper 的开销。

use anyhow::{bail, Context};
use base64::Engine;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct DorisTarget {
    pub host: String,
    /// FE 的 HTTP 端口（8030）
    pub port: u16,
    pub user: String,
    pub password: String,
    pub db: String,
}

#[derive(Debug)]
pub struct LoadOutcome {
    pub rows: u64,
    pub bytes: u64,
}

fn auth_header(t: &DorisTarget) -> String {
    let raw = format!("{}:{}", t.user, t.password);
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(raw.as_bytes())
    )
}

struct Resp {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Resp {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

fn read_response(s: &mut TcpStream) -> anyhow::Result<Resp> {
    let mut buf = Vec::with_capacity(8192);
    let mut tmp = [0u8; 8192];
    // 读头
    let head_end = loop {
        if let Some(p) = find(&buf, b"\r\n\r\n") {
            break p + 4;
        }
        let n = s.read(&mut tmp).context("读 Doris 响应失败")?;
        if n == 0 {
            bail!("Doris 关闭连接（未返回响应）");
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.len() > 1 << 20 {
            bail!("Doris 响应头过大");
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|c| c.parse().ok())
        .with_context(|| format!("无法解析 Doris 状态行：{status_line}"))?;
    let mut headers = Vec::new();
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    let mut body = buf[head_end..].to_vec();
    // 剩余 body：Content-Length 或读到 EOF
    let clen: Option<usize> = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.parse().ok());
    match clen {
        Some(n) => {
            while body.len() < n {
                let got = s.read(&mut tmp).context("读 Doris 响应体失败")?;
                if got == 0 {
                    // 连接提前关闭：响应体不完整，后面的 JSON 解析必然失败，
                    // 那时的报错会完全掩盖真正的原因（网络断了 / BE 中途退出）。
                    bail!(
                        "Doris 响应体被截断：期望 {n} 字节，实收 {} 字节",
                        body.len()
                    );
                }
                body.extend_from_slice(&tmp[..got]);
            }
            body.truncate(n);
        }
        None => loop {
            let got = s.read(&mut tmp).context("读 Doris 响应体失败")?;
            if got == 0 {
                break;
            }
            body.extend_from_slice(&tmp[..got]);
        },
    }
    Ok(Resp {
        status,
        headers,
        body,
    })
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

fn send_once(
    host: &str,
    port: u16,
    t: &DorisTarget,
    table: &str,
    label: &str,
    columns: &[String],
    body: &[u8],
) -> anyhow::Result<Resp> {
    let addr = format!("{host}:{port}");
    let mut s = TcpStream::connect(&addr).with_context(|| format!("连接 Doris {addr} 失败"))?;
    s.set_read_timeout(Some(Duration::from_secs(600))).ok();
    s.set_write_timeout(Some(Duration::from_secs(600))).ok();
    s.set_nodelay(true).ok();

    // 显式给 columns：CSV 的列序是「源表列序」，目标表的物理列序可能不一样
    // （SAP 加了新列、有人手工 ALTER 过）。不给这张名单，Doris 按位置对齐，
    // 列数一致但顺序不同时**会把数据写进错的列**，比报错还危险。
    let cols_header = if columns.is_empty() {
        String::new()
    } else {
        let list = columns
            .iter()
            .map(|c| {
                let esc = c.replace('`', "``");
                format!("`{esc}`")
            })
            .collect::<Vec<_>>()
            .join(",");
        format!("columns: {list}\r\n")
    };

    let path = format!("/api/{}/{}/_stream_load", t.db, table);
    let mut head = format!(
        "PUT {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: {}\r\nlabel: {label}\r\n\
         Expect: 100-continue\r\nformat: csv\r\ncolumn_separator: \\x01\r\nline_delimiter: \\n\r\n\
         enclose: \"\r\nescape: \"\r\nstrict_mode: false\r\nmax_filter_ratio: 0\r\n\
         timezone: Asia/Shanghai\r\n{cols_header}Content-Length: {}\r\nConnection: close\r\n\r\n",
        auth_header(t),
        body.len()
    );
    s.write_all(head.as_bytes())
        .and_then(|_| s.flush())
        .context("发送 stream load 头失败")?;

    // 等 100 Continue（Doris 不发就说明头被拒了）
    let mut peek = [0u8; 64];
    let n = s.read(&mut peek).unwrap_or(0);
    let head_txt = String::from_utf8_lossy(&peek[..n]).to_string();
    if !head_txt.starts_with("HTTP/1.1 100") && !head_txt.starts_with("HTTP/1.0 100") {
        // 直接回了最终响应
        let mut buf = peek[..n].to_vec();
        let mut tmp = [0u8; 8192];
        loop {
            let got = s.read(&mut tmp).unwrap_or(0);
            if got == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..got]);
        }
        let head_end = find(&buf, b"\r\n\r\n").map(|p| p + 4).unwrap_or(buf.len());
        let head_s = String::from_utf8_lossy(&buf[..head_end]).to_string();
        let status: u16 = head_s
            .split_whitespace()
            .nth(1)
            .and_then(|c| c.parse().ok())
            .unwrap_or(0);
        let headers: Vec<(String, String)> = head_s
            .split("\r\n")
            .skip(1)
            .filter_map(|l| l.split_once(':'))
            .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
            .collect();
        return Ok(Resp {
            status,
            headers,
            body: buf[head_end..].to_vec(),
        });
    }

    s.write_all(body)
        .and_then(|_| s.flush())
        .context("发送数据失败")?;
    head.clear();
    read_response(&mut s)
}

#[derive(Debug, Clone)]
pub struct LoadError {
    pub message: String,
}

/// 发一批数据。失败会重试（同一 label 重发是安全的，Doris 按 label 去重）。
pub fn stream_load(
    t: &DorisTarget,
    table: &str,
    label: &str,
    columns: &[String],
    body: &[u8],
    be_hint: &mut Option<(String, u16)>,
) -> Result<LoadOutcome, LoadError> {
    let mut last_err = LoadError {
        message: "未知错误".into(),
    };
    for attempt in 0..3 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(400 * attempt as u64));
        }
        let (host, port) = match be_hint.clone() {
            Some((h, p)) => (h, p),
            None => (t.host.clone(), t.port),
        };
        match send_once(&host, port, t, table, label, columns, body) {
            Ok(resp) => {
                if resp.status == 307 || resp.status == 308 {
                    if let Some(loc) = resp.header("location") {
                        if let Some((h, p)) = parse_location(loc) {
                            *be_hint = Some((h, p));
                            continue; // 立刻重发到 BE
                        }
                    }
                    last_err = LoadError {
                        message: format!("307 但拿不到 Location：{:?}", resp.header("location")),
                    };
                    continue;
                }
                let text = String::from_utf8_lossy(&resp.body).to_string();
                let v: serde_json::Value =
                    serde_json::from_str(&text).unwrap_or(serde_json::json!({}));
                let status = v
                    .get("Status")
                    .or_else(|| v.get("status"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                let existing = v
                    .get("ExistingJobStatus")
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                let msg = v
                    .get("Message")
                    .or_else(|| v.get("msg"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string();
                let rows = v
                    .get("NumberLoadedRows")
                    .and_then(|x| x.as_u64())
                    .unwrap_or(0);
                let err_url = v
                    .get("ErrorURL")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string();

                let ok = status.eq_ignore_ascii_case("success")
                    || status.eq_ignore_ascii_case("publish timeout");
                if ok {
                    return Ok(LoadOutcome {
                        rows: if rows == 0 { 0 } else { rows },
                        bytes: body.len() as u64,
                    });
                }
                if existing.contains("FINISHED") && !msg.is_empty() {
                    return Ok(LoadOutcome {
                        rows: 0,
                        bytes: body.len() as u64,
                    });
                }
                last_err = LoadError {
                    message: if msg.is_empty() {
                        format!("HTTP {} / Status={} / {}", resp.status, status, text.trim())
                    } else if err_url.is_empty() {
                        format!("{msg}（Status={status}）")
                    } else {
                        format!("{msg}（Status={status}，错误行：{err_url}）")
                    },
                };
                // 数据质量问题重试也没用
                if msg.to_ascii_lowercase().contains("too many filtered")
                    || msg.to_ascii_lowercase().contains("data quality")
                {
                    return Err(last_err);
                }
            }
            Err(e) => {
                last_err = LoadError {
                    message: format!("{e:#}"),
                };
            }
        }
    }
    Err(last_err)
}

fn parse_location(loc: &str) -> Option<(String, u16)> {
    // Doris 会把用户名塞进 Location：http://root:@192.168.140.57:8040/api/...
    let rest = loc
        .strip_prefix("http://")
        .or_else(|| loc.strip_prefix("https://"))?;
    let hostport = rest.split('/').next()?;
    let hostport = hostport
        .rsplit_once('@')
        .map(|(_, h)| h)
        .unwrap_or(hostport);
    let (h, p) = match hostport.rsplit_once(':') {
        Some((h, p)) => (h.to_string(), p.parse().ok()?),
        None => (hostport.to_string(), 8040),
    };
    Some((h, p))
}
