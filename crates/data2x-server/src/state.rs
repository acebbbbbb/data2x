use crate::engine::seatunnel::StClient;
use sqlx::SqlitePool;
use std::collections::HashSet;
use std::sync::Arc;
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
            auth_on: !matches!(
                get("DATA2X_AUTH", "on").to_ascii_lowercase().as_str(),
                "off" | "0" | "false" | "no"
            ),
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

#[derive(Clone)]
pub struct AppState {
    pub db: SqlitePool,
    pub st: StClient,
    /// 原生直连引擎的在跑任务
    pub native: Arc<crate::engine::native::Hub>,
    pub running: Arc<Mutex<HashSet<i64>>>,
    /// 全局并发闸门：同时最多 max_runs 个运行
    pub sem: Arc<Semaphore>,
    /// 资源互斥闸门：同一个 (源库, 目标库) 同一时刻只跑一个同步。
    /// 为什么不是纯队列：同步没有「正在执行」这一列可查（它是内存里的一次长任务），
    /// 重启、崩溃都会留下幽灵锁，所以这里只做互斥，排队由 job_status 的 WAITING 表达。
    pub gate: Arc<crate::engine::resource::Gate>,
    /// 对外接口限流（每 Key 一个令牌桶）+ 每日配额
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
}
