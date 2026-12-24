//! 内部端点的共享鉴权提取器。
//!
//! `/internal/sync/*`（control/executor 用）和 `/internal/notify/*`（notify 用）
//! 分属不同 service 的 feature 集合，但都使用同一内部令牌与 401 语义。

use crate::state::AppState;
use axum::extract::{FromRequestParts, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Value};

pub(crate) fn token_ok(st: &AppState, h: &HeaderMap) -> bool {
    let want = st.cfg.internal_token.as_str();
    // 启动校验保证非空；这里再 fail-closed，避免测试/异常构造出空令牌被空头命中。
    if want.is_empty() {
        return false;
    }
    let a = h.get("x-d2x-token").and_then(|v| v.to_str().ok());
    let b = h
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    let via_header = a.is_some_and(|v| crate::internal_auth::constant_time_eq(v, want));
    let via_bearer = b.is_some_and(|v| crate::internal_auth::constant_time_eq(v, want));
    via_header || via_bearer
}

/// 必须在 `Json`/`Query` 提取器之前运行：令牌错误直接 401，不暴露 422 解析细节。
pub(crate) struct InternalAuth;

impl FromRequestParts<AppState> for InternalAuth {
    type Rejection = crate::error::ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        if token_ok(state, &parts.headers) {
            Ok(InternalAuth)
        } else {
            Err(crate::error::ApiError::new(
                StatusCode::UNAUTHORIZED,
                "内部接口需要 x-d2x-token",
            ))
        }
    }
}

/// 公开的内部探活：只返回最小字段，可用于 control/executor/notify 任何服务。
pub(crate) fn health_routes() -> Router<AppState> {
    Router::new().route("/internal/health", get(health))
}

async fn health(State(st): State<AppState>) -> Json<Value> {
    let db = match tokio::time::timeout(
        std::time::Duration::from_secs(2),
        sqlx::query_scalar::<_, i64>("SELECT 1").fetch_one(&st.db),
    )
    .await
    {
        Ok(Ok(_)) => "ok",
        Ok(Err(_)) => "error",
        Err(_) => "timeout",
    };
    Json(json!({"ok": db == "ok", "role": "internal", "db": db}))
}
