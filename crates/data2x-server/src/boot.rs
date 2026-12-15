//! 进程启动/收尾的公共部分。
//!
//! 拆服务之后每个进程都要做同样的事：装日志、开库、解密、收尾孤儿运行、
//! 建 AppState、起 HTTP。这些如果复制六份，改一处就漏五处——所以提到这里。
//!
//! 每个进程的日志写自己的文件（`data/server-<role>.log`），否则多进程追加
//! 同一个文件会把日志行的边界搅乱。

use crate::state::{AppState, Settings};
use axum::Router;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tower_http::cors::{Any, CorsLayer};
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

    let pool = crate::db::open(&db_path).await?;
    tracing::info!("[{role}] sqlite: {db_path}");
    crate::crypto::init(&db_path)?;
    let encrypted = crate::api::connections::migrate_passwords(&pool).await?;
    if encrypted > 0 {
        tracing::info!("[{role}] 已加密 {encrypted} 个历史明文连接密码");
    }
    reconcile_orphan_runs(&pool).await?;

    // 角色已在 Settings::from_env_with_role 内按「环境变量优先，其次 bin 传入」解析；
    // 内部令牌校验也已在该处完成（上面）。
    // 首次建号：认证开启时用随机口令，避免默认 admin/admin；口令只在本次启动日志里出现一次。
    crate::auth::ensure_admin(&pool, settings.auth_on).await?;
    tracing::info!(
        "[{role}] 引擎={} 并发上限={} executor={} notify={}",
        settings.engine,
        settings.max_runs,
        settings.executor_url.as_deref().unwrap_or("(本地执行)"),
        settings.notify_url.as_deref().unwrap_or("(本地投递)"),
    );

    let st = crate::engine::seatunnel::StClient::new(settings.st_url.clone());
    let state = AppState {
        db: pool,
        st,
        native: Arc::new(crate::engine::native::Hub::new()),
        running: Default::default(),
        sem: Arc::new(tokio::sync::Semaphore::new(settings.max_runs.max(1))),
        gate: Arc::new(crate::engine::resource::Gate::new()),
        limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
        cfg: settings,
    };
    // 建模台自举：新部署/换数据卷之后不该停在「未就绪」。失败只告警，不影响同步主链路。
    if let Err(e) = crate::modeling::bootstrap(&state).await {
        tracing::warn!("建模台自举失败（不影响同步）：{e:#}");
    }
    if spawn_scheduler {
        crate::engine::scheduler::spawn(state.clone());
        // 回填是长任务，独立于调度循环：进程重启后把没跑完的单子接上。
        crate::engine::backfill::resume_all(state.clone()).await;
    }
    Ok(state)
}

/// 起 HTTP 服务。`web_dir` 为 Some 时挂静态资源（控制面/单体才需要）。
pub async fn serve(
    state: AppState,
    routes: Router<AppState>,
    web_dir: Option<String>,
    default_addr: &str,
    env_key: &str,
) -> anyhow::Result<()> {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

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

    let addr = std::env::var(env_key).unwrap_or_else(|_| default_addr.to_string());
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

/// 启动时把上次进程遗留的 RUNNING 收尾成 FAILED。
///
/// 只动状态，不动数据：被强杀的那次运行，写进去的行可能是一半（stream load 是批级的，
/// 已提交的批次不会回滚），所以消息里明确写「中断」，不要谎报成功。
pub async fn reconcile_orphan_runs(pool: &sqlx::SqlitePool) -> anyhow::Result<()> {
    let now = chrono::Local::now()
        .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
        .to_string();
    let n = sqlx::query(
        "UPDATE run SET status='FAILED', finished_at=?, \
         message=COALESCE(message, '服务进程在运行中被终止（重启/关机），本次运行未完成') \
         WHERE status='RUNNING'",
    )
    .bind(&now)
    .execute(pool)
    .await?
    .rows_affected();
    let m = sqlx::query(
        "UPDATE run_table SET status='FAILED', finished_at=?, \
         message=COALESCE(message, '服务进程在运行中被终止，本表同步未完成') \
         WHERE status IN ('RUNNING','PENDING')",
    )
    .bind(&now)
    .execute(pool)
    .await?
    .rows_affected();
    if n > 0 || m > 0 {
        tracing::warn!("已收尾上次遗留的运行：{n} 条运行、{m} 张表标记为中断");
    }
    Ok(())
}
