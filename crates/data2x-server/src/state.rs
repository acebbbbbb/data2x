#[cfg(any(feature = "svc_control", feature = "svc_executor"))]
use crate::engine::seatunnel::StClient;
use axum::http::HeaderMap;
use sqlx::SqlitePool;
#[cfg(any(feature = "svc_control", feature = "svc_executor"))]
use std::collections::HashSet;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
#[cfg(any(feature = "svc_control", feature = "svc_executor"))]
use tokio::sync::{Mutex, Semaphore};

#[derive(Debug, Clone)]
pub struct Settings {
    /// 引擎：native（直连 stream load）| seatunnel（旧通路，保留可回退）
    pub engine: String,
    /// SeaTunnel REST 地址
    pub st_url: String,
    /// 生成配置落盘目录
    pub work_dir: String,
    /// 单表失败重试次数
    pub retries: u32,
    /// 轮询间隔
    pub poll_ms: u64,
    /// 失败告警 webhook
    pub webhook: Option<String>,
    pub webhook_kind: String,
    /// 全局告警策略：fail（仅失败）| always（成功也发）
    pub webhook_on: String,
    /// 同时进行的运行数上限
    pub max_runs: usize,
    /// 本进程的角色：all（单体）/ control / executor / notify / dataapi / modeling
    pub role: String,
    /// 服务间调用的共享令牌（`x-d2x-token`）。生产/拆分部署必须显式配置高熵随机值；
    /// 只有显式 `DATA2X_DEV_MODE=1` 的本机单体开发才会启动时生成一次性随机值。
    /// 具体规则见 `internal_auth`（SEC-01）。
    pub internal_token: String,
    /// 同步执行器地址；为空表示本进程内直接执行（单体模式）。
    /// 设了它，控制面的「启动运行」就变成一次 HTTP 调用，执行不再占用控制面进程。
    pub executor_url: Option<String>,
    /// 通知服务地址；为空表示本进程内直接投递。
    pub notify_url: Option<String>,
    /// 探活要问的下游服务（拆分部署用）。单体模式为空。
    pub deps: Vec<Dep>,
    /// 是否启用登录鉴权（`DATA2X_AUTH=off` 可关，本地/内网联调用）
    pub auth_on: bool,
    /// 会话有效期（小时）
    pub session_hours: i64,
}

/// 一个下游服务的探活目标。
#[derive(Debug, Clone)]
pub struct Dep {
    pub name: String,
    pub url: String,
}

impl Settings {
    /// 读取配置并执行启动期强校验（内部令牌等），失败返回可读错误。
    ///
    /// `default_role` 是二进制传入的角色（`boot::init`）；`DATA2X_ROLE` 非空时优先。
    pub fn from_env_with_role(default_role: &str) -> anyhow::Result<Self> {
        let get = |k: &str, d: &str| std::env::var(k).unwrap_or_else(|_| d.to_string());
        let env_role = get("DATA2X_ROLE", "").trim().to_ascii_lowercase();
        let role = if env_role.is_empty() {
            default_role.trim().to_ascii_lowercase()
        } else {
            env_role
        };
        let executor_url = non_empty("DATA2X_EXECUTOR_URL");
        let notify_url = non_empty("DATA2X_NOTIFY_URL");
        let deps = parse_deps(&get("DATA2X_DEPS", ""), &executor_url, &notify_url);
        let has_downstream = executor_url.is_some() || notify_url.is_some() || !deps.is_empty();
        let dev_mode = crate::internal_auth::parse_dev_mode(
            std::env::var(crate::internal_auth::ENV_DEV_MODE)
                .ok()
                .as_deref(),
        )?;
        let auth_on = !matches!(
            get("DATA2X_AUTH", "on").to_ascii_lowercase().as_str(),
            "off" | "0" | "false" | "no"
        );
        // P1-08：认证关闭只允许「显式 DATA2X_DEV_MODE=1 + 单进程 role=all + loopback 监听」。
        // 配置错误必须在日志/开库/建号之前失败；错误里只出现变量名、角色、地址，不含任何密钥。
        if !auth_on {
            let addr = std::env::var("DATA2X_ADDR").ok();
            validate_auth_off(&role, dev_mode, has_downstream, addr.as_deref())
                .map_err(anyhow::Error::msg)?;
        }
        // P2-03：可信代理 CIDR 列表在启动期校验；写错一项直接拒绝启动，运行期 fail-closed 为「不信任任何代理」。
        parse_trusted_proxies(&get("DATA2X_TRUSTED_PROXIES", "")).map_err(anyhow::Error::msg)?;
        let resolved = crate::internal_auth::resolve_internal_token(
            std::env::var(crate::internal_auth::ENV_INTERNAL_TOKEN)
                .ok()
                .as_deref(),
            &role,
            dev_mode,
            has_downstream,
        )?;
        Ok(Self {
            engine: get("DATA2X_ENGINE", "native").to_ascii_lowercase(),
            st_url: get("DATA2X_ST_URL", "http://127.0.0.1:8080"),
            work_dir: get("DATA2X_WORK", "data/runs"),
            retries: get("DATA2X_RETRIES", "1").parse().unwrap_or(1),
            poll_ms: get("DATA2X_POLL_MS", "5000").parse().unwrap_or(5000),
            webhook: std::env::var("DATA2X_WEBHOOK")
                .ok()
                .filter(|s| !s.is_empty()),
            webhook_kind: get("DATA2X_WEBHOOK_KIND", "dingtalk"),
            webhook_on: get("DATA2X_WEBHOOK_ON", "fail"),
            max_runs: get("DATA2X_MAX_RUNS", "6").parse().unwrap_or(6),
            role,
            internal_token: resolved.token,
            deps,
            auth_on,
            session_hours: get("DATA2X_SESSION_HOURS", "168").parse().unwrap_or(168),
            executor_url,
            notify_url,
        })
    }

    /// 兼容旧调用：按单体角色 `all` 读取配置。
    pub fn from_env() -> anyhow::Result<Self> {
        Self::from_env_with_role("all")
    }
}

/// 解析 `DATA2X_DEPS`：`name=url` 逗号分隔（也接受裸 URL，名字取主机名）。
///
/// 再自动补上 `DATA2X_EXECUTOR_URL` / `DATA2X_NOTIFY_URL`——那两个变量先于
/// 拆分部署就有，直接复用，不要求运维在两处重复写同一个地址。
fn parse_deps(raw: &str, executor_url: &Option<String>, notify_url: &Option<String>) -> Vec<Dep> {
    let mut out: Vec<Dep> = Vec::new();
    for item in raw.split(',') {
        let item = item.trim();
        if item.is_empty() {
            continue;
        }
        let (name, url) = match item.split_once('=') {
            Some((n, u)) => (n.trim().to_string(), u.trim().to_string()),
            None => (host_of(item), item.to_string()),
        };
        if url.is_empty() {
            continue;
        }
        out.push(Dep { name, url });
    }
    let add = |name: &str, url: &Option<String>, out: &mut Vec<Dep>| {
        if let Some(u) = url {
            if !out.iter().any(|d| d.name == name) {
                out.push(Dep {
                    name: name.to_string(),
                    url: u.clone(),
                });
            }
        }
    };
    add("executor", executor_url, &mut out);
    add("notify", notify_url, &mut out);
    out
}

/// `http://d2x-executor:8791` → `d2x-executor`；解析不出来就给 `svc`。
fn host_of(url: &str) -> String {
    url.split("://")
        .nth(1)
        .unwrap_or(url)
        .split(['/', ':'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("svc")
        .to_string()
}

/// 环境变量「设了但为空白」等同于没设：配置里写 `DATA2X_EXECUTOR_URL=` 很常见，
/// 直接 `Some("")` 会拼出 `http:///internal/...` 这种非法 URL。
fn non_empty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

// ───────────────────────── P1-08 认证关闭的启动闸门 ─────────────────────────

/// `DATA2X_AUTH=off` 的唯一合法形态：显式 `DATA2X_DEV_MODE=1`、单进程 `role=all`（未配置
/// 任何下游服务地址）、并且监听地址是 loopback（`127.0.0.0/8`、`::1`、`localhost`）。
///
/// 任何一条不满足都拒绝启动：错误只说明哪条不满足（变量名/角色/地址），不含令牌或口令。
/// `listen_addr` 为 `None` 表示没有显式配置 `DATA2X_ADDR`——各二进制的默认监听地址都是
/// `0.0.0.0:xxxx`，不能默认放行。
pub fn validate_auth_off(
    role: &str,
    dev_mode: bool,
    has_downstream: bool,
    listen_addr: Option<&str>,
) -> Result<(), String> {
    if role != "all" || has_downstream {
        return Err(format!(
            "DATA2X_AUTH=off 只允许单进程本地开发（role=all 且未配置 DATA2X_EXECUTOR_URL / DATA2X_NOTIFY_URL / DATA2X_DEPS）；当前 role={role} 属于拆分部署，拆分/生产环境必须保持认证开启"
        ));
    }
    if !dev_mode {
        return Err(
            "DATA2X_AUTH=off 仅允许显式 DATA2X_DEV_MODE=1 的本机开发；生产部署或未显式开启开发模式时必须保持认证开启（请移除 DATA2X_AUTH=off）"
                .to_string(),
        );
    }
    match listen_addr {
        Some(addr) if is_loopback_bind(addr) => Ok(()),
        Some(addr) => Err(format!(
            "DATA2X_AUTH=off 只允许监听 loopback 地址（如 127.0.0.1:8787 或 [::1]:8787）；当前 DATA2X_ADDR={addr} 不是 loopback，已拒绝启动"
        )),
        None => Err(
            "DATA2X_AUTH=off 必须显式把 DATA2X_ADDR 设为 loopback 地址（如 127.0.0.1:8787）；默认监听 0.0.0.0 会暴露到局域网/公网，已拒绝启动"
                .to_string(),
        ),
    }
}

/// 监听地址是否只绑定 loopback。解析不出来的一律按「不是 loopback」处理（fail-closed）。
pub fn is_loopback_bind(addr: &str) -> bool {
    let addr = addr.trim();
    if addr.is_empty() {
        return false;
    }
    if let Ok(sa) = addr.parse::<SocketAddr>() {
        return sa.ip().is_loopback();
    }
    // host:port 形式（host 可以是 localhost、IPv4 或 [::1] / ::1）。
    let Some((host, port)) = addr.rsplit_once(':') else {
        return false;
    };
    if port.is_empty() || port.parse::<u16>().is_err() {
        return false;
    }
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host.parse::<IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

// ───────────────────────── P2-03 可信代理与客户端 IP ─────────────────────────

/// 一个 CIDR 段（`DATA2X_TRUSTED_PROXIES` 的一项，如 `10.0.0.0/8`、`127.0.0.1/32`、`::1/128`）。
/// 不写前缀长度时按单个主机（/32 或 /128）处理。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cidr {
    addr: IpAddr,
    prefix: u8,
}

impl Cidr {
    pub fn parse(s: &str) -> Result<Cidr, String> {
        let s = s.trim();
        let (ip_part, prefix_part) = match s.split_once('/') {
            Some((a, b)) => (a.trim(), Some(b.trim())),
            None => (s, None),
        };
        let addr: IpAddr = ip_part
            .parse()
            .map_err(|_| format!("DATA2X_TRUSTED_PROXIES 含非法项 {s:?}：不是合法的 IP/CIDR"))?;
        let bits: u8 = match addr {
            IpAddr::V4(_) => 32,
            IpAddr::V6(_) => 128,
        };
        let prefix = match prefix_part {
            Some(p) => p.parse::<u8>().map_err(|_| {
                format!("DATA2X_TRUSTED_PROXIES 含非法项 {s:?}：前缀长度不是 0-{bits} 的整数")
            })?,
            None => bits,
        };
        if prefix > bits {
            return Err(format!(
                "DATA2X_TRUSTED_PROXIES 含非法项 {s:?}：前缀长度不能超过 {bits}"
            ));
        }
        Ok(Cidr {
            addr: addr.to_canonical(),
            prefix,
        })
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        let net = self.addr.to_canonical();
        let ip = ip.to_canonical();
        match (net, ip) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => {
                let mask = if self.prefix == 0 {
                    0
                } else {
                    u32::MAX << (32 - u32::from(self.prefix))
                };
                (u32::from(net) & mask) == (u32::from(ip) & mask)
            }
            (IpAddr::V6(net), IpAddr::V6(ip)) => {
                let mask = if self.prefix == 0 {
                    0
                } else {
                    u128::MAX << (128 - u32::from(self.prefix))
                };
                (u128::from(net) & mask) == (u128::from(ip) & mask)
            }
            _ => false,
        }
    }
}

/// 解析 `DATA2X_TRUSTED_PROXIES`：逗号分隔的 CIDR 列表；空白项忽略。空列表 = 不信任任何代理。
pub fn parse_trusted_proxies(raw: &str) -> Result<Vec<Cidr>, String> {
    let mut out = Vec::new();
    for item in raw.split(',') {
        let item = item.trim();
        if item.is_empty() {
            continue;
        }
        out.push(Cidr::parse(item)?);
    }
    Ok(out)
}

/// 运行期读取可信代理列表。配置非法时按空列表（不信任任何代理）处理——启动期已经校验过。
pub fn trusted_proxies_from_env() -> Vec<Cidr> {
    parse_trusted_proxies(&std::env::var("DATA2X_TRUSTED_PROXIES").unwrap_or_default())
        .unwrap_or_default()
}

/// 解析审计/限流用的客户端 IP。
///
/// 默认只取 TCP 对端（socket peer）地址，**不采信**任何转发头：`X-Forwarded-For` /
/// `X-Real-IP` 可被客户端随意伪造。只有对端本身落在显式配置的可信代理 CIDR
/// （`DATA2X_TRUSTED_PROXIES`）内时，才解析转发头：
///
/// - `X-Forwarded-For` 按 RFC 7239 习惯是 `client, proxy1, proxy2`（左→右离客户端越来越近）。
///   从右往左走：当前地址是可信代理就继续看左边一个 hop；遇到第一个**不可信**的 hop
///   就把它当作客户端 IP 并停止（左边更靠左的值是客户端自己能伪造的，不再采信）。
/// - 没有 `X-Forwarded-For` 时才看 `X-Real-IP`（单一值，由可信代理写入）。
/// - 中间任何一项不是合法 IP、或没有 `ConnectInfo`（`peer=None`）时 fail-closed：
///   返回最后一个仍可信的地址 / `"unknown"`，绝不把任意字符串当 IP。
pub fn resolve_client_ip(peer: Option<IpAddr>, headers: &HeaderMap) -> String {
    resolve_client_ip_with(peer, headers, &trusted_proxies_from_env())
}

/// [`resolve_client_ip`] 的纯函数版本（可信代理列表显式传入，便于单测）。
pub fn resolve_client_ip_with(
    peer: Option<IpAddr>,
    headers: &HeaderMap,
    trusted: &[Cidr],
) -> String {
    let Some(peer) = peer else {
        return "unknown".to_string();
    };
    let peer = peer.to_canonical();
    let is_trusted = |ip: IpAddr| trusted.iter().any(|c| c.contains(ip));
    if !is_trusted(peer) {
        // 对端不是可信代理：无论带什么转发头都只认 socket 对端。
        return peer.to_string();
    }
    let xff = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(xff) = xff {
        let mut current = peer;
        for hop in xff.rsplit(',').map(str::trim).filter(|s| !s.is_empty()) {
            if !is_trusted(current) {
                break;
            }
            match hop.parse::<IpAddr>() {
                Ok(ip) => current = ip.to_canonical(),
                Err(_) => break,
            }
        }
        return current.to_string();
    }
    if let Some(ip) = headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<IpAddr>().ok())
    {
        return ip.to_canonical().to_string();
    }
    peer.to_string()
}

#[derive(Clone)]
pub struct AppState {
    pub db: SqlitePool,
    #[cfg(any(feature = "svc_control", feature = "svc_executor"))]
    pub st: StClient,
    /// 原生直连引擎的在跑任务
    #[cfg(any(feature = "svc_control", feature = "svc_executor"))]
    pub native: Arc<crate::engine::native::Hub>,
    #[cfg(any(feature = "svc_control", feature = "svc_executor"))]
    pub running: Arc<Mutex<HashSet<i64>>>,
    /// 全局并发闸门：同时最多 max_runs 个运行
    #[cfg(any(feature = "svc_control", feature = "svc_executor"))]
    pub sem: Arc<Semaphore>,
    /// 资源互斥闸门：同一个 (源库, 目标库) 同一时刻只跑一个同步。
    /// 为什么不是纯队列：同步没有「正在执行」这一列可查（它是内存里的一次长任务），
    /// 重启、崩溃都会留下幽灵锁，所以这里只做互斥，排队由 job_status 的 WAITING 表达。
    #[cfg(any(feature = "svc_control", feature = "svc_executor"))]
    pub gate: Arc<crate::engine::resource::Gate>,
    /// 对外接口限流（每 Key 一个令牌桶）+ 每日配额
    #[cfg(any(feature = "svc_control", feature = "svc_dataapi"))]
    pub limiter: Arc<crate::engine::ratelimit::Limiter>,
    pub cfg: Arc<Settings>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_deps_reads_name_url_pairs() {
        let deps = parse_deps(
            "executor=http://d2x-executor:8791,notify=http://d2x-notify:8792",
            &None,
            &None,
        );
        assert_eq!(deps.len(), 2);
        assert_eq!(deps[0].name, "executor");
        assert_eq!(deps[0].url, "http://d2x-executor:8791");
    }

    #[test]
    fn parse_deps_accepts_bare_urls_and_skips_blanks() {
        let deps = parse_deps(" http://10.0.0.5:8791 , ,", &None, &None);
        assert_eq!(deps.len(), 1);
        assert_eq!(deps[0].name, "10.0.0.5");
    }

    #[test]
    fn parse_deps_appends_legacy_urls_without_duplicates() {
        let ex = Some("http://127.0.0.1:8791".to_string());
        let nt = Some("http://127.0.0.1:8792".to_string());
        let deps = parse_deps("executor=http://executor:8791", &ex, &nt);
        let names: Vec<&str> = deps.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, vec!["executor", "notify"]);
        // 显式写在 DATA2X_DEPS 里的地址优先，不被旧变量覆盖
        assert_eq!(deps[0].url, "http://executor:8791");
    }

    // ---- P1-08：auth off 启动闸门 ----

    #[test]
    fn auth_off_requires_dev_mode_all_role_and_loopback() {
        // 唯一合法形态：dev + 单体 + loopback（IPv4 / IPv6 / localhost）。
        for addr in [
            "127.0.0.1:8787",
            "127.0.0.2:8787",
            "[::1]:8787",
            "localhost:8787",
        ] {
            assert!(
                validate_auth_off("all", true, false, Some(addr)).is_ok(),
                "{addr} 是 loopback，应允许"
            );
        }
        // 非 dev：即使 role=all + loopback 也拒绝。
        let e = validate_auth_off("all", false, false, Some("127.0.0.1:8787")).unwrap_err();
        assert!(
            e.contains("DATA2X_DEV_MODE") && e.contains("DATA2X_AUTH=off"),
            "非 dev 的拒绝原因要可读: {e}"
        );
        // 拆分角色（或配置了下游地址）一律拒绝，即使开了 dev + loopback。
        for role in ["control", "executor", "notify", "dataapi", "modeling"] {
            let e = validate_auth_off(role, true, false, Some("127.0.0.1:8787")).unwrap_err();
            assert!(e.contains("拆分") && e.contains(role), "{role}: {e}");
        }
        let e = validate_auth_off("all", true, true, Some("127.0.0.1:8787")).unwrap_err();
        assert!(e.contains("拆分"), "配置了下游服务地址视同拆分部署: {e}");
        // 非 loopback / 未显式配置地址（默认 0.0.0.0）/ 任意地址 fail-closed。
        for addr in [
            "0.0.0.0:8787",
            "[::]:8787",
            ":8787",
            "10.0.0.5:8787",
            "example.com:8787",
            "127.0.0.1",
        ] {
            let e = validate_auth_off("all", true, false, Some(addr)).unwrap_err();
            assert!(e.contains("loopback"), "{addr}: {e}");
        }
        let e = validate_auth_off("all", true, false, None).unwrap_err();
        assert!(e.contains("DATA2X_ADDR") && e.contains("loopback"), "{e}");
    }

    #[test]
    fn loopback_bind_detection_is_strict() {
        assert!(is_loopback_bind("127.0.0.1:8787"));
        assert!(is_loopback_bind("127.10.20.30:1"));
        assert!(is_loopback_bind("[::1]:8787"));
        assert!(is_loopback_bind("localhost:8787"));
        assert!(is_loopback_bind("LOCALHOST:8787"));
        for bad in [
            "0.0.0.0:8787",
            "[::]:8787",
            ":8787",
            "192.168.1.10:8787",
            "localhost",
            "localhost:notaport",
            "",
            "127.0.0.1:0:extra",
        ] {
            assert!(!is_loopback_bind(bad), "{bad:?} 不应判为 loopback");
        }
    }

    // ---- P2-03：可信代理 / 多级代理 / 防伪造 ----

    fn hdr(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(
                axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                axum::http::HeaderValue::from_str(v).unwrap(),
            );
        }
        h
    }

    fn trusted(raw: &str) -> Vec<Cidr> {
        parse_trusted_proxies(raw).unwrap()
    }

    #[test]
    fn cidr_parse_and_contains() {
        let c = Cidr::parse("10.0.0.0/8").unwrap();
        assert!(c.contains("10.1.2.3".parse().unwrap()));
        assert!(!c.contains("11.1.2.3".parse().unwrap()));
        let c = Cidr::parse("192.168.1.7").unwrap();
        assert!(c.contains("192.168.1.7".parse().unwrap()));
        assert!(!c.contains("192.168.1.8".parse().unwrap()));
        let all = Cidr::parse("0.0.0.0/0").unwrap();
        assert!(all.contains("203.0.113.1".parse().unwrap()));
        let v6 = Cidr::parse("::1/128").unwrap();
        assert!(v6.contains("::1".parse().unwrap()));
        assert!(!v6.contains("::2".parse().unwrap()));
        assert!(!v6.contains("127.0.0.1".parse().unwrap()));
        // IPv4-mapped IPv6 与 IPv4 视为同一地址。
        assert!(Cidr::parse("127.0.0.1/32")
            .unwrap()
            .contains("::ffff:127.0.0.1".parse().unwrap()));
        // 注意：空串/纯空白/逗号分隔里的空项按「空列表」处理（见下方断言），不算非法项。
        for bad in ["abc", "10.0.0.0/33", "10.0.0.0/-1", "::1/129", "10.0.0.0/x"] {
            assert!(parse_trusted_proxies(bad).is_err(), "{bad:?} 应解析失败");
        }
        assert!(
            parse_trusted_proxies(" 10.0.0.0/8 , ,127.0.0.1/32 ")
                .unwrap()
                .len()
                == 2
        );
        assert!(parse_trusted_proxies("").unwrap().is_empty());
    }

    #[test]
    fn untrusted_peer_ignores_forwarded_headers() {
        let t = trusted("10.0.0.0/8");
        let h = hdr(&[
            ("x-forwarded-for", "203.0.113.9, 198.51.100.1"),
            ("x-real-ip", "198.51.100.2"),
        ]);
        // 对端 203.0.113.50 不在可信代理里 → 只记录 socket 对端，伪造头全部不采信。
        assert_eq!(
            resolve_client_ip_with(Some("203.0.113.50".parse().unwrap()), &h, &t),
            "203.0.113.50"
        );
        // 不配置可信代理（默认）时同样不采信任何头。
        assert_eq!(
            resolve_client_ip_with(Some("10.0.0.5".parse().unwrap()), &h, &[]),
            "10.0.0.5"
        );
        // 没有 ConnectInfo（单测裸 oneshot）→ unknown，不退回转发头。
        assert_eq!(resolve_client_ip_with(None, &h, &t), "unknown");
    }

    #[test]
    fn trusted_proxy_walks_xff_right_to_left_skipping_trusted_hops() {
        let t = trusted("10.0.0.0/8, 192.168.0.0/16");
        let peer: IpAddr = "10.0.0.5".parse().unwrap();
        // 单级代理：XFF 只有客户端。
        assert_eq!(
            resolve_client_ip_with(Some(peer), &hdr(&[("x-forwarded-for", "203.0.113.9")]), &t),
            "203.0.113.9"
        );
        // 多级代理：client(203.0.113.9) → untrusted edge? 这里 203.0.113.9 是客户端，
        // 右往左：10.0.0.5(信) → 10.0.0.6(信) → 203.0.113.9(不信) 停 → 客户端。
        assert_eq!(
            resolve_client_ip_with(
                Some(peer),
                &hdr(&[("x-forwarded-for", "203.0.113.9, 10.0.0.6")]),
                &t
            ),
            "203.0.113.9"
        );
        // 客户端伪造最左侧：真实客户端 203.0.113.9 由最右的可信代理追加；
        // 左边多出来的 1.1.1.1 是客户端自己写的，必须忽略。
        assert_eq!(
            resolve_client_ip_with(
                Some(peer),
                &hdr(&[(
                    "x-forwarded-for",
                    "1.1.1.1, 203.0.113.9, 10.0.0.6, 192.168.1.7"
                )]),
                &t
            ),
            "203.0.113.9"
        );
        // 最右侧 hop 不可信：它就是客户端（或客户端伪造值），直接返回它。
        assert_eq!(
            resolve_client_ip_with(
                Some(peer),
                &hdr(&[("x-forwarded-for", "1.1.1.1, 203.0.113.9")]),
                &t
            ),
            "203.0.113.9"
        );
        // 整条链都是可信代理：返回最左侧地址。
        assert_eq!(
            resolve_client_ip_with(
                Some(peer),
                &hdr(&[("x-forwarded-for", "10.1.1.1, 10.2.2.2")]),
                &t
            ),
            "10.1.1.1"
        );
        // 最右侧 hop 不是合法 IP：无法判断，停在仍可信的对端，不采信更左的值。
        assert_eq!(
            resolve_client_ip_with(
                Some(peer),
                &hdr(&[("x-forwarded-for", "203.0.113.9, not-an-ip")]),
                &t
            ),
            "10.0.0.5"
        );
        // 最右侧合法、但左边是垃圾：已经遇到不可信客户端即停，不受更左垃圾影响。
        assert_eq!(
            resolve_client_ip_with(
                Some(peer),
                &hdr(&[("x-forwarded-for", "garbage, 203.0.113.9")]),
                &t
            ),
            "203.0.113.9"
        );
        // 空 XFF → 回退 X-Real-IP。
        assert_eq!(
            resolve_client_ip_with(
                Some(peer),
                &hdr(&[("x-forwarded-for", "  "), ("x-real-ip", "198.51.100.7")]),
                &t
            ),
            "198.51.100.7"
        );
        // 没有 XFF 时用 X-Real-IP；非法值不采信。
        assert_eq!(
            resolve_client_ip_with(Some(peer), &hdr(&[("x-real-ip", "198.51.100.7")]), &t),
            "198.51.100.7"
        );
        assert_eq!(
            resolve_client_ip_with(Some(peer), &hdr(&[("x-real-ip", "not-an-ip")]), &t),
            "10.0.0.5"
        );
        // 没有任何转发头 → 对端地址。
        assert_eq!(
            resolve_client_ip_with(Some(peer), &hdr(&[]), &t),
            "10.0.0.5"
        );
    }
}
