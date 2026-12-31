use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
    /// 限流类错误带上「多少毫秒后可以再试」，响应里变成 `Retry-After` 头。
    /// 客户端（以及我们自己的探针）照着头退避，比死循环重试强。
    pub retry_after_ms: Option<u64>,
    /// 稳定的机器可读错误码（如 `job_active`）。调用方按它做控制流，
    /// 不再匹配中文 message（BE-04）。`None` 时响应体与旧版完全一致。
    pub code: Option<String>,
    /// 冲突类错误指向已存在的活动 run（如 `job_active`），供补数脚本按它等待终态。
    pub existing_run_id: Option<i64>,
    /// 活动 run 的状态（`RUNNING` / `PENDING`）。`run_now` 据此只对 RUNNING 的
    /// 短尾竞态做短等待，PENDING 直接 409，不阻塞 HTTP（CR-002）。
    pub existing_status: Option<String>,
}

impl ApiError {
    pub fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
            retry_after_ms: None,
            code: None,
            existing_run_id: None,
            existing_status: None,
        }
    }
    /// 附带稳定错误码（不改变 message，向后兼容只看 `error` 的旧调用方）。
    pub fn with_code(mut self, code: impl Into<String>) -> Self {
        self.code = Some(code.into());
        self
    }
    /// 冲突类错误附带已存在的 run id（`job_active`）。
    pub fn with_existing_run(mut self, run_id: i64) -> Self {
        self.existing_run_id = Some(run_id);
        self
    }
    pub fn with_existing_status(mut self, status: impl Into<String>) -> Self {
        self.existing_status = Some(status.into());
        self
    }
    /// 409：同一任务已有 RUNNING/PENDING 运行，本次触发不会修改原 run。
    pub fn job_active(existing_run_id: i64, message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, message)
            .with_code("job_active")
            .with_existing_run(existing_run_id)
    }
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, msg)
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, msg)
    }
    pub fn internal(err: impl std::fmt::Display) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, err.to_string())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut body = json!({ "error": self.message });
        // 只在确实设置时追加，保证未使用新字段的响应与旧版字节级一致。
        if let Some(code) = &self.code {
            body["code"] = json!(code);
        }
        if let Some(run_id) = self.existing_run_id {
            body["existing_run_id"] = json!(run_id);
        }
        if let Some(status) = &self.existing_status {
            body["existing_status"] = json!(status);
        }
        let mut resp = (self.status, Json(body)).into_response();
        if let Some(ms) = self.retry_after_ms {
            let secs = ms.div_ceil(1000).max(1).to_string();
            if let Ok(v) = axum::http::HeaderValue::from_str(&secs) {
                resp.headers_mut().insert("retry-after", v);
            }
        }
        resp
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

pub trait ErrExt<T> {
    fn api_err(self) -> ApiResult<T>;
}

impl<T, E: std::fmt::Display> ErrExt<T> for Result<T, E> {
    fn api_err(self) -> ApiResult<T> {
        self.map_err(ApiError::internal)
    }
}
