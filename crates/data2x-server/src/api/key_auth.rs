//! 共享 API Key 鉴权契约。
//!
//! `/open/*` 的对外数据接口（dataapi）和管理面的 MCP 都使用 `api_key` 表。
//! 把校验、配额扣减放在这里，避免 MCP 为了验证一个 Key 又依赖整个 dataapi 模块；
//! 这里不属于任何一端的管理面，谁签发的 Key 都按同一套语义验。

use crate::error::{ApiError, ErrExt};
use crate::state::AppState;
use axum::http::{HeaderMap, StatusCode};
use sha2::{Digest, Sha256};
use sqlx::Row;
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// 校验通过的密钥身份。`/open/*` 和 MCP 共用同一张 api_key 表。
pub(crate) struct KeyCtx {
    pub id: i64,
    pub name: String,
    /// 允许的接口名/权限范围，逗号分隔。空 = 不限制接口名（`/open` 全部允许、MCP 只读）；
    /// 这是敏感 scope，仅 admin 能签发/修改。`*` 只在 MCP 表示全权，在 `/open` 里不视作通配符。
    pub apis: String,
}

fn token_of(headers: &HeaderMap) -> Option<String> {
    if let Some(v) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
        let t = v.trim();
        if let Some(rest) = t
            .strip_prefix("Bearer ")
            .or_else(|| t.strip_prefix("bearer "))
        {
            return Some(rest.trim().to_string());
        }
        return Some(t.to_string());
    }
    headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
}

/// 只校验密钥本身（存在 / 未停用 / 未过期 / 限流配额），不判接口范围。
/// 调用方（dataapi 的 `/open` 或 MCP）按自己的接口名/权限范围再判一次。
pub(crate) async fn verify_key(st: &AppState, headers: &HeaderMap) -> Result<KeyCtx, ApiError> {
    let token = token_of(headers).ok_or_else(|| {
        ApiError::new(
            StatusCode::UNAUTHORIZED,
            "缺少密钥：请带 Authorization: Bearer <key> 或 X-API-Key",
        )
    })?;
    let body = token.strip_prefix("d2x_").unwrap_or(&token);
    let prefix: String = body.chars().take(8).collect();
    if prefix.len() < 8 {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "密钥格式不对"));
    }
    let row = sqlx::query("SELECT * FROM api_key WHERE prefix = ?")
        .bind(&prefix)
        .fetch_optional(&st.db)
        .await
        .api_err()?;
    let row = row.ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "密钥无效"))?;
    let hash: String = row.get("hash");
    if !ct_eq(&sha_hex(&token), &hash) {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "密钥无效"));
    }
    if row.get::<i64, _>("enabled") == 0 {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "密钥已停用"));
    }
    let id: i64 = row.get("id");
    let name: String = row.get("name");
    if let Some(exp) = row.get::<Option<String>, _>("expires_at") {
        if !exp.trim().is_empty() && exp.as_str() < now_iso().as_str() {
            return Err(ApiError::new(StatusCode::FORBIDDEN, "密钥已过期"));
        }
    }
    let apis: String = row.get("apis");
    let per_minute: i64 = row.get("per_minute");
    if !rate_ok(id, per_minute) {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            format!("超过配额：每分钟最多 {per_minute} 次"),
        ));
    }
    // QPS：令牌桶（每 Key 一个），超了给 429 + Retry-After，客户端能自己退避
    let qps: f64 = row.get::<f64, _>("qps");
    if let Err(wait_ms) = st.limiter.acquire(id, qps) {
        let mut err = ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            format!("超过每秒配额：最多 {qps} 次/秒"),
        );
        err.retry_after_ms = Some(wait_ms);
        return Err(err);
    }
    // 日配额：先加一次再判，超了也要计数（否则被拒的请求可以无限打）
    let quota: i64 = row.get::<i64, _>("quota_per_day");
    if quota > 0 {
        let used: i64 = sqlx::query_scalar(
            "INSERT INTO api_quota (key_id, day, used) VALUES (?, date('now','localtime'), 1) \
             ON CONFLICT(key_id, day) DO UPDATE SET used = used + 1 RETURNING used",
        )
        .bind(id)
        .fetch_one(&st.db)
        .await
        .api_err()?;
        if used > quota {
            let mut err = ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                format!("超过当日配额：{used}/{quota} 次"),
            );
            err.retry_after_ms = Some(60_000);
            return Err(err);
        }
    }
    let _ = sqlx::query("UPDATE api_key SET last_used_at = ? WHERE id = ?")
        .bind(now_iso())
        .bind(id)
        .execute(&st.db)
        .await;
    Ok(KeyCtx { id, name, apis })
}

/// 每分钟配额：内存滑动窗口，进程重启清零（配额本来就是软的，别为它写库）。
fn rate_ok(key_id: i64, per_minute: i64) -> bool {
    static HITS: OnceLock<Mutex<HashMap<i64, VecDeque<Instant>>>> = OnceLock::new();
    let m = HITS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut g = m.lock().unwrap_or_else(|e| e.into_inner());
    if g.len() > 2000 {
        let cutoff = Instant::now() - Duration::from_secs(120);
        g.retain(|_, q| q.back().map(|t| *t > cutoff).unwrap_or(false));
    }
    let q = g.entry(key_id).or_default();
    let cutoff = Instant::now() - Duration::from_secs(60);
    while q.front().map(|t| *t < cutoff).unwrap_or(false) {
        q.pop_front();
    }
    if q.len() as i64 >= per_minute {
        return false;
    }
    q.push_back(Instant::now());
    true
}

pub(crate) fn now_iso() -> String {
    chrono::Local::now()
        .format("%Y-%m-%dT%H:%M:%S%.3f%:z")
        .to_string()
}

pub(crate) fn sha_hex(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    let out = h.finalize();
    out.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut acc = 0u8;
    for i in 0..a.len() {
        acc |= a[i] ^ b[i];
    }
    acc == 0
}
