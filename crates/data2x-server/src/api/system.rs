//! 备份管理 API：立即备份、备份列表、下载、删除。
//!
//! 路由挂在 `routes_control()` 下（见 `api/mod.rs`），默认被全局守卫要求先登录；
//! 这里的 handler 再收紧一道「必须是 admin」——守卫只证明「有人登录了」，
//! 备份文件里是全部业务数据 + 连接密码，不能让普通只读账号把库拖走。
//!
//! 为什么单独的模块而不是塞进 quality/系统信息里：备份是「运维动作」，
//! 写操作 + 文件下载，跟查询类接口的生命周期不一样（比如它天然适合加审计）。

use crate::engine::backup;
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;

pub fn routes() -> Router<AppState> {
    Router::new()
        // 立即备份一次（仅 admin）。不能复用 `POST /api/system/backup/{name}`，
        // 那是「按名操作」语义，立即备份没有名字。
        .route("/api/system/backup", post(create_backup))
        .route("/api/system/backups", get(list_backups))
        .route(
            "/api/system/backup/{name}",
            get(download_backup).delete(delete_backup),
        )
}

/// 备份操作的管理员校验。
///
/// 认证整体关闭（`auth_on=false`，本地开发 / 内网可信）时视为管理员：
/// 这时全局守卫本身也是全部放行的，如果这里强行 401，本地点不了「立即备份」，
/// 发布钩子（release 脚本）也会被卡住——那和「关认证」这个配置的意图矛盾。
///
/// 会话查询失败（DB 错）→ 500 且不放行；没有有效会话 → 401；非 admin → 403。
/// 全局策略表已把 `/api/system/backup*` 标为 Admin-only，这里是 handler 内的
/// 第二道闸门（纵深），并保留备份专用的错误文案。
async fn ensure_admin(st: &AppState, headers: &HeaderMap) -> ApiResult<()> {
    if !st.cfg.auth_on {
        return Ok(());
    }
    let user = match crate::api::auth::user_of(st, headers).await {
        Ok(Some(u)) => u,
        Ok(None) => {
            return Err(ApiError::new(
                StatusCode::UNAUTHORIZED,
                "未登录或会话已过期",
            ))
        }
        Err(e) => {
            tracing::error!(error = %e, "备份接口查询会话失败，拒绝请求");
            return Err(ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "会话校验失败，请稍后重试",
            ));
        }
    };
    if user.role != "admin" {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "只有管理员能备份"));
    }
    Ok(())
}

/// 校验外部传入的备份文件名，防目录穿越。
///
/// 白名单而不是黑名单：只允许 `[A-Za-z0-9._-]` 且必须以 `.db` 结尾。
/// 这同时排除了 `/`、`\`、`..`、`%00`（URL 解码后进不来）、以及任何绝对路径。
/// 注意必须用**解码后**的 `name` 判断（axum 的 `Path` 已经解码过一次），
/// 否则 `..%2F..%2F` 这种会在解码后再拼回路径。
fn safe_db_name(name: &str) -> ApiResult<&str> {
    let ok = !name.is_empty()
        && name.len() <= 200
        && name.ends_with(".db")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if !ok {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "非法的备份文件名"));
    }
    Ok(name)
}

/// `POST /api/system/backup` —— 立即备份一次，返回 `{"file","bytes","integrity","trigger"}`。
///
/// 这里的 `integrity` 可能以 `fail:` 开头：文件已经生成，只是校验没过。
/// 仍然返回 200，因为「产出了可疑备份」和「备份动作本身失败」是两件事，
/// 前端要能把文件列出来、把结论标红；真正的 IO/DB 错误才会是 5xx。
async fn create_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    ensure_admin(&state, &headers).await?;
    let value = backup::run_once(&state, "manual").await.api_err()?;
    Ok(Json(value))
}

#[derive(Debug, Deserialize)]
struct ListQuery {
    limit: Option<String>,
}

/// `GET /api/system/backups?limit=50` —— 备份记录列表（按 id 倒序 = 新 → 旧）。
///
/// `limit` 收成字符串再自己 parse：`Query<struct{limit:Option<usize>}>` 在收到
/// `?limit=` 空值时会直接 400，而前端清空输入框发的是空串；这里空串回落到 50，
/// 非法值才 400，和 `api/quality.rs` 的写法保持一致。
async fn list_backups(
    State(state): State<AppState>,
    Query(query): Query<ListQuery>,
) -> ApiResult<Json<Value>> {
    let limit = match query.limit.as_deref() {
        None | Some("") => 50usize,
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| ApiError::bad_request(format!("limit 不是合法数字：{raw}")))?,
    }
    .clamp(1, 200);

    let rows = sqlx::query(
        "SELECT file, bytes, at, integrity, trigger FROM backup_log \
         WHERE file <> '' ORDER BY id DESC LIMIT ?",
    )
    .bind(limit as i64)
    .fetch_all(&state.db)
    .await
    .api_err()?;

    let items: Vec<Value> = rows
        .iter()
        .map(|row| {
            json!({
                "file": row.get::<String, _>("file"),
                "bytes": row.get::<i64, _>("bytes"),
                "at": row.get::<String, _>("at"),
                "integrity": row.get::<String, _>("integrity"),
                "trigger": row.get::<String, _>("trigger"),
            })
        })
        .collect();

    Ok(Json(json!({ "items": items })))
}

/// `GET /api/system/backup/{name}` —— 下载备份文件（仅 admin）。
///
/// 用 `tokio::fs::read` 一次读进内存而不是 `Body::from_stream`：
/// 单文件上限 1 GiB，14 份日备 × 每份几十 MB 的量级，一次读入对这个部署规模
/// 完全够用，换来的是「读失败时能干净地回 404/500」而不是半截响应。
/// 将来真到 GB 级迁移到流式，调用方无感（响应头不变）。
async fn download_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> ApiResult<Response> {
    ensure_admin(&state, &headers).await?;
    let name = safe_db_name(&name)?.to_string();

    // 先查记录（文件可能是被手工删掉的），不存在直接 404，避免无谓的磁盘读。
    let row = sqlx::query("SELECT file FROM backup_log WHERE file = ? ORDER BY id DESC LIMIT 1")
        .bind(&name)
        .fetch_optional(&state.db)
        .await
        .api_err()?;
    if row.is_none() {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "备份不存在"));
    }

    let path = backup::data_dir().join("backups").join(&name);
    let bytes = match tokio::fs::read(&path).await {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(ApiError::new(StatusCode::NOT_FOUND, "备份文件不存在"));
        }
        Err(e) => return Err(ApiError::internal(format!("读取备份文件失败：{e}"))),
    };

    // 文件名已经在白名单里，不会再含引号/分号；这里仍用双引号包住，
    // 让浏览器按原名保存（`.db` 后缀会被识别成 SQLite，不危险）。
    let disposition = format!("attachment; filename=\"{name}\"");
    let total = bytes.len();
    // `Vec<u8>` 的默认响应类型就是 octet-stream，下面再补齐下载头。
    let mut resp = bytes.into_response();
    let head = resp.headers_mut();
    head.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    head.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&disposition)
            .map_err(|_| ApiError::internal("备份文件名无法写入响应头"))?,
    );
    head.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&total.to_string())
            .map_err(|_| ApiError::internal("备份文件大小无法写入响应头"))?,
    );
    Ok(resp)
}

/// `DELETE /api/system/backup/{name}` —— 删除备份（仅 admin）。
///
/// 顺序：先删日志行，再删文件。反过来会出现「文件删了、行还在」的幽灵记录，
/// 列表里仍能看到、下载 404，比多一个孤儿文件更难排查。日志行删成功而文件
/// 删除失败时，文件也不会再出现在列表里，运维可以手工清（不阻塞接口）。
async fn delete_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    ensure_admin(&state, &headers).await?;
    let name = safe_db_name(&name)?.to_string();

    let deleted = sqlx::query("DELETE FROM backup_log WHERE file = ?")
        .bind(&name)
        .execute(&state.db)
        .await
        .api_err()?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "备份不存在"));
    }

    // 删文件与同名密钥；文件可能已被手工清理，不存在视为成功（幂等）。
    let dir = backup::data_dir().join("backups");
    remove_quiet(&dir.join(&name)).await;
    remove_quiet(&dir.join(backup::key_name(&name))).await;

    Ok(Json(json!({ "ok": true, "file": name })))
}

/// 删文件；不存在不报错（幂等删除）。
async fn remove_quiet(path: &std::path::Path) {
    match tokio::fs::remove_file(path).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => tracing::warn!("删除备份文件 {} 失败：{e}", path.display()),
    }
}

#[cfg(test)]
mod tests {
    use super::safe_db_name;
    use axum::http::StatusCode;

    #[test]
    fn safe_db_name_accepts_our_filenames() {
        assert!(safe_db_name("data2x-20261205-023000.db").is_ok());
        assert!(safe_db_name("data2x-20260101-000000-monthly.db").is_ok());
        // 同一秒撞名的 -2 后缀
        assert!(safe_db_name("data2x-20261205-023000-2.db").is_ok());
    }

    #[test]
    fn safe_db_name_rejects_traversal_and_non_db() {
        for bad in [
            "",
            "..",
            "../data2x.db",
            "..\\data2x.db",
            "/etc/passwd",
            "data2x.db/../../x",
            "data2x-20261205.db.bak",
            "data2x.db%00",
            "备份.db",
            "data2x 20261205.db",
            ".d2xkey",
        ] {
            let err = safe_db_name(bad).expect_err("必须拒绝");
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "输入：{bad}");
        }
    }
}
