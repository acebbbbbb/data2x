//! 进程启动/收尾的公共部分。
//!
//! 拆服务之后每个进程都要做同样的事：装日志、开库、解密、收尾孤儿运行、
//! 建 AppState、起 HTTP。这些如果复制六份，改一处就漏五处——所以提到这里。
//!
//! 每个进程的日志写自己的文件（`data/server-<role>.log`），否则多进程追加
//! 同一个文件会把日志行的边界搅乱。

use crate::state::{AppState, Settings};
use axum::http::{header, HeaderName, HeaderValue, Method};
use axum::Router;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;

/// 日志同时写 stdout 和文件。
///
/// 服务脱离终端在跑（计划任务 / 容器 / 关掉的那个命令行），stdout 没人接，
/// 只写 stdout 等于没有日志——上次进程被连带杀掉，事后连「几点死的」都查不到。
/// 文件打不开也不能让服务起不来：那就退化成只写 stdout。
#[derive(Clone)]
pub struct TeeWriter(Arc<std::sync::Mutex<Option<std::fs::File>>>);

impl std::io::Write for TeeWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let _ = std::io::stdout().write_all(buf);
        if let Ok(mut g) = self.0.lock() {
            if let Some(f) = g.as_mut() {
                let _ = f.write_all(buf);
            }
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        let _ = std::io::stdout().flush();
        if let Ok(mut g) = self.0.lock() {
            if let Some(f) = g.as_mut() {
                let _ = f.flush();
            }
        }
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for TeeWriter {
    type Writer = TeeWriter;

    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

/// 打开 `<dir>/<name>`（追加）；超过 16 MB 先滚成 `.1`。
fn log_writer(dir: &std::path::Path, name: &str) -> TeeWriter {
    let file = (|| -> std::io::Result<std::fs::File> {
        std::fs::create_dir_all(dir)?;
        let path = dir.join(name);
        let big = std::fs::metadata(&path)
            .map(|m| m.len() > 16 * 1024 * 1024)
            .unwrap_or(false);
        if big {
            let _ = std::fs::rename(&path, dir.join(format!("{name}.1")));
        }
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
    })();
    TeeWriter(Arc::new(std::sync::Mutex::new(file.ok())))
}

/// 日志文件名：单体保持 `server.log`（140.59 和现有排障脚本都按这个名字找），
/// 其它角色写自己的。
fn log_name(role: &str) -> String {
    if role == "all" {
        "server.log".into()
    } else {
        format!("server-{role}.log")
    }
}

/// 初始化一个进程：日志、数据库、密钥、孤儿运行收尾、AppState。
///
/// `spawn_scheduler` 只有控制面（和单体）该为 true：定时器是「谁来决定要跑」，
/// 执行器只负责「跑」。两个进程都起定时器就会把每个任务触发两遍——
/// 虽然资源闸门能挡住并发，但会白白刷新 `last_run_at` 并制造一堆 SKIPPED。
pub async fn init(role: &str, spawn_scheduler: bool) -> anyhow::Result<AppState> {
    // SEC-01：配置校验必须先于日志、数据库、迁移等任何启动副作用。
    // 失败信息只说明原因（缺失/过短/占位/低熵），绝不包含令牌原文。
    let settings = Arc::new(Settings::from_env_with_role(role)?);

    let db_path = std::env::var("DATA2X_DB").unwrap_or_else(|_| {
        let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        base.join("data")
            .join("data2x.db")
            .to_string_lossy()
            .to_string()
    });
    let data_dir = std::path::Path::new(&db_path)
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."));

    // 日志初始化只能做一次；重复调用会 panic，所以这里先 try_init。
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,data2x_server=debug".into()),
        )
        .with_writer(log_writer(&data_dir, &log_name(role)))
        // 日志要能被 grep：ANSI 颜色码写进文件只会变成一堆 [2m [32m
        .with_ansi(false)
        .try_init();
    if crate::internal_auth::take_ephemeral_dev_active() {
        tracing::warn!(
            "[{role}] DATA2X_DEV_MODE=1 且未配置 DATA2X_INTERNAL_TOKEN：已生成本次进程专属的一次性内部令牌（重启即失效，仅限本机单进程开发）"
        );
    }
    // P1-04：纯环境变量配置的源库 TLS 降级（require / verify-ca / 显式 disable）在启动
    // 日志里立刻告警，不必等到第一条连接。连接级 options.tls_mode 由首次建连时 warn_once。
    crate::meta::tls::warn_downgraded_from_env();
    // DATA-02：生产（认证开启、非显式开发模式）却没开 Secure Cookie 时，启动日志必须
    // 醒目告警。默认 compose / quadlet 已设 DATA2X_COOKIE_SECURE=on；本地 HTTP 开发用
    // docker-compose.dev.yml（同时设 DATA2X_DEV_MODE=1），不要在生产手工关掉。
    let dev_mode = crate::internal_auth::parse_dev_mode(
        std::env::var(crate::internal_auth::ENV_DEV_MODE)
            .ok()
            .as_deref(),
    )
    .unwrap_or(false);
    if let Some(w) = insecure_cookie_warning(
        role,
        settings.auth_on,
        dev_mode,
        crate::api::auth::cookie_secure_enabled(),
    ) {
        tracing::warn!("{w}");
    }
    // P3-01：CORS 允许来源在开库/起监听前校验；配置非法直接拒绝启动，绝不静默放宽。
    let cors_cfg = CorsConfig::from_env(dev_mode).map_err(anyhow::Error::msg)?;
    if cors_cfg.allow_any {
        tracing::warn!(
            "[{role}] DATA2X_CORS_ALLOW_ANY 已启用（仅限显式 DATA2X_DEV_MODE=1 的本地开发）：将回显任意请求 Origin，生产环境禁止如此配置"
        );
    } else if !cors_cfg.origins.is_empty() {
        tracing::info!(
            "[{role}] CORS 允许来源（{} 个）：{}",
            cors_cfg.origins.len(),
            cors_cfg.origins.join(", ")
        );
    }

    let pool = crate::db::open(&db_path).await?;
    tracing::info!("[{role}] sqlite: {db_path}");
    // P2-07：旧版本的 app_session 存原始 token 明文。升级后只认 SHA-256 摘要，启动时
    // 主动清掉旧明文行（旧会话一律失效、需重新登录）；只记数量，不打印任何 token。
    let purged = crate::auth::purge_legacy_plaintext_sessions(&pool).await?;
    if purged > 0 {
        tracing::warn!(
            "[{role}] 已清除 {purged} 条旧版明文会话（仅存 SHA-256 摘要；相关登录态需重新登录）"
        );
    }
    crate::crypto::init(&db_path)?;
    let encrypted = crate::api::connections::migrate_passwords(&pool).await?;
    if encrypted > 0 {
        tracing::info!("[{role}] 已加密 {encrypted} 个历史明文连接密码");
    }
    // P1-01：不再「每个进程启动都全表回收 RUNNING」。只有承载执行器的角色
    // （all / executor）回收**租约已过期**的 run；dataapi/notify/modeling/control
    // 启动时不得改写任何活动运行。回收逻辑按 owner/lease 精确更新（见 engine::lease）。
    let reclaimed = crate::engine::lease::reconcile_for_role(&pool, &settings.role).await?;
    if !reclaimed.is_empty() {
        tracing::warn!(
            "[{role}] 启动租约回收：已过期 run {} 个、run_table {} 行、资源租约 {} 条（仅回收租约过期的 owner）",
            reclaimed.runs,
            reclaimed.tables,
            reclaimed.leases
        );
    }

    // 角色已在 Settings::from_env_with_role 内按「环境变量优先，其次 bin 传入」解析；
    // 内部令牌校验也已在该处完成（上面）。
    // BE-09：首次建号/弱口令字典体检只在会签发登录会话的角色（all/control）执行；
    // executor/notify/dataapi/modeling 不提供登录，启动时不做无谓的 PBKDF2 扫描。
    // 同时放到 spawn_blocking，避免 20 次 PBKDF2 校验阻塞 async 启动线程。
    if matches!(settings.role.as_str(), "all" | "control") {
        let admin_pool = pool.clone();
        let admin_auth = settings.auth_on;
        let rt = tokio::runtime::Handle::current();
        match tokio::task::spawn_blocking(move || {
            rt.block_on(crate::auth::ensure_admin(&admin_pool, admin_auth))
        })
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(e),
            Err(e) => anyhow::bail!("建号/弱口令体检后台任务失败: {e}"),
        }
    } else {
        tracing::info!("[{role}] 非登录角色：跳过 ensure_admin 弱口令扫描（BE-09）");
    }
    tracing::info!(
        "[{role}] 引擎={} 并发上限={} executor={} notify={}",
        settings.engine,
        settings.max_runs,
        settings.executor_url.as_deref().unwrap_or("(本地执行)"),
        settings.notify_url.as_deref().unwrap_or("(本地投递)"),
    );

    #[cfg(any(feature = "svc_control", feature = "svc_executor"))]
    let st = crate::engine::seatunnel::StClient::new(settings.st_url.clone());
    let state = AppState {
        db: pool,
        #[cfg(any(feature = "svc_control", feature = "svc_executor"))]
        st,
        #[cfg(any(feature = "svc_control", feature = "svc_executor"))]
        native: Arc::new(crate::engine::native::Hub::new()),
        #[cfg(any(feature = "svc_control", feature = "svc_executor"))]
        running: Default::default(),
        #[cfg(any(feature = "svc_control", feature = "svc_executor"))]
        sem: Arc::new(tokio::sync::Semaphore::new(settings.max_runs.max(1))),
        #[cfg(any(feature = "svc_control", feature = "svc_executor"))]
        gate: Arc::new(crate::engine::resource::Gate::new()),
        #[cfg(any(feature = "svc_control", feature = "svc_dataapi"))]
        limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
        cfg: settings,
    };
    // P1-01：执行角色（all/executor）启动周期性过期租约回收；其他角色为空操作。
    crate::engine::lease::spawn_reaper(state.db.clone(), &state.cfg.role);
    // 持久化资源队列派发器：只有真正执行运行的角色需要（单体 all / 执行器 executor）。
    #[cfg(any(feature = "svc_control", feature = "svc_executor"))]
    if crate::engine::runner::local_execution_allowed(&state) {
        crate::engine::runner::spawn_dispatcher(state.clone());
    }
    // 建模台自举：只属于 modeling（以及启用全部 feature 的单体 all）；
    // control 也会编译 modeling 的 base_dir 供血缘/备份使用，但无需在这里初始化 dbt。
    #[cfg(feature = "svc_modeling")]
    if let Err(e) = crate::modeling::bootstrap(&state).await {
        tracing::warn!("建模台自举失败（不影响同步）：{e:#}");
    }
    if spawn_scheduler {
        // P1-02：cron 只能由控制面单例运行。DATA2X_ENABLE_CRON=off 关闭；
        // auto（默认）仅 all/control 启用；non-control 即使 on 也拒绝并明确记 disabled。
        #[cfg(feature = "svc_control")]
        {
            let cron = crate::engine::scheduler::cron_decision(
                &state.cfg.role,
                spawn_scheduler,
                std::env::var("DATA2X_ENABLE_CRON").ok().as_deref(),
            );
            if cron.0 {
                tracing::info!("[{role}] {}", cron.1);
                crate::engine::scheduler::spawn(state.clone());
            } else {
                tracing::info!("[{role}] {}", cron.1);
            }
            // 回填是长任务，独立于调度循环：进程重启后把没跑完的单子接上。
            crate::engine::backfill::resume_all(state.clone()).await;
        }
    }
    Ok(state)
}

/// 返回「登录 Cookie 未带 Secure 且处于生产模式」的告警文案；无风险时返回 None。
/// 单独抽出便于单测；本地开发模式（`DATA2X_DEV_MODE=1`）明确豁免。
pub fn insecure_cookie_warning(
    role: &str,
    auth_on: bool,
    dev_mode: bool,
    cookie_secure: bool,
) -> Option<String> {
    // 只有会签发登录 Cookie 的进程（单体 all / 控制面 control）才需要该告警；
    // dataapi / executor 不提供浏览器登录，不应在生产日志里刷无关警告。
    if !matches!(role, "all" | "control") {
        return None;
    }
    if auth_on && !dev_mode && !cookie_secure {
        Some(format!(
            "[{role}] DATA2X_COOKIE_SECURE 未开启：登录 Cookie 不会带 Secure 标记，生产环境必须经 HTTPS 访问并设置 DATA2X_COOKIE_SECURE=on（默认 docker-compose.yml 与 quadlet 的 control 单元已开启）；仅本地 HTTP 开发请用 docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d（或拆分模式叠加 docker-compose.split.dev.yml）"
        ))
    } else {
        None
    }
}

// ───────────────────────── P3-01：显式 CORS allowlist ─────────────────────────

/// 跨域配置（取代原来的 `Any/Any/Any` 全放开）。
///
/// - 默认（未配置）只服务同源：浏览器跨域请求不会收到任何 `Access-Control-*` 响应头，
///   由浏览器按同源策略拦下；同源部署（单体/反向代理同域）不需要任何配置。
/// - `DATA2X_CORS_ORIGINS`：逗号分隔的**完整来源**（`https://host[:port]` / `http://host[:port]`），
///   只有列出的来源才会被回显到 `Access-Control-Allow-Origin`（精确匹配、不做通配）。
/// - `DATA2X_CORS_ALLOW_ANY`：仅显式 `1/true/yes/on` 且 `DATA2X_DEV_MODE=1` 时可用（回显请求
///   Origin），给本地前端 dev server 用；生产/非显式开发模式设置它直接启动失败。
///
/// 只开放实际用到的 `GET/POST/PUT/DELETE` 方法与 `Authorization/Content-Type/X-API-Key` 头，
/// 并允许携带凭据（登录 Cookie）——因此来源必须精确白名单，不能用 `*`。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CorsConfig {
    /// 仅显式开发开关下为 true：回显请求 Origin（等价于放行任意来源）。
    pub allow_any: bool,
    /// 规范化后（小写 scheme/host、无尾斜杠）的允许来源列表。
    pub origins: Vec<String>,
}

/// `host[:port]` 是否为可接受的来源主机部分（端口必须是合法 u16；支持 `[IPv6]` 字面量）。
fn cors_host_port_ok(rest: &str) -> bool {
    if let Some(stripped) = rest.strip_prefix('[') {
        let Some(end) = stripped.find(']') else {
            return false;
        };
        let host = &stripped[..end];
        if host.is_empty()
            || !host
                .chars()
                .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
        {
            return false;
        }
        let tail = &stripped[end + 1..];
        if tail.is_empty() {
            return true;
        }
        return tail
            .strip_prefix(':')
            .map(|p| {
                !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) && p.parse::<u16>().is_ok()
            })
            .unwrap_or(false);
    }
    match rest.rsplit_once(':') {
        Some((host, port)) => {
            !host.is_empty()
                && port.chars().all(|c| c.is_ascii_digit())
                && !port.is_empty()
                && port.parse::<u16>().is_ok()
                && host
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
        }
        None => {
            !rest.is_empty()
                && rest
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
        }
    }
}

impl CorsConfig {
    /// 纯函数解析（不读 env，便于单测）。空/空白项忽略；任一非法项 → Err（启动失败）。
    pub fn parse(
        origins_raw: Option<&str>,
        allow_any_raw: Option<&str>,
        dev_mode: bool,
    ) -> Result<Self, String> {
        let allow_any = matches!(
            allow_any_raw
                .map(|s| s.trim().to_ascii_lowercase())
                .as_deref(),
            Some("1") | Some("true") | Some("yes") | Some("on")
        );
        if allow_any && !dev_mode {
            return Err(
                "DATA2X_CORS_ALLOW_ANY 只允许在显式 DATA2X_DEV_MODE=1 的本地开发中启用；生产环境请改用 DATA2X_CORS_ORIGINS 明确列出来源（或保持留空 = 仅同源）".into(),
            );
        }
        let mut origins: Vec<String> = Vec::new();
        for item in origins_raw.unwrap_or("").split(',') {
            let s = item.trim();
            if s.is_empty() {
                continue;
            }
            if s == "*" {
                return Err(
                    "DATA2X_CORS_ORIGINS 不支持通配符 *：请逐个列出来源；本地开发可显式设 DATA2X_DEV_MODE=1 与 DATA2X_CORS_ALLOW_ANY=1".into(),
                );
            }
            let (scheme, rest) = if let Some(r) = s.strip_prefix("https://") {
                ("https", r)
            } else if let Some(r) = s.strip_prefix("http://") {
                ("http", r)
            } else {
                return Err(format!(
                    "DATA2X_CORS_ORIGINS 含非法来源 {s:?}：必须以 http:// 或 https:// 开头"
                ));
            };
            if rest.contains('/')
                || rest.contains('?')
                || rest.contains('#')
                || rest.contains('@')
                || rest.chars().any(|c| c.is_whitespace())
                || !cors_host_port_ok(rest)
            {
                return Err(format!(
                    "DATA2X_CORS_ORIGINS 含非法来源 {s:?}：只能是 scheme://host[:port] 形式，不能带路径、查询、片段、用户信息，端口需为 1-65535 的数字"
                ));
            }
            // 规范化：scheme 固定小写，host[:port] 小写；去重保序。
            let norm = format!("{scheme}://{}", rest.to_ascii_lowercase());
            if !origins.contains(&norm) {
                origins.push(norm);
            }
        }
        Ok(CorsConfig { allow_any, origins })
    }

    /// 从环境变量读取：`DATA2X_CORS_ORIGINS`、`DATA2X_CORS_ALLOW_ANY`。
    pub fn from_env(dev_mode: bool) -> Result<Self, String> {
        let origins = std::env::var("DATA2X_CORS_ORIGINS").ok();
        let any = std::env::var("DATA2X_CORS_ALLOW_ANY").ok();
        CorsConfig::parse(origins.as_deref(), any.as_deref(), dev_mode)
    }
}

/// 按配置构造 CORS 层。默认（未配置）不发射任何跨域头；只有显式来源才会被回显。
fn cors_layer_for(cfg: &CorsConfig) -> anyhow::Result<CorsLayer> {
    if !cfg.allow_any && cfg.origins.is_empty() {
        // 同源：不添加任何 allow-origin/methods/headers，浏览器自然不会放行跨域读。
        return Ok(CorsLayer::new());
    }
    let methods: Vec<Method> = vec![Method::GET, Method::POST, Method::PUT, Method::DELETE];
    let headers: Vec<HeaderName> = vec![
        header::AUTHORIZATION,
        header::CONTENT_TYPE,
        HeaderName::from_static("x-api-key"),
    ];
    let mut layer = CorsLayer::new()
        .allow_methods(methods)
        .allow_headers(headers)
        .allow_credentials(true);
    if cfg.allow_any {
        // 仅显式 DATA2X_DEV_MODE=1 + DATA2X_CORS_ALLOW_ANY=1 才可能走到这里（parse 已拦截）。
        layer = layer.allow_origin(AllowOrigin::mirror_request());
    } else {
        let mut values: Vec<HeaderValue> = Vec::with_capacity(cfg.origins.len());
        for o in &cfg.origins {
            values.push(HeaderValue::from_str(o).map_err(|_| {
                anyhow::anyhow!("DATA2X_CORS_ORIGINS 含非法来源 {o:?}：不是合法的 HTTP 头值")
            })?);
        }
        layer = layer.allow_origin(AllowOrigin::list(values));
    }
    Ok(layer)
}

/// 起 HTTP 服务。`web_dir` 为 Some 时挂静态资源（控制面/单体才需要）。
pub async fn serve(
    state: AppState,
    routes: Router<AppState>,
    web_dir: Option<String>,
    default_addr: &str,
    env_key: &str,
) -> anyhow::Result<()> {
    // P3-01：CORS 改为显式 allowlist（默认同源、不发跨域头；仅显式列出的来源放行）。
    let dev_mode = crate::internal_auth::parse_dev_mode(
        std::env::var(crate::internal_auth::ENV_DEV_MODE)
            .ok()
            .as_deref(),
    )
    .unwrap_or(false);
    let cors_cfg = CorsConfig::from_env(dev_mode).map_err(anyhow::Error::msg)?;
    let cors = cors_layer_for(&cors_cfg)?;
    if cors_cfg.allow_any {
        tracing::warn!(
            "[{}] DATA2X_CORS_ALLOW_ANY 已启用（仅限显式 DATA2X_DEV_MODE=1 的本地开发）：将回显任意请求 Origin，生产环境禁止如此配置",
            state.cfg.role
        );
    }

    let addr = std::env::var(env_key).unwrap_or_else(|_| default_addr.to_string());
    // P1-08：`DATA2X_AUTH=off` 除了 dev+单体+loopback 外一律拒绝启动。Settings 校验过
    // DATA2X_ADDR；这里用实际要 bind 的地址再校验一次（防止 env_key 与 DATA2X_ADDR 不一致
    // 把无认证服务绑到非 loopback 地址上）。启动失败发生在 bind 之前。
    if !state.cfg.auth_on {
        let has_downstream = state.cfg.executor_url.is_some()
            || state.cfg.notify_url.is_some()
            || !state.cfg.deps.is_empty();
        crate::state::validate_auth_off(&state.cfg.role, dev_mode, has_downstream, Some(&addr))
            .map_err(anyhow::Error::msg)?;
    }

    let mut app = Router::new().merge(routes);
    if let Some(dir) = web_dir {
        let index = PathBuf::from(&dir).join("index.html");
        app = app.fallback_service(ServeDir::new(&dir).fallback(ServeFile::new(index)));
    }
    // 守卫必须在 with_state 之后加：它要拿到 AppState 才能查会话。
    let app = app
        .layer(TraceLayer::new_for_http())
        .layer(cors)
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::api::auth::guard,
        ))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind(&addr).await?;
    tracing::info!("listening on http://{addr}（{env_key}）");
    // 带上 TCP 对端地址：登录限流按「对端 IP + 规范化账号」计数，不采信任何
    // 客户端可伪造的转发头。`guard` 对没有 ConnectInfo 的请求（单元测试的
    // 裸 oneshot 调用）退化为对端 "unknown"，仍然按账号限流。
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

/// 前端静态目录：`DATA2X_WEB` 或 `<cwd>/web/dist`。
pub fn web_dir() -> String {
    std::env::var("DATA2X_WEB").unwrap_or_else(|_| {
        let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        base.join("web").join("dist").to_string_lossy().to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::insecure_cookie_warning;

    #[test]
    fn production_without_secure_cookie_warns_without_leaking_secrets() {
        let w = insecure_cookie_warning("control", true, false, false)
            .expect("生产模式关闭 Secure Cookie 必须告警");
        assert!(w.contains("DATA2X_COOKIE_SECURE"), "{w}");
        assert!(w.contains("HTTPS"), "{w}");
        assert!(w.contains("docker-compose.dev.yml"), "{w}");

        // 开启 Secure、本地开发模式、认证关闭都不应误报。
        assert!(insecure_cookie_warning("control", true, false, true).is_none());
        assert!(insecure_cookie_warning("control", true, true, false).is_none());
        assert!(insecure_cookie_warning("control", false, false, false).is_none());
        // 第二轮复审：不签发登录 Cookie 的 dataapi / executor 进程不应刷这条告警。
        for role in ["all", "control"] {
            assert!(insecure_cookie_warning(role, true, false, false).is_some());
        }
        for role in ["dataapi", "executor", "notify", "modeling"] {
            assert!(
                insecure_cookie_warning(role, true, false, false).is_none(),
                "{role} 不提供浏览器登录，不应告警"
            );
        }
    }

    // ───────────────────────── P3-01：CORS 显式 allowlist 测试 ─────────────────────────

    use super::*;
    use axum::http::{HeaderMap, StatusCode};
    use tower::ServiceExt;

    fn header_tokens(v: &HeaderValue) -> Vec<String> {
        v.to_str()
            .unwrap_or("")
            .split(',')
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect()
    }

    fn cors_app(cfg: &CorsConfig) -> Router {
        let cors = cors_layer_for(cfg).expect("构造 CORS 层");
        Router::new()
            .route("/api/auth/me", axum::routing::get(|| async { "ok" }))
            .layer(cors)
    }

    fn get_with_origin(origin: Option<&str>) -> axum::http::Request<axum::body::Body> {
        let mut b = axum::http::Request::builder()
            .method("GET")
            .uri("/api/auth/me");
        if let Some(o) = origin {
            b = b.header("origin", o);
        }
        b.body(axum::body::Body::empty()).unwrap()
    }

    async fn send(
        app: &Router,
        req: axum::http::Request<axum::body::Body>,
    ) -> axum::http::Response<axum::body::Body> {
        app.clone().oneshot(req).await.expect("发送测试请求")
    }

    fn no_cors_headers(headers: &HeaderMap) -> bool {
        [
            "access-control-allow-origin",
            "access-control-allow-credentials",
            "access-control-allow-methods",
            "access-control-allow-headers",
        ]
        .iter()
        .all(|h| headers.get(*h).is_none())
    }

    #[test]
    fn cors_defaults_to_same_origin_and_rejects_wildcards_and_paths() {
        let empty = CorsConfig::parse(None, None, false).unwrap();
        assert!(!empty.allow_any);
        assert!(empty.origins.is_empty());
        assert_eq!(
            CorsConfig::parse(Some("  "), Some(""), false).unwrap(),
            empty
        );
        // 显式白名单：规范化（scheme/host 小写、去重、保序、忽略空白项）。
        let c = CorsConfig::parse(
            Some(" https://Admin.Example.com , http://localhost:5173, https://admin.example.com ,"),
            None,
            false,
        )
        .unwrap();
        assert_eq!(
            c.origins,
            vec![
                "https://admin.example.com".to_string(),
                "http://localhost:5173".to_string()
            ]
        );
        // 通配、路径、查询、片段、用户信息、非法 scheme、非法端口一律拒绝。
        for bad in [
            "*",
            "http://a.example.com/path",
            "http://a.example.com?x=1",
            "http://a.example.com#f",
            "http://user@a.example.com",
            "ftp://a.example.com",
            "http://",
            "http://a.example.com:99999",
            "http://a.example.com:abc",
            "a.example.com",
            "https://a.example.com/",
            "http://a example.com",
        ] {
            let e = CorsConfig::parse(Some(bad), None, false).unwrap_err();
            assert!(
                e.contains("DATA2X_CORS_ORIGINS"),
                "{bad:?} 应被拒绝且错误指明变量：{e}"
            );
            assert!(!e.contains("secret"), "{e}");
        }
        // IPv6 字面量 + 端口是合法来源。
        let v6 = CorsConfig::parse(Some("http://[::1]:5173"), None, false).unwrap();
        assert_eq!(v6.origins, vec!["http://[::1]:5173".to_string()]);
    }

    #[test]
    fn cors_allow_any_requires_explicit_dev_mode() {
        let e = CorsConfig::parse(None, Some("1"), false).unwrap_err();
        assert!(e.contains("DATA2X_DEV_MODE"), "{e}");
        assert!(CorsConfig::parse(None, Some("true"), false).is_err());
        assert!(CorsConfig::parse(None, Some("yes"), false).is_err());

        let dev = CorsConfig::parse(None, Some("1"), true).unwrap();
        assert!(dev.allow_any);
        assert!(
            CorsConfig::parse(None, Some("yes"), true)
                .unwrap()
                .allow_any
        );
        for off in ["", "0", "false", "no", "off"] {
            assert!(
                !CorsConfig::parse(None, Some(off), true).unwrap().allow_any,
                "{off:?} 不应开启 allow_any"
            );
        }
        // 显式列表永远可用（不需要 dev）。
        let listed = CorsConfig::parse(Some("https://app.example.com"), None, false).unwrap();
        assert!(!listed.allow_any && listed.origins.len() == 1);
    }

    #[tokio::test]
    async fn cors_default_sends_no_cross_origin_headers() {
        let app = cors_app(&CorsConfig::parse(None, None, false).unwrap());
        let resp = send(&app, get_with_origin(Some("https://app.example.com"))).await;
        assert!(resp.status().is_success());
        assert!(
            no_cors_headers(resp.headers()),
            "默认同源部署不应出现任何 Access-Control-* 头：{:?}",
            resp.headers()
        );
        // 同源（无 Origin）请求正常。
        let resp2 = send(&app, get_with_origin(None)).await;
        assert_eq!(resp2.status(), StatusCode::OK);
        assert!(no_cors_headers(resp2.headers()));
    }

    #[tokio::test]
    async fn cors_only_explicitly_listed_origin_is_echoed() {
        let cfg = CorsConfig::parse(
            Some("https://app.example.com, http://localhost:5173"),
            None,
            false,
        )
        .unwrap();
        let app = cors_app(&cfg);
        let resp = send(&app, get_with_origin(Some("https://app.example.com"))).await;
        assert!(resp.status().is_success());
        assert_eq!(
            resp.headers().get("access-control-allow-origin").unwrap(),
            "https://app.example.com"
        );
        assert_eq!(
            resp.headers()
                .get("access-control-allow-credentials")
                .unwrap(),
            "true"
        );
        let resp = send(&app, get_with_origin(Some("http://localhost:5173"))).await;
        assert_eq!(
            resp.headers().get("access-control-allow-origin").unwrap(),
            "http://localhost:5173"
        );
        // 未列出的来源（含子域名、http 版本、null、evil）没有任何跨域读许可。
        for bad in [
            "https://evil.example.com",
            "https://sub.app.example.com",
            "http://app.example.com",
            "null",
        ] {
            let r = send(&app, get_with_origin(Some(bad))).await;
            assert!(
                r.headers().get("access-control-allow-origin").is_none(),
                "{bad} 不应被放行：{:?}",
                r.headers()
            );
        }
    }

    #[tokio::test]
    async fn cors_preflight_allows_only_configured_methods_and_headers() {
        let cfg = CorsConfig::parse(Some("https://app.example.com"), None, false).unwrap();
        let app = cors_app(&cfg);
        let req = axum::http::Request::builder()
            .method("OPTIONS")
            .uri("/api/auth/me")
            .header("origin", "https://app.example.com")
            .header("access-control-request-method", "DELETE")
            .header(
                "access-control-request-headers",
                "authorization, content-type, x-api-key",
            )
            .body(axum::body::Body::empty())
            .unwrap();
        let resp = send(&app, req).await;
        assert!(resp.status().is_success(), "预检应成功：{}", resp.status());
        assert_eq!(
            resp.headers().get("access-control-allow-origin").unwrap(),
            "https://app.example.com"
        );
        let methods = header_tokens(
            resp.headers()
                .get("access-control-allow-methods")
                .expect("预检应有 allow-methods"),
        );
        for m in ["get", "post", "put", "delete"] {
            assert!(methods.contains(&m.to_string()), "应允许 {m}：{methods:?}");
        }
        assert!(
            !methods
                .iter()
                .any(|m| m == "*" || m == "patch" || m == "options"),
            "不应放开未使用的方法：{methods:?}"
        );
        let hdrs = header_tokens(
            resp.headers()
                .get("access-control-allow-headers")
                .expect("预检应有 allow-headers"),
        );
        for h in ["authorization", "content-type", "x-api-key"] {
            assert!(hdrs.contains(&h.to_string()), "应允许头 {h}：{hdrs:?}");
        }
        assert!(
            !hdrs.iter().any(|h| h == "*"),
            "allow-headers 不应是通配：{hdrs:?}"
        );
        assert_eq!(
            resp.headers()
                .get("access-control-allow-credentials")
                .unwrap(),
            "true"
        );

        // 不在白名单的来源做预检：不返回 Access-Control-Allow-Origin（跨域读许可）。
        // tower-http 仍可能带静态的 allow-credentials / allow-methods / allow-headers，
        // 但按 CORS 规范缺 ACAO 时浏览器不会放行，因此断言以「无 ACAO」为准。
        let req_bad = axum::http::Request::builder()
            .method("OPTIONS")
            .uri("/api/auth/me")
            .header("origin", "https://evil.example.com")
            .header("access-control-request-method", "DELETE")
            .header("access-control-request-headers", "authorization")
            .body(axum::body::Body::empty())
            .unwrap();
        let r = send(&app, req_bad).await;
        assert!(
            r.headers().get("access-control-allow-origin").is_none(),
            "未白名单来源不应收到跨域读许可：{:?}",
            r.headers()
        );
    }

    #[tokio::test]
    async fn cors_allow_any_mirrors_origin_only_in_explicit_dev() {
        let cfg = CorsConfig::parse(None, Some("1"), true).unwrap();
        let app = cors_app(&cfg);
        let resp = send(&app, get_with_origin(Some("http://localhost:3000"))).await;
        assert_eq!(
            resp.headers().get("access-control-allow-origin").unwrap(),
            "http://localhost:3000"
        );
        assert_eq!(
            resp.headers()
                .get("access-control-allow-credentials")
                .unwrap(),
            "true"
        );
        let other = send(&app, get_with_origin(Some("https://anything.example"))).await;
        assert_eq!(
            other.headers().get("access-control-allow-origin").unwrap(),
            "https://anything.example"
        );
    }
}
