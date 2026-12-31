//! 服务之间的内部接口。
//!
//! 这些端点**不对外**：只监听容器网络/回环，且除公开探活 `/internal/health`
//! 外每个请求都要带 `x-d2x-token`（`DATA2X_INTERNAL_TOKEN`，也接受
//! `Authorization: Bearer <token>`）。没有/错误令牌的请求一律 401——否则任何能
//! 连到 8787 的人都能直接触发同步任务，绕过界面上的所有约束。
//!
//! SEC-01 纵深：
//! - 令牌来自启动期校验后的配置（见 `internal_auth`），不再有生产可用的默认值；
//! - 比较使用常量时间比较，不按字节短路；
//! - 操作 handler 的第一个提取器是 `InternalAuth`：它在读取 JSON/Query 与任何
//!   业务逻辑之前完成令牌校验并拒绝（401）；handler 内保留 `guard!` 作为第二道闸；
//! - `/internal/health` 是**明确公开**的只读探活：仅返回 `ok`/`role`/`db`
//!   （`role` 固定为字符串 `internal`），不含令牌、凭据、内部地址或配置。
//!   网络隔离（只绑可信容器/私有网络）仍是必要前提，不能用公开探活替代鉴权。
//!
//! 为什么要走 HTTP 而不是共享内存：拆服务的意义就是「执行器挂了控制面还在」，
//! 两边必须能分别重启。HTTP 的代价是多一次序列化，但同步任务动辄几分钟，
//! 这点开销可以忽略。

use crate::api::internal_http::{token_ok, InternalAuth};
use crate::state::AppState;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

macro_rules! guard {
    ($st:expr, $h:expr) => {
        if !token_ok(&$st, &$h) {
            return Err(crate::error::ApiError::new(
                axum::http::StatusCode::UNAUTHORIZED,
                "内部接口需要 x-d2x-token",
            ));
        }
    };
}

pub fn routes() -> Router<AppState> {
    crate::api::internal_http::health_routes()
        .route("/internal/sync/start", post(sync_start))
        .route("/internal/sync/group", post(sync_group))
        .route("/internal/sync/status", get(sync_status))
}

#[derive(Debug, Deserialize)]
pub struct SyncStartIn {
    pub job_id: i64,
    #[serde(default)]
    pub trigger: Option<String>,
    /// 只跑这几张表（job_table.id）
    #[serde(default)]
    pub tables: Option<Vec<i64>>,
    /// WHERE 占位符取值，形如 {"docs": ["001", "002"]}
    #[serde(default)]
    pub params: Option<Value>,
    /// 资源队列优先级：0 普通，100 维护/补数（维护窗口内也放行）
    #[serde(default)]
    pub priority: Option<i64>,
}

async fn sync_start(
    State(st): State<AppState>,
    _auth: InternalAuth,
    h: HeaderMap,
    Json(b): Json<SyncStartIn>,
) -> crate::error::ApiResult<Json<Value>> {
    guard!(st, h);
    let params = b.params.as_ref().map(crate::engine::params::from_json);
    let trigger = b.trigger.unwrap_or_else(|| "remote".into());
    let run_id = crate::engine::runner::start_with_priority(
        st,
        b.job_id,
        &trigger,
        b.tables,
        params,
        b.priority.unwrap_or(0),
    )
    .await
    .map_err(|e| crate::error::ApiError::bad_request(format!("{e:#}")))?;
    Ok(Json(json!({"ok": true, "run_id": run_id})))
}

#[derive(Debug, Deserialize)]
pub struct GroupIn {
    pub parent_id: i64,
    #[serde(default)]
    pub trigger: Option<String>,
}

async fn sync_group(
    State(st): State<AppState>,
    _auth: InternalAuth,
    h: HeaderMap,
    Json(b): Json<GroupIn>,
) -> crate::error::ApiResult<Json<Value>> {
    guard!(st, h);
    let trigger = b.trigger.unwrap_or_else(|| "remote".into());
    let n = crate::engine::runner::start_group(st, b.parent_id, &trigger)
        .await
        .map_err(|e| crate::error::ApiError::bad_request(format!("{e:#}")))?;
    Ok(Json(json!({"ok": true, "children": n})))
}

#[derive(Debug, Deserialize)]
pub struct StatusQ {
    pub run_id: i64,
}

#[derive(Debug, Serialize)]
pub struct StatusOut {
    pub run_id: i64,
    pub status: String,
    pub ok_tables: i64,
    pub failed_tables: i64,
    pub total_tables: i64,
}

async fn sync_status(
    State(st): State<AppState>,
    _auth: InternalAuth,
    h: HeaderMap,
    Query(q): Query<StatusQ>,
) -> crate::error::ApiResult<Json<StatusOut>> {
    guard!(st, h);
    let r: Option<(String, i64, i64, i64)> = sqlx::query_as(
        "SELECT status, ok_tables, failed_tables, total_tables FROM run WHERE id = ?",
    )
    .bind(q.run_id)
    .fetch_optional(&st.db)
    .await
    .map_err(crate::error::ApiError::internal)?;
    let (status, ok, failed, total) =
        r.ok_or_else(|| crate::error::ApiError::not_found(format!("运行 {} 不存在", q.run_id)))?;
    Ok(Json(StatusOut {
        run_id: q.run_id,
        status,
        ok_tables: ok,
        failed_tables: failed,
        total_tables: total,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use axum::http::StatusCode;
    use std::sync::Arc;
    use tower::ServiceExt;

    const TOKEN: &str = "7c1f9a4e2b6d8035a7e1c4f9b2d6083e5a1c7f4b9d2e6035a9f2c4b7e1a6d8035";

    fn settings(token: &str) -> Arc<crate::state::Settings> {
        Arc::new(crate::state::Settings {
            engine: "native".into(),
            st_url: "http://127.0.0.1:1".into(),
            work_dir: std::env::temp_dir()
                .join("d2x-internal-tests")
                .to_string_lossy()
                .to_string(),
            retries: 0,
            poll_ms: 1000,
            webhook: None,
            webhook_kind: "dingtalk".into(),
            webhook_on: "fail".into(),
            max_runs: 1,
            role: "all".into(),
            internal_token: token.into(),
            executor_url: None,
            notify_url: None,
            deps: vec![],
            auth_on: false,
            session_hours: 1,
        })
    }

    async fn state_with_token(token: &str) -> (AppState, std::path::PathBuf) {
        let path = std::env::temp_dir().join(format!(
            "d2x-internal-test-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let db = crate::db::open(path.to_str().unwrap()).await.unwrap();
        let st = AppState {
            db,
            st: crate::engine::seatunnel::StClient::new("http://127.0.0.1:1".to_string()),
            native: Arc::new(crate::engine::native::Hub::new()),
            running: Default::default(),
            sem: Arc::new(tokio::sync::Semaphore::new(1)),
            gate: Arc::new(crate::engine::resource::Gate::new()),
            limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
            cfg: settings(token),
        };
        (st, path)
    }

    fn cleanup(path: &std::path::Path) {
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
    }

    async fn call(
        state: &AppState,
        method: &str,
        uri: &str,
        headers: &[(&str, &str)],
        body: &str,
    ) -> (StatusCode, String) {
        let mut req = Request::builder().method(method).uri(uri);
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let req = req
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let app = Router::new().merge(routes()).with_state(state.clone());
        let resp = app.oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&bytes).to_string())
    }

    #[tokio::test]
    async fn internal_health_is_public_and_returns_only_minimal_fields() {
        let (st, path) = state_with_token(TOKEN).await;
        let (status, body) = call(&st, "GET", "/internal/health", &[], "").await;
        assert_eq!(status, StatusCode::OK, "body={body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let obj = v.as_object().unwrap();
        let mut keys: Vec<&str> = obj.keys().map(|s| s.as_str()).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec!["db", "ok", "role"],
            "公开探活字段必须最小化: {body}"
        );
        assert_eq!(obj["role"], "internal");
        assert_eq!(obj["ok"], true);
        assert_eq!(obj["db"], "ok");
        assert!(!body.contains(TOKEN), "公开响应不得包含内部令牌");
        // 即使带错误 token，探活也仍然公开（无需鉴权、无副作用）。
        let (status2, _) = call(
            &st,
            "GET",
            "/internal/health",
            &[("x-d2x-token", "wrong")],
            "",
        )
        .await;
        assert_eq!(status2, StatusCode::OK);
        cleanup(&path);
    }

    #[tokio::test]
    async fn internal_operations_require_token_before_any_extractor_or_handler() {
        let (st, path) = state_with_token(TOKEN).await;
        let cases: [(&str, &str, &str); 3] = [
            ("POST", "/internal/sync/start", "{}"),
            ("POST", "/internal/sync/group", "{}"),
            ("GET", "/internal/sync/status?run_id=1", ""),
        ];
        for (method, uri, body) in cases {
            // 缺失令牌：401（而不是 JSON 提取失败的 422，证明中间件先于提取器）。
            let (status, resp) = call(&st, method, uri, &[], body).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "{method} {uri} no-token resp={resp}"
            );
            assert!(!resp.contains(TOKEN));
            // 错误令牌：401。
            let (status, _) = call(&st, method, uri, &[("x-d2x-token", "wrong-token")], body).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "{method} {uri} wrong-token"
            );
            let (status, _) = call(
                &st,
                method,
                uri,
                &[("authorization", "Bearer wrong-token")],
                body,
            )
            .await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "{method} {uri} wrong-bearer"
            );
            // 正确令牌：通过鉴权，进入提取器/处理器。空 JSON `{}` 对 POST 是 422；
            // GET 状态查询进入 handler 后找不到 run → 404。两者都不是 401。
            let (status, resp) = call(&st, method, uri, &[("x-d2x-token", TOKEN)], body).await;
            assert_ne!(
                status,
                StatusCode::UNAUTHORIZED,
                "{method} {uri} valid-header resp={resp}"
            );
            let (status, resp) = call(
                &st,
                method,
                uri,
                &[("authorization", &format!("Bearer {TOKEN}"))],
                body,
            )
            .await;
            assert_ne!(
                status,
                StatusCode::UNAUTHORIZED,
                "{method} {uri} valid-bearer resp={resp}"
            );
        }
        cleanup(&path);
    }

    #[tokio::test]
    async fn empty_configured_token_never_authorizes() {
        let (st, path) = state_with_token("").await;
        let (status, _) = call(
            &st,
            "GET",
            "/internal/sync/status?run_id=1",
            &[("x-d2x-token", "")],
            "",
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        cleanup(&path);
    }
}
