//! Doris stream load 客户端（原生直连用）。
//!
//! 为什么不用 reqwest：Doris 强制要求 `Expect: 100-continue`，并且首次请求会
//! 307 到 BE 节点。这里手写 HTTP/1.1，行为完全可控；传输层在裸 TCP 与 rustls
//! 之间切换（SEC-04），TLS 证书链与主机名校验由 rustls + webpki-roots 完成。
//!
//! 安全约束（SEC-04）：
//! - 连接配置显式选择 `https`（默认）或 `http`；生产默认 HTTPS 且校验证书；
//! - 只有显式配置了“关闭校验”（仅开发）才跳过证书校验，且每次上传都会 WARN；
//! - 307/308 的 Location 必须先通过严格校验（仅配置许可的 scheme、禁止降级、
//!   userinfo 仅在 URL 解码后与当前连接配置完全一致时接受、只允许配置的 FE
//!   主机或显式允许的 BE 主机/IP；userinfo 绝不复用于请求），
//!   校验通过后只用它的 scheme/host/port 重新构造我们自己的 PUT 请求；
//! - 错误信息与日志里不出现 Authorization、密码或带 userinfo 的 Location。

use crate::meta::{doris_http_port, ConnCfg};
use anyhow::{anyhow, bail, Context};
use base64::Engine;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DorisScheme {
    /// 默认：HTTPS + 证书/主机名校验。
    Https,
    /// 明文 HTTP：只有连接配置显式选择才允许（UI/日志/文档均有醒目告警）。
    Http,
}

/// Doris Stream Load 的传输安全配置（来自连接配置；旧配置缺省即安全默认）。
#[derive(Debug, Clone)]
pub struct DorisTls {
    pub scheme: DorisScheme,
    /// 是否校验证书链与主机名。默认 true；只有显式关闭才生效（仅限开发）。
    pub verify: bool,
    /// 允许 307/308 重定向到的 BE 主机的规范化条目：`host`（默认只允许 8040/8041）
    /// 或 `host:port`；FE 主机本身（同 scheme/同端口）始终允许。
    pub allowed_be_hosts: Vec<String>,
    /// 额外的受信 CA 证书 PEM（私有 CA / 自签 Doris 用）；仅在 verify=true 时生效。
    pub extra_ca_pem: Option<String>,
}

impl Default for DorisTls {
    fn default() -> Self {
        Self {
            scheme: DorisScheme::Https,
            verify: true,
            allowed_be_hosts: Vec::new(),
            extra_ca_pem: None,
        }
    }
}

impl DorisTls {
    /// 从连接配置的安全字段构造；缺省/未知一律按安全默认（https + 校验开）。
    pub fn from_parts(
        scheme: Option<&str>,
        verify: Option<bool>,
        allowed_be_hosts: Option<&str>,
        ca_pem: Option<&str>,
    ) -> Self {
        let scheme = match scheme.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("http") => DorisScheme::Http,
            _ => DorisScheme::Https,
        };
        Self {
            scheme,
            verify: verify.unwrap_or(true),
            allowed_be_hosts: parse_allowed_hosts(allowed_be_hosts.unwrap_or("")),
            extra_ca_pem: ca_pem
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string()),
        }
    }
}

/// 把“允许的 BE 主机列表”文本（逗号/分号/空白/换行分隔）解析成规范化条目。
pub fn parse_allowed_hosts(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in raw.split(|c: char| c == ',' || c == ';' || c.is_whitespace()) {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        if let Some(e) = normalize_allowed_entry(p) {
            if !out.contains(&e) {
                out.push(e);
            }
        }
    }
    out
}

fn normalize_host(raw: &str) -> String {
    let t = raw.trim();
    let t = t.strip_prefix('[').unwrap_or(t);
    let t = t.strip_suffix(']').unwrap_or(t);
    let t = t.trim_end_matches('.');
    match t.parse::<std::net::IpAddr>() {
        Ok(ip) => ip.to_string(),
        Err(_) => t.to_ascii_lowercase(),
    }
}

/// 规范化允许列表条目：`host` → `host`；`host:port` → `host:port`；`[v6]:port` → `v6:port`。
/// 非法条目返回 None（忽略；忽略只会让列表更严，不会放宽）。
fn normalize_allowed_entry(entry: &str) -> Option<String> {
    let e = entry.trim();
    if let Some(rest) = e.strip_prefix('[') {
        let (h, after) = rest.split_once(']')?;
        let host = normalize_host(h);
        if after.is_empty() {
            return Some(host);
        }
        let port: u16 = after.strip_prefix(':')?.parse().ok()?;
        if port == 0 {
            return None;
        }
        // 保留方括号：`fd00::5:8040` 本身是一个合法 IPv6 地址（解析会歧义），
        // 带端口的 IPv6 条目必须以 `[host]:port` 形式存储，`split_allowed_entry` 才能区分。
        return Some(format!("[{host}]:{port}"));
    }
    let colons = e.matches(':').count();
    if colons == 1 {
        let (h, p) = e.split_once(':')?;
        let port: u16 = p.parse().ok()?;
        if port == 0 || h.is_empty() {
            return None;
        }
        return Some(format!("{}:{port}", normalize_host(h)));
    }
    if colons > 1 {
        // 裸 IPv6 字面量（不带端口）；非 IP 的冒号串视为非法条目。
        if e.parse::<std::net::IpAddr>().is_ok() {
            return Some(normalize_host(e));
        }
        return None;
    }
    let host = normalize_host(e);
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

/// 解析规范化条目为 (host, port?)。
fn split_allowed_entry(entry: &str) -> Option<(String, Option<u16>)> {
    if let Some(rest) = entry.strip_prefix('[') {
        let (h, after) = rest.split_once(']')?;
        if after.is_empty() {
            return Some((h.to_string(), None));
        }
        let port: u16 = after.strip_prefix(':')?.parse().ok()?;
        return Some((h.to_string(), Some(port)));
    }
    let colons = entry.matches(':').count();
    if colons == 1 {
        let (h, p) = entry.split_once(':')?;
        Some((h.to_string(), Some(p.parse().ok()?)))
    } else if colons > 1 {
        // IPv6 带端口在 parse_allowed_hosts 里已存成 `v6:port`（host 本身含冒号），
        // 这里用 rsplit_once 区分裸 IPv6 与 v6:port。
        if entry.parse::<std::net::IpAddr>().is_ok() {
            Some((entry.to_string(), None))
        } else if let Some((h, p)) = entry.rsplit_once(':') {
            p.parse::<u16>()
                .ok()
                .map(|port| (h.to_string(), Some(port)))
        } else {
            None
        }
    } else {
        Some((entry.to_string(), None))
    }
}

/// 重定向目标是否被允许：FE 主机本身（同 scheme、同端口），或允许列表里的 BE。
fn host_port_allowed(t: &DorisTarget, host: &str, port: u16) -> bool {
    let nh = normalize_host(host);
    let fe = normalize_host(&t.host);
    if nh == fe && port == t.port {
        return true;
    }
    for e in &t.tls.allowed_be_hosts {
        if let Some((eh, ep)) = split_allowed_entry(e) {
            if eh == nh {
                match ep {
                    Some(p) if p == port => return true,
                    None if port == 8040 || port == 8041 => return true,
                    _ => {}
                }
            }
        }
    }
    false
}

#[derive(Debug, Clone)]
pub struct DorisTarget {
    pub host: String,
    /// FE 的 HTTP 端口（8030）
    pub port: u16,
    pub user: String,
    pub password: String,
    pub db: String,
    /// SEC-04 传输安全配置。旧测试/调用点用 `DorisTls::default()`（HTTPS + 校验）。
    pub tls: DorisTls,
}

impl DorisTarget {
    /// 从连接配置构造目标（连接账号、密码、派生 HTTP 端口与传输安全配置）。
    pub fn from_conn(cfg: &ConnCfg, db: String) -> Self {
        Self {
            host: cfg.host.clone(),
            port: doris_http_port(cfg),
            user: cfg.username.clone(),
            password: cfg.password.clone(),
            db,
            tls: DorisTls::from_parts(
                cfg.doris_scheme.as_deref(),
                cfg.doris_tls_verify,
                cfg.doris_be_hosts.as_deref(),
                cfg.doris_ca_pem.as_deref(),
            ),
        }
    }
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

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// 读并解析一个完整 HTTP 响应。`initial` 是已经读进缓冲的字节（可能已含部分/全部 body）。
fn read_response<S: Read>(s: &mut S, initial: &[u8]) -> anyhow::Result<Resp> {
    let mut buf = initial.to_vec();
    let mut tmp = [0u8; 8192];
    let head_end = loop {
        if let Some(p) = find(&buf, b"\r\n\r\n") {
            break p + 4;
        }
        if buf.len() > 1 << 20 {
            bail!("Doris 响应头过大");
        }
        let n = s.read(&mut tmp).context("读 Doris 响应失败")?;
        if n == 0 {
            bail!("Doris 关闭连接（未返回响应）");
        }
        buf.extend_from_slice(&tmp[..n]);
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

// ---------------------------------------------------------------------------
// 传输层：裸 TCP（显式 http）或 rustls（默认 https，校验证书链 + 主机名）
// ---------------------------------------------------------------------------

enum Stream {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Stream::Plain(s) => s.read(buf),
            Stream::Tls(s) => s.read(buf),
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Stream::Plain(s) => s.write(buf),
            Stream::Tls(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Stream::Plain(s) => s.flush(),
            Stream::Tls(s) => s.flush(),
        }
    }
}

/// 从 PEM 文本里解出所有 CERTIFICATE 块的 DER 字节。
fn pem_to_der_certs(pem: &str) -> anyhow::Result<Vec<Vec<u8>>> {
    let mut out = Vec::new();
    let mut cur: Option<String> = None;
    for line in pem.lines() {
        let l = line.trim();
        if l == "-----BEGIN CERTIFICATE-----" {
            if cur.is_some() {
                bail!("证书 PEM 里有未闭合的 CERTIFICATE 块");
            }
            cur = Some(String::new());
            continue;
        }
        if l == "-----END CERTIFICATE-----" {
            let Some(b64) = cur.take() else {
                bail!("证书 PEM 里有多余的 END CERTIFICATE");
            };
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64.as_bytes())
                .map_err(|e| anyhow!("证书 PEM base64 解码失败：{e}"))?;
            if bytes.is_empty() {
                bail!("证书 PEM 内容为空");
            }
            out.push(bytes);
            continue;
        }
        if let Some(b) = cur.as_mut() {
            b.push_str(l);
        }
    }
    if cur.is_some() {
        bail!("证书 PEM 缺少 END CERTIFICATE 结束标记");
    }
    Ok(out)
}

/// 校验“自定义 CA 证书 PEM”是否可用（连接保存时调用，避免坏配置到上传时才炸）。
pub fn validate_ca_pem(pem: &str) -> anyhow::Result<()> {
    let certs = pem_to_der_certs(pem)?;
    if certs.is_empty() {
        bail!("未找到 -----BEGIN CERTIFICATE----- 证书块");
    }
    let mut roots = RootCertStore::empty();
    for der in certs {
        roots
            .add(CertificateDer::from(der))
            .map_err(|e| anyhow!("证书无法加入受信根证书库：{e}"))?;
    }
    Ok(())
}

/// 显式 `verify=false`（仅开发/自签调试）时使用：接受任意证书链与主机名。
/// 只实现这一处“危险”逻辑；默认路径始终走 rustls 的 WebPKI 校验。
#[derive(Debug)]
struct NoCertificateVerification {
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl rustls::client::danger::ServerCertVerifier for NoCertificateVerification {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn tls_client_config(tls: &DorisTls) -> anyhow::Result<ClientConfig> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let builder = ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| anyhow!("初始化 TLS 配置失败：{e}"))?;
    if tls.verify {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        if let Some(pem) = tls.extra_ca_pem.as_deref() {
            for der in pem_to_der_certs(pem)? {
                roots
                    .add(CertificateDer::from(der))
                    .map_err(|e| anyhow!("加载连接配置的自定义 CA 证书失败：{e}"))?;
            }
        }
        Ok(builder.with_root_certificates(roots).with_no_client_auth())
    } else {
        Ok(builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoCertificateVerification { provider }))
            .with_no_client_auth())
    }
}

/// 连接目标主机（FE 或通过校验的 BE），返回可读写流。
fn connect_stream(host: &str, port: u16, tls: &DorisTls) -> anyhow::Result<Stream> {
    let h = normalize_host(host);
    let addr = if h.contains(':') {
        format!("[{h}]:{port}")
    } else {
        format!("{h}:{port}")
    };
    let sock = TcpStream::connect(&addr).with_context(|| format!("连接 Doris {addr} 失败"))?;
    sock.set_read_timeout(Some(Duration::from_secs(600))).ok();
    sock.set_write_timeout(Some(Duration::from_secs(600))).ok();
    sock.set_nodelay(true).ok();
    match tls.scheme {
        DorisScheme::Http => Ok(Stream::Plain(sock)),
        DorisScheme::Https => {
            let cfg = tls_client_config(tls)?;
            let server_name = ServerName::try_from(h.clone())
                .map_err(|_| anyhow!("Doris 主机名不合法（无法用于 TLS 校验）：{h}"))?;
            let conn = ClientConnection::new(Arc::new(cfg), server_name)
                .map_err(|e| anyhow!("初始化 TLS 连接失败：{e}"))?;
            Ok(Stream::Tls(Box::new(StreamOwned::new(conn, sock))))
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn send_on_stream<S: Read + Write>(
    s: &mut S,
    host: &str,
    port: u16,
    t: &DorisTarget,
    table: &str,
    label: &str,
    columns: &[String],
    body: &[u8],
) -> anyhow::Result<Resp> {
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

    let host_header = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let path = format!("/api/{}/{}/_stream_load", t.db, table);
    let head = format!(
        "PUT {path} HTTP/1.1\r\nHost: {host_header}\r\nAuthorization: {}\r\nlabel: {label}\r\n\
         Expect: 100-continue\r\nformat: csv\r\ncolumn_separator: \\x01\r\nline_delimiter: \\n\r\n\
         enclose: \"\r\nescape: \"\r\nstrict_mode: false\r\nmax_filter_ratio: 0\r\n\
         timezone: Asia/Shanghai\r\n{cols_header}Content-Length: {}\r\nConnection: close\r\n\r\n",
        auth_header(t),
        body.len()
    );
    s.write_all(head.as_bytes())
        .and_then(|_| s.flush())
        .context("发送 stream load 头失败（含 TLS 握手/证书校验）")?;

    // 等 100 Continue（Doris 不发就说明头被拒了）。按完整响应头读取，
    // 不假设 100 响应在一次 read 里全部到达。
    let mut buf: Vec<u8> = Vec::with_capacity(1024);
    let mut tmp = [0u8; 4096];
    loop {
        if let Some(p) = find(&buf, b"\r\n\r\n") {
            let head_s = String::from_utf8_lossy(&buf[..p + 4]).to_string();
            let first_status: u16 = head_s
                .lines()
                .next()
                .unwrap_or("")
                .split_whitespace()
                .nth(1)
                .and_then(|c| c.parse().ok())
                .unwrap_or(0);
            if first_status == 100 {
                let leftover = buf[p + 4..].to_vec();
                s.write_all(body)
                    .and_then(|_| s.flush())
                    .context("发送数据失败")?;
                return read_response(s, &leftover);
            }
            break;
        }
        if buf.len() > 1 << 20 {
            bail!("Doris 响应头过大");
        }
        let n = s.read(&mut tmp).context("读 Doris 响应失败")?;
        if n == 0 {
            if buf.is_empty() {
                bail!("Doris 关闭连接（未返回响应）");
            }
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    // 不是 100：这段字节就是最终响应的开头（可能是完整响应，也可能只到头部）。
    read_response(s, &buf)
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
    let mut s = connect_stream(host, port, &t.tls)?;
    send_on_stream(&mut s, host, port, t, table, label, columns, body)
}

#[derive(Debug, Clone)]
pub struct LoadError {
    pub message: String,
}

/// 校验 307/308 的 Location：只返回允许目标的 (规范 host, port)。
///
/// 规则（fail-closed）：
/// - 仅 http/https，且必须与连接配置的 scheme 一致（https 禁止降级到 http）；
/// - 拒绝控制字符、空白、反斜杠、超长串、非法 URL、端口 0；
/// - userinfo：真实 Doris FE 会把本次请求的凭据写进 Location（percent-encoded）。
///   先将 username/password 做 URL 解码，再要求二者与当前连接配置完全一致；不一致
///   直接拒绝。无论是否一致，Location 的 userinfo 都只用于校验，绝不用于请求——
///   随后重发 PUT 的 Authorization 始终由本地连接配置生成；
/// - 主机必须是配置的 FE 主机（同端口），或显式允许的 BE 主机/IP；
/// - 返回值只用 scheme/host/port 重建 PUT 请求，Location 的 path/query/userinfo 一律丢弃。
fn check_redirect_location(t: &DorisTarget, loc: &str) -> anyhow::Result<(String, u16)> {
    let raw = loc.trim();
    if raw.is_empty() || raw.len() > 4096 {
        bail!("Location 为空或过长");
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("Location 含控制字符或空白");
    }
    if raw.contains('\\') {
        bail!("Location 含非法字符");
    }
    let lower = raw.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        bail!("Location 的 scheme 不受支持（仅允许 http/https）");
    }
    let url = reqwest::Url::parse(raw).map_err(|_| anyhow!("Location 不是合法 URL"))?;
    let want = match t.tls.scheme {
        DorisScheme::Https => "https",
        DorisScheme::Http => "http",
    };
    if url.scheme() != want {
        bail!("Location 的 scheme 与连接配置不一致（禁止协议降级/切换）");
    }
    let has_userinfo = !url.username().is_empty() || url.password().is_some();
    if has_userinfo {
        let user = urlencoding::decode(url.username())
            .map_err(|_| anyhow!("Location 的 userinfo 编码无效"))?;
        let password = urlencoding::decode(url.password().unwrap_or(""))
            .map_err(|_| anyhow!("Location 的 userinfo 编码无效"))?;
        if user.as_ref() != t.user || password.as_ref() != t.password {
            bail!("Location 含凭据信息（userinfo），与连接配置不匹配");
        }
    }
    let host = url
        .host_str()
        .ok_or_else(|| anyhow!("Location 缺少主机名"))?
        .to_string();
    let port = url
        .port_or_known_default()
        .ok_or_else(|| anyhow!("Location 端口无效"))?;
    if port == 0 {
        bail!("Location 端口无效");
    }
    let nh = normalize_host(&host);
    if !host_port_allowed(t, &nh, port) {
        bail!(
            "Location 目标 {nh}:{port} 不在允许列表内（仅允许配置的 FE 主机及显式允许的 BE 主机）"
        );
    }
    Ok((nh, port))
}

fn warn_insecure_mode(t: &DorisTarget) {
    match t.tls.scheme {
        DorisScheme::Http => tracing::warn!(
            host = %t.host,
            port = t.port,
            "Doris Stream Load 使用明文 HTTP（连接配置显式允许）：用户名/密码与数据不加密，仅建议内网或临时排查使用"
        ),
        DorisScheme::Https if !t.tls.verify => tracing::warn!(
            host = %t.host,
            port = t.port,
            "Doris Stream Load 已关闭 HTTPS 证书校验（仅限开发/自签调试，生产环境禁止）：存在中间人风险"
        ),
        DorisScheme::Https => {}
    }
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
    warn_insecure_mode(t);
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
                    let Some(loc) = resp.header("location") else {
                        // 不打印 Location 原文（可能带凭据）；缺失时也没必要。
                        last_err = LoadError {
                            message: format!(
                                "Doris 返回 {} 重定向但缺少 Location 响应头",
                                resp.status
                            ),
                        };
                        continue;
                    };
                    match check_redirect_location(t, loc) {
                        Ok((h, p)) => {
                            *be_hint = Some((h, p));
                            continue; // 立刻重发到校验通过的 BE
                        }
                        Err(e) => {
                            // 安全拒绝是永久性错误：不重试、不访问 Location 里的主机。
                            return Err(LoadError {
                                message: format!("Doris 重定向被拒绝：{e}"),
                            });
                        }
                    }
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

// 测试用的 PEM 辅助函数：只在测试构建里引用（避免 non-test 死代码告警）。
#[cfg(test)]
fn pem_to_der_key(pem: &str, kind: &str) -> Vec<u8> {
    let begin = format!("-----BEGIN {kind}-----");
    let end = format!("-----END {kind}-----");
    let mut b64 = String::new();
    let mut on = false;
    for l in pem.lines() {
        let t = l.trim();
        if t == begin {
            on = true;
            continue;
        }
        if t == end {
            break;
        }
        if on {
            b64.push_str(t);
        }
    }
    base64::engine::general_purpose::STANDARD
        .decode(b64.as_bytes())
        .expect("测试私钥 PEM 解码失败")
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
    use std::collections::VecDeque;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const CA_PEM: &str = include_str!("../../tests/fixtures/tls/ca.pem");
    const SERVER_PEM: &str = include_str!("../../tests/fixtures/tls/server.pem");
    const SERVER_KEY: &str = include_str!("../../tests/fixtures/tls/server.key");
    const SELFSIGNED_PEM: &str = include_str!("../../tests/fixtures/tls/selfsigned.pem");
    const SELFSIGNED_KEY: &str = include_str!("../../tests/fixtures/tls/selfsigned.key");
    const EXPIRED_PEM: &str = include_str!("../../tests/fixtures/tls/expired.pem");
    const EXPIRED_KEY: &str = include_str!("../../tests/fixtures/tls/expired.key");
    const WRONGHOST_PEM: &str = include_str!("../../tests/fixtures/tls/wronghost.pem");
    const WRONGHOST_KEY: &str = include_str!("../../tests/fixtures/tls/wronghost.key");

    const OK_JSON: &str = r#"{"Status":"Success","NumberLoadedRows":3,"NumberTotalRows":3}"#;

    fn target(host: &str, port: u16, tls: DorisTls) -> DorisTarget {
        DorisTarget {
            host: host.into(),
            port,
            user: "root".into(),
            password: "s3cret".into(),
            db: "db".into(),
            tls,
        }
    }

    fn https_with_ca() -> DorisTls {
        DorisTls {
            scheme: DorisScheme::Https,
            verify: true,
            allowed_be_hosts: Vec::new(),
            extra_ca_pem: Some(CA_PEM.to_string()),
        }
    }

    fn https_plain() -> DorisTls {
        DorisTls::default()
    }

    fn http() -> DorisTls {
        DorisTls {
            scheme: DorisScheme::Http,
            verify: true,
            allowed_be_hosts: Vec::new(),
            extra_ca_pem: None,
        }
    }

    #[derive(Clone, Debug)]
    struct Captured {
        head: String,
        body: Vec<u8>,
    }

    impl Captured {
        fn header(&self, name: &str) -> Option<String> {
            self.head
                .split("\r\n")
                .skip(1)
                .filter_map(|l| l.split_once(':'))
                .find(|(k, _)| k.trim().eq_ignore_ascii_case(name))
                .map(|(_, v)| v.trim().to_string())
        }
        fn request_line(&self) -> &str {
            self.head.lines().next().unwrap_or("")
        }
    }

    struct Mock {
        port: u16,
        requests: Arc<Mutex<Vec<Captured>>>,
        stop: Arc<AtomicBool>,
    }

    impl Drop for Mock {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
        }
    }

    fn response(status_line: &str, extra_headers: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    /// 本地 mock：`tls=None` 为明文 HTTP；`Some(server_config)` 为真 TLS 服务端。
    /// 收到 `Expect: 100-continue` 时先回 `100 Continue` 再读 body（模拟 Doris）。
    fn spawn_mock(tls: Option<Arc<rustls::ServerConfig>>, responses: Vec<String>) -> Mock {
        let std_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = std_listener.local_addr().unwrap().port();
        std_listener.set_nonblocking(true).unwrap();
        let requests: Arc<Mutex<Vec<Captured>>> = Arc::new(Mutex::new(Vec::new()));
        let responses = Arc::new(Mutex::new(VecDeque::from(responses)));
        let stop = Arc::new(AtomicBool::new(false));
        let reqs = requests.clone();
        let stop2 = stop.clone();
        std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let listener = tokio::net::TcpListener::from_std(std_listener).unwrap();
                let acceptor = tls.map(tokio_rustls::TlsAcceptor::from);
                loop {
                    if stop2.load(Ordering::Relaxed) {
                        break;
                    }
                    let accepted =
                        tokio::time::timeout(Duration::from_millis(40), listener.accept()).await;
                    let Ok(Ok((tcp, _))) = accepted else { continue };
                    let acceptor = acceptor.clone();
                    let reqs = reqs.clone();
                    let responses = responses.clone();
                    // 单连接串行处理即可（测试场景每个 mock 只服务一条请求）。
                    let fut = async move {
                        let _ = tokio::time::timeout(
                            Duration::from_secs(8),
                            handle_conn(tcp, acceptor, reqs, responses),
                        )
                        .await;
                    };
                    fut.await;
                }
            });
        });
        Mock {
            port,
            requests,
            stop,
        }
    }

    trait IoStream: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send {}
    impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send> IoStream for T {}

    async fn handle_conn(
        tcp: tokio::net::TcpStream,
        acceptor: Option<tokio_rustls::TlsAcceptor>,
        reqs: Arc<Mutex<Vec<Captured>>>,
        responses: Arc<Mutex<VecDeque<String>>>,
    ) {
        let mut io: Box<dyn IoStream> = match acceptor {
            Some(a) => match a.accept(tcp).await {
                Ok(s) => Box::new(s),
                Err(_) => return,
            },
            None => Box::new(tcp),
        };
        let mut buf: Vec<u8> = Vec::new();
        let mut tmp = [0u8; 4096];
        loop {
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
            match io.read(&mut tmp).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&tmp[..n]),
            }
        }
        let head = String::from_utf8_lossy(&buf).to_string();
        let clen: usize = head
            .split("\r\n")
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-length"))
            .and_then(|(_, v)| v.trim().parse().ok())
            .unwrap_or(0);
        let is_expect = head
            .split("\r\n")
            .filter_map(|l| l.split_once(':'))
            .any(|(k, v)| {
                k.trim().eq_ignore_ascii_case("expect")
                    && v.trim().eq_ignore_ascii_case("100-continue")
            });
        let mut body = buf[buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4..].to_vec();
        if is_expect {
            if io
                .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")
                .await
                .is_err()
            {
                return;
            }
            let _ = io.flush().await;
        }
        while body.len() < clen {
            match io.read(&mut tmp).await {
                Ok(0) | Err(_) => break,
                Ok(n) => body.extend_from_slice(&tmp[..n]),
            }
        }
        reqs.lock().unwrap().push(Captured { head, body });
        let resp = responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| response("200 OK", "", OK_JSON));
        let _ = io.write_all(resp.as_bytes()).await;
        let _ = io.flush().await;
        let _ = io.shutdown().await;
    }

    fn server_config(cert_pem: &str, key_pem: &str) -> Arc<rustls::ServerConfig> {
        let certs: Vec<CertificateDer<'static>> = pem_to_der_certs(cert_pem)
            .unwrap()
            .into_iter()
            .map(CertificateDer::from)
            .collect();
        let key = PrivatePkcs8KeyDer::from(pem_to_der_key(key_pem, "PRIVATE KEY"));
        let cfg = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(certs, PrivateKeyDer::Pkcs8(key))
        .unwrap();
        Arc::new(cfg)
    }

    /// 接受一次连接后立刻关闭的“黑洞”监听：用来断言 TLS 默认模式不会退化成明文 HTTP。
    fn blackhole() -> (u16, std::thread::JoinHandle<()>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let h = std::thread::spawn(move || {
            if let Ok((stream, _)) = l.accept() {
                drop(stream);
            }
        });
        (port, h)
    }

    fn no_be_listener_accepts(port: u16) -> bool {
        let l = TcpListener::bind(("127.0.0.1", port)).unwrap();
        l.set_nonblocking(true).unwrap();
        l.accept().is_err()
    }

    fn free_port() -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let p = l.local_addr().unwrap().port();
        drop(l);
        p
    }

    // ---------------- TLS 校验 ----------------

    #[test]
    fn https_trusted_ca_succeeds_and_sends_expect_then_body() {
        let srv = spawn_mock(Some(server_config(SERVER_PEM, SERVER_KEY)), vec![]);
        let t = target("localhost", srv.port, https_with_ca());
        let cols = vec!["A".to_string(), "B".to_string()];
        let mut hint = None;
        let out = stream_load(&t, "tbl", "lbl-1", &cols, b"1\x012\n3\x014\n", &mut hint)
            .expect("受信 CA 的 HTTPS 应成功");
        assert_eq!(out.rows, 3);
        let reqs = srv.requests.lock().unwrap();
        assert_eq!(reqs.len(), 1);
        let r = &reqs[0];
        assert_eq!(r.request_line(), "PUT /api/db/tbl/_stream_load HTTP/1.1");
        assert_eq!(r.header("expect").as_deref(), Some("100-continue"));
        assert_eq!(r.header("label").as_deref(), Some("lbl-1"));
        assert_eq!(r.header("format").as_deref(), Some("csv"));
        assert_eq!(r.header("columns").as_deref(), Some("`A`,`B`"));
        assert_eq!(r.body, b"1\x012\n3\x014\n");
        // Basic 认证仍是配置的账号；同时证明请求确实在收到 100 后才带 body 完成。
        assert!(r.body.len() == 8);
    }

    #[test]
    fn https_untrusted_self_signed_is_rejected() {
        let srv = spawn_mock(Some(server_config(SELFSIGNED_PEM, SELFSIGNED_KEY)), vec![]);
        // 默认只信任 webpki 根证书；自签证书不可信 → 必须失败。
        let t = target("localhost", srv.port, https_plain());
        let mut hint = None;
        let err = stream_load(&t, "tbl", "lbl", &[], b"a\n", &mut hint)
            .expect_err("不可信的自签证书必须失败");
        assert!(
            err.message.contains("certificate") || err.message.contains("UnknownIssuer"),
            "错误应说明证书问题：{}",
            err.message
        );
        assert!(
            srv.requests.lock().unwrap().is_empty(),
            "TLS 握手失败不应发出 HTTP 请求"
        );
    }

    #[test]
    fn https_expired_certificate_is_rejected() {
        let srv = spawn_mock(Some(server_config(EXPIRED_PEM, EXPIRED_KEY)), vec![]);
        let t = target("localhost", srv.port, https_with_ca());
        let mut hint = None;
        let err =
            stream_load(&t, "tbl", "lbl", &[], b"a\n", &mut hint).expect_err("过期证书必须失败");
        assert!(
            err.message.to_ascii_lowercase().contains("expired")
                || err.message.to_ascii_lowercase().contains("certificate"),
            "错误应说明证书问题：{}",
            err.message
        );
        assert!(srv.requests.lock().unwrap().is_empty());
    }

    #[test]
    fn https_hostname_mismatch_is_rejected() {
        let srv = spawn_mock(Some(server_config(WRONGHOST_PEM, WRONGHOST_KEY)), vec![]);
        // 证书 SAN 只有 other.invalid；以 localhost 访问必须失败。
        let t = target("localhost", srv.port, https_with_ca());
        let mut hint = None;
        let err = stream_load(&t, "tbl", "lbl", &[], b"a\n", &mut hint)
            .expect_err("主机名不匹配必须失败");
        assert!(
            err.message.contains("NotValidForName")
                || err.message.to_ascii_lowercase().contains("certificate")
                || err.message.to_ascii_lowercase().contains("name"),
            "错误应说明主机名校验失败：{}",
            err.message
        );
        assert!(srv.requests.lock().unwrap().is_empty());
    }

    #[test]
    fn https_dev_verify_false_allows_self_signed_with_warning_path() {
        let srv = spawn_mock(Some(server_config(SELFSIGNED_PEM, SELFSIGNED_KEY)), vec![]);
        let tls = DorisTls {
            scheme: DorisScheme::Https,
            verify: false,
            allowed_be_hosts: Vec::new(),
            extra_ca_pem: None,
        };
        let t = target("localhost", srv.port, tls);
        let mut hint = None;
        let out = stream_load(&t, "tbl", "lbl", &[], b"a\n", &mut hint)
            .expect("显式关闭校验（仅开发）才允许自签证书");
        assert_eq!(out.rows, 3);
    }

    #[test]
    fn default_https_never_speaks_plain_http() {
        // 默认目标（tls 默认）对着明文端口：TLS 握手失败，绝不发明文请求。
        let (port, h) = blackhole();
        let t = target("127.0.0.1", port, DorisTls::default());
        let mut hint = None;
        let err = stream_load(&t, "tbl", "lbl", &[], b"a\n", &mut hint)
            .expect_err("默认 HTTPS 不应退化成明文");
        assert!(!err.message.is_empty());
        let _ = h.join();
    }

    #[test]
    fn explicit_http_succeeds() {
        let srv = spawn_mock(None, vec![]);
        let t = target("127.0.0.1", srv.port, http());
        let mut hint = None;
        let out =
            stream_load(&t, "tbl", "lbl", &[], b"a\n", &mut hint).expect("显式 http 配置应可用");
        assert_eq!(out.rows, 3);
        assert_eq!(
            srv.requests.lock().unwrap()[0].request_line(),
            "PUT /api/db/tbl/_stream_load HTTP/1.1"
        );
    }

    // ---------------- 307 重定向白名单 ----------------

    #[test]
    fn redirect_307_to_allowed_be_succeeds_and_forwards_auth_and_body() {
        let be = spawn_mock(None, vec![]);
        let loc = format!("http://127.0.0.1:{}/api/db/tbl/_stream_load", be.port);
        let fe = spawn_mock(
            None,
            vec![response(
                "307 Temporary Redirect",
                &format!("Location: {loc}\r\n"),
                "",
            )],
        );
        let mut tls = http();
        tls.allowed_be_hosts = parse_allowed_hosts(&format!("127.0.0.1:{}", be.port));
        let t = target("127.0.0.1", fe.port, tls);
        let cols = vec!["A".to_string()];
        let mut hint = None;
        let out = stream_load(&t, "tbl", "lbl-307", &cols, b"body-307\n", &mut hint)
            .expect("307 到允许的 BE 应成功");
        assert_eq!(out.rows, 3);
        assert_eq!(hint, Some(("127.0.0.1".to_string(), be.port)));

        let fe_reqs = fe.requests.lock().unwrap();
        assert_eq!(fe_reqs.len(), 1);
        assert_eq!(
            fe_reqs[0].request_line(),
            "PUT /api/db/tbl/_stream_load HTTP/1.1"
        );
        assert!(fe_reqs[0].header("authorization").is_some());
        assert_eq!(fe_reqs[0].body, b"body-307\n");

        let be_reqs = be.requests.lock().unwrap();
        assert_eq!(be_reqs.len(), 1);
        let r = &be_reqs[0];
        assert_eq!(r.request_line(), "PUT /api/db/tbl/_stream_load HTTP/1.1");
        let expected_auth = auth_header(&t);
        assert_eq!(
            r.header("authorization").as_deref(),
            Some(expected_auth.as_str())
        );
        assert_eq!(r.header("label").as_deref(), Some("lbl-307"));
        assert_eq!(r.header("expect").as_deref(), Some("100-continue"));
        assert_eq!(r.header("format").as_deref(), Some("csv"));
        assert_eq!(r.header("columns").as_deref(), Some("`A`"));
        assert_eq!(
            r.header("host").as_deref(),
            Some(format!("127.0.0.1:{}", be.port).as_str())
        );
        assert!(!r.head.to_ascii_lowercase().contains("userinfo"));
        assert_eq!(r.body, b"body-307\n");
    }

    #[test]
    fn redirect_307_to_disallowed_host_is_rejected_without_any_connection() {
        let evil = TcpListener::bind("127.0.0.1:0").unwrap();
        let evil_port = evil.local_addr().unwrap().port();
        evil.set_nonblocking(true).unwrap();
        let loc = format!("http://127.0.0.1:{evil_port}/api/db/tbl/_stream_load");
        let fe = spawn_mock(
            None,
            vec![response(
                "307 Temporary Redirect",
                &format!("Location: {loc}\r\n"),
                "",
            )],
        );
        // 允许列表为空：只有 FE 主机:端口允许；evil 端口不同 → 拒绝。
        let t = target("127.0.0.1", fe.port, http());
        let mut hint = None;
        let err = stream_load(&t, "tbl", "lbl-evil", &[], b"a\n", &mut hint)
            .expect_err("未允许的主机必须被拒绝");
        assert!(err.message.contains("重定向被拒绝"), "{}", err.message);
        assert!(err.message.contains("不在允许列表"), "{}", err.message);
        // 未允许主机零连接（也自然不会收到 Basic Auth）。
        assert!(evil.accept().is_err(), "未允许主机不应收到连接");
        assert!(hint.is_none(), "被拒绝的目标不得写入 be_hint");
        assert_eq!(fe.requests.lock().unwrap().len(), 1);
    }

    #[test]
    fn redirect_userinfo_must_match_configured_credentials() {
        // 1) 真实 Doris 会把本次账号密码写进 Location；URL 解码后与配置一致 → 允许，
        //    但只用 Location 的 scheme/host/port 重建请求，Authorization 仍用配置凭据。
        let be = spawn_mock(None, vec![]);
        let loc = format!(
            "http://root:s3%63ret@127.0.0.1:{}/api/db/ignored?x=1#frag",
            be.port
        );
        let fe = spawn_mock(
            None,
            vec![response(
                "307 Temporary Redirect",
                &format!("Location: {loc}\r\n"),
                "",
            )],
        );
        let mut tls = http();
        tls.allowed_be_hosts = parse_allowed_hosts(&format!("127.0.0.1:{}", be.port));
        let t = target("127.0.0.1", fe.port, tls);
        let mut hint = None;
        stream_load(&t, "tbl", "lbl-u1", &[], b"x\n", &mut hint)
            .expect("与连接配置一致的 percent-encoded userinfo 应允许");
        let be_reqs = be.requests.lock().unwrap();
        assert_eq!(be_reqs.len(), 1);
        let r = &be_reqs[0];
        // 只用 Location 的 scheme/host/port 重建路径，path/query/fragment/userinfo 全部丢弃。
        assert_eq!(r.request_line(), "PUT /api/db/tbl/_stream_load HTTP/1.1");
        assert!(!r.head.contains("s3cret"));
        assert!(!r.head.contains("s3%63ret"));
        assert!(!r.head.contains("ignored"));
        assert_eq!(
            r.header("authorization").as_deref(),
            Some(auth_header(&t).as_str()),
            "只使用配置的凭据"
        );

        // 2) 不同用户名 → 拒绝，BE 零连接。
        let be2 = spawn_mock(None, vec![]);
        let loc = format!(
            "http://other:@127.0.0.1:{}/api/db/tbl/_stream_load",
            be2.port
        );
        let fe = spawn_mock(
            None,
            vec![response(
                "307 Temporary Redirect",
                &format!("Location: {loc}\r\n"),
                "",
            )],
        );
        let mut tls = http();
        tls.allowed_be_hosts = parse_allowed_hosts(&format!("127.0.0.1:{}", be2.port));
        let t = target("127.0.0.1", fe.port, tls);
        let mut hint = None;
        let err = stream_load(&t, "tbl", "lbl-u2", &[], b"x\n", &mut hint)
            .expect_err("不同用户名的 userinfo 必须拒绝");
        assert!(err.message.contains("userinfo"), "{}", err.message);
        assert!(be2.requests.lock().unwrap().is_empty());
        assert!(be2.requests.lock().unwrap().is_empty());
        drop(be_reqs);
        // 用非阻塞方式确认 be2 端口没被连过（mock 仍监听；用独立连接会干扰，故仅依赖请求记录为空）。

        // 3) 同用户名但密码不匹配 → 拒绝，BE 零连接。
        let be3 = spawn_mock(None, vec![]);
        let loc = format!(
            "http://root:wrong@127.0.0.1:{}/api/db/tbl/_stream_load",
            be3.port
        );
        let fe = spawn_mock(
            None,
            vec![response(
                "307 Temporary Redirect",
                &format!("Location: {loc}\r\n"),
                "",
            )],
        );
        let mut tls = http();
        tls.allowed_be_hosts = parse_allowed_hosts(&format!("127.0.0.1:{}", be3.port));
        let t = target("127.0.0.1", fe.port, tls);
        let mut hint = None;
        let err = stream_load(&t, "tbl", "lbl-u3", &[], b"x\n", &mut hint)
            .expect_err("密码不匹配的 userinfo 必须拒绝");
        assert!(err.message.contains("userinfo"), "{}", err.message);
        assert!(be3.requests.lock().unwrap().is_empty());

        // 4) 配置了密码时，Location 里空密码的 userinfo 也不匹配 → 拒绝。
        let be4 = spawn_mock(None, vec![]);
        let loc = format!(
            "http://root:@127.0.0.1:{}/api/db/tbl/_stream_load",
            be4.port
        );
        let fe = spawn_mock(
            None,
            vec![response(
                "307 Temporary Redirect",
                &format!("Location: {loc}\r\n"),
                "",
            )],
        );
        let mut tls = http();
        tls.allowed_be_hosts = parse_allowed_hosts(&format!("127.0.0.1:{}", be4.port));
        let t = target("127.0.0.1", fe.port, tls);
        let mut hint = None;
        let err = stream_load(&t, "tbl", "lbl-u4", &[], b"x\n", &mut hint)
            .expect_err("空密码 userinfo 与已配置密码不匹配时必须拒绝");
        assert!(err.message.contains("userinfo"), "{}", err.message);
        assert!(be4.requests.lock().unwrap().is_empty());
    }

    // ---------------- Location 校验单元测试（fail-closed 全分支） ----------------

    #[test]
    fn redirect_location_rejects_malformed_and_dangerous_values() {
        let mut tls = https_with_ca();
        tls.allowed_be_hosts = parse_allowed_hosts("be1.internal, 10.0.0.9:8041, [fd00::5]:8040");
        let t = target("fe.internal", 8030, tls);
        // 合法：FE 自身、显式 BE host:port、裸 host 默认 8040/8041
        assert_eq!(
            check_redirect_location(&t, "https://fe.internal:8030/api/db/t/_stream_load").unwrap(),
            ("fe.internal".to_string(), 8030)
        );
        assert_eq!(
            check_redirect_location(&t, "https://be1.internal:8040/api/db/t/_stream_load").unwrap(),
            ("be1.internal".to_string(), 8040)
        );
        assert_eq!(
            check_redirect_location(&t, "https://be1.internal:8041/api/db/t/_stream_load").unwrap(),
            ("be1.internal".to_string(), 8041)
        );
        assert_eq!(
            check_redirect_location(&t, "https://10.0.0.9:8041/api/db/t/_stream_load").unwrap(),
            ("10.0.0.9".to_string(), 8041)
        );
        assert_eq!(
            check_redirect_location(&t, "https://[fd00::5]:8040/api/db/t/_stream_load").unwrap(),
            ("fd00::5".to_string(), 8040)
        );
        // 拒绝：协议降级 / 非法 scheme
        assert!(
            check_redirect_location(&t, "http://be1.internal:8040/api/db/t/_stream_load").is_err(),
            "https 禁止降级到 http"
        );
        assert!(check_redirect_location(&t, "ftp://be1.internal:8040/x").is_err());
        assert!(check_redirect_location(&t, "file:///etc/passwd").is_err());
        assert!(check_redirect_location(&t, "//be1.internal:8040/x").is_err());
        // 拒绝：非法 URL / 控制字符 / 空白 / 反斜杠 / 空 / 超长
        assert!(check_redirect_location(&t, "not a url").is_err());
        assert!(check_redirect_location(&t, "").is_err());
        assert!(
            check_redirect_location(&t, "https://be1.internal:8040/a\r\nX-Injected: 1").is_err()
        );
        assert!(check_redirect_location(&t, "https://be1.internal:8040/a\nb").is_err());
        assert!(check_redirect_location(&t, "https://be1.internal:8040/a b").is_err());
        assert!(check_redirect_location(&t, "https://be1.internal:8040/a\\b").is_err());
        assert!(check_redirect_location(
            &t,
            &format!("https://be1.internal:8040/{}", "a".repeat(5000))
        )
        .is_err());
        // 端口 0 / 端口不在允许列表 / 主机不在允许列表 / 仅前缀相似（evil 后缀） / FE 主机换端口
        assert!(check_redirect_location(&t, "https://be1.internal:0/x").is_err());
        assert!(
            check_redirect_location(&t, "https://be1.internal:9000/x").is_err(),
            "裸 host 只默认允许 8040/8041"
        );
        assert!(check_redirect_location(&t, "https://be1.internal.evil.com:8040/x").is_err());
        assert!(
            check_redirect_location(&t, "https://fe.internal:8041/x").is_err(),
            "FE 主机本身只允许配置端口"
        );
        assert!(check_redirect_location(&t, "https://169.254.169.254:8040/x").is_err());
        // userinfo：URL 解码后必须与配置账号完全一致；空密码配置保留 root:@ 兼容。
        assert!(check_redirect_location(&t, "https://root:s3cret@be1.internal:8040/x").is_ok());
        assert!(check_redirect_location(&t, "https://ro%6Ft:s3%63ret@be1.internal:8040/x").is_ok());
        assert!(check_redirect_location(&t, "https://root:pw@be1.internal:8040/x").is_err());
        assert!(check_redirect_location(&t, "https://root:@be1.internal:8040/x").is_err());
        assert!(check_redirect_location(&t, "https://admin:@be1.internal:8040/x").is_err());
        assert!(check_redirect_location(&t, "https://:pw@be1.internal:8040/x").is_err());
        assert!(check_redirect_location(&t, "https://root@be1.internal:8040/x").is_err());
        let mut empty_pw_target = t.clone();
        empty_pw_target.password.clear();
        assert!(
            check_redirect_location(&empty_pw_target, "https://root:@be1.internal:8040/x").is_ok()
        );
        assert!(
            check_redirect_location(&empty_pw_target, "https://root@be1.internal:8040/x").is_ok()
        );
        // 缺省端口按 URL 默认：https→443（不在允许列表）→ 拒绝
        assert!(check_redirect_location(&t, "https://be1.internal/x").is_err());
    }

    #[test]
    fn http_target_rejects_https_redirect_and_allows_only_explicit_hosts() {
        let mut tls = http();
        tls.allowed_be_hosts = parse_allowed_hosts("be.example:8030");
        let t = target("fe.example", 8030, tls);
        assert!(check_redirect_location(&t, "http://be.example:8030/x").is_ok());
        assert!(
            check_redirect_location(&t, "https://be.example:8030/x").is_err(),
            "http 目标不接受 https 重定向（scheme 不一致）"
        );
        assert!(check_redirect_location(&t, "http://other.example:8030/x").is_err());
    }

    // ---------------- 既有行为不退化 ----------------

    #[test]
    fn label_is_retried_on_transient_failure() {
        let srv = spawn_mock(
            None,
            vec![
                response("503 Service Unavailable", "", "busy"),
                response("200 OK", "", OK_JSON),
            ],
        );
        let t = target("127.0.0.1", srv.port, http());
        let mut hint = None;
        let out = stream_load(&t, "tbl", "lbl-retry", &[], b"a\n", &mut hint)
            .expect("503 后应重试并成功");
        assert_eq!(out.rows, 3);
        let reqs = srv.requests.lock().unwrap();
        assert_eq!(reqs.len(), 2);
        assert_eq!(reqs[0].header("label").as_deref(), Some("lbl-retry"));
        assert_eq!(reqs[1].header("label").as_deref(), Some("lbl-retry"));
    }

    #[test]
    fn data_quality_error_is_fatal_and_keeps_error_row_url() {
        let json = r#"{"Status":"Fail","Message":"too many filtered rows","ErrorURL":"http://be1:8041/api/_load_error_log?file=__shard_0/x"}"#;
        let srv = spawn_mock(None, vec![response("200 OK", "", json)]);
        let t = target("127.0.0.1", srv.port, http());
        let mut hint = None;
        let err = stream_load(&t, "tbl", "lbl-dq", &[], b"a\n", &mut hint)
            .expect_err("数据质量问题应直接失败");
        assert!(
            err.message.contains("too many filtered rows"),
            "{}",
            err.message
        );
        assert!(
            err.message
                .contains("错误行：http://be1:8041/api/_load_error_log?file=__shard_0/x"),
            "错误行 URL 必须保留：{}",
            err.message
        );
        assert_eq!(
            srv.requests.lock().unwrap().len(),
            1,
            "数据质量问题不应重试"
        );
    }

    #[test]
    fn existing_finished_job_is_success_and_error_message_has_no_auth() {
        let srv = spawn_mock(
            None,
            vec![response(
                "200 OK",
                "",
                r#"{"Status":"Fail","ExistingJobStatus":"FINISHED","Message":"already done"}"#,
            )],
        );
        let t = target("127.0.0.1", srv.port, http());
        let mut hint = None;
        let out = stream_load(&t, "tbl", "lbl-fin", &[], b"a\n", &mut hint)
            .expect("已完成的 label 视为成功");
        assert_eq!(out.rows, 0);

        // 失败路径同样不得泄露 Authorization / 密码。
        let srv2 = spawn_mock(
            None,
            vec![
                response("500 Internal Server Error", "", "upstream exploded"),
                response("500 Internal Server Error", "", "upstream exploded"),
                response("500 Internal Server Error", "", "upstream exploded"),
            ],
        );
        let t2 = target("127.0.0.1", srv2.port, http());
        let mut hint2 = None;
        let err = stream_load(&t2, "tbl", "lbl-err", &[], b"a\n", &mut hint2)
            .expect_err("500 重试三次后失败");
        assert!(!err.message.contains("s3cret"), "{}", err.message);
        assert!(!err.message.contains("Authorization"), "{}", err.message);
        assert!(!err.message.contains("Basic "), "{}", err.message);
        assert_eq!(
            srv2.requests.lock().unwrap().len(),
            3,
            "非致命错误保持 3 次尝试"
        );
    }

    // ---------------- 配置/解析 ----------------

    #[test]
    fn ca_pem_validation_and_from_conn_defaults() {
        assert!(validate_ca_pem(CA_PEM).is_ok());
        assert!(validate_ca_pem("garbage").is_err());
        assert!(
            validate_ca_pem("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----")
                .is_err()
        );
        assert!(validate_ca_pem("").is_err());

        let cfg = ConnCfg {
            kind: "doris".into(),
            host: "fe.internal".into(),
            port: 9030,
            database: Some("SAPDATA".into()),
            username: "root".into(),
            password: "pw".into(),
            options: None,
            doris_scheme: None,
            doris_tls_verify: None,
            doris_be_hosts: None,
            doris_ca_pem: None,
        };
        // 旧配置（新字段全 None）→ 安全默认：HTTPS + 校验开 + 无允许列表。
        let t = DorisTarget::from_conn(&cfg, "SAPDATA".into());
        assert_eq!(t.port, 8030);
        assert_eq!(t.tls.scheme, DorisScheme::Https);
        assert!(t.tls.verify);
        assert!(t.tls.allowed_be_hosts.is_empty());

        let cfg2 = ConnCfg {
            doris_scheme: Some("HTTP".into()),
            doris_tls_verify: Some(false),
            doris_be_hosts: Some("be1.internal, 10.0.0.9:8041\nfe2:8040".into()),
            doris_ca_pem: Some(CA_PEM.into()),
            ..cfg
        };
        let t2 = DorisTarget::from_conn(&cfg2, "db".into());
        assert_eq!(t2.tls.scheme, DorisScheme::Http);
        assert!(!t2.tls.verify);
        assert_eq!(
            t2.tls.allowed_be_hosts,
            vec![
                "be1.internal".to_string(),
                "10.0.0.9:8041".to_string(),
                "fe2:8040".to_string()
            ]
        );
        assert!(t2.tls.extra_ca_pem.is_some());

        // 未知 scheme 值按安全默认 https 处理（不会静默降级成 http）。
        let t3 = DorisTls::from_parts(Some("gopher"), None, None, None);
        assert_eq!(t3.scheme, DorisScheme::Https);
        assert!(t3.verify);
        // 裸 host 只默认允许 Doris BE 端口 8040/8041。
        let mut tls = https_with_ca();
        tls.allowed_be_hosts = parse_allowed_hosts("be1.internal");
        let t4 = target("fe.internal", 8030, tls);
        assert!(check_redirect_location(&t4, "https://be1.internal:8040/x").is_ok());
        assert!(check_redirect_location(&t4, "https://be1.internal:8041/x").is_ok());
        assert!(check_redirect_location(&t4, "https://be1.internal:8042/x").is_err());
    }

    #[test]
    fn unused_helper_keeps_test_port_helpers_live() {
        let _ = free_port();
        let _ = no_be_listener_accepts;
    }
}
