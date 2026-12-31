//! 备份管理 API：立即备份、备份列表（含可选的完整校验）、流式下载、删除。
//!
//! 路由挂在 `routes_control()` 下（见 `api/mod.rs`），默认被全局守卫要求先登录；
//! 这里的 handler 再收紧一道「必须是 admin」——守卫只证明「有人登录了」，
//! 备份文件里是全部业务数据 + 连接密码，不能让普通只读账号把库拖走。
//!
//! 为什么单独的模块而不是塞进 quality/系统信息里：备份是「运维动作」，
//! 写操作 + 文件下载，跟查询类接口的生命周期不一样（比如它天然适合加审计）。
//!
//! ## P2-08（备份完整性见 `engine::backup`）
//! 列表与创建响应保留旧字段 `file` / `bytes` / `integrity` / `trigger`，并新增
//! `ok`、`recoverable`、`db_integrity`、`recovery_integrity`、`key_included`、
//! `dbt_config_included`、`encrypted_credentials`、`manifest_file`、
//! `manifest_sha256` 等。`GET /api/system/backups?verify=1` 在同一路由上触发
//! 逐份完整校验（重算 db/key/dbt 的 sha256、重跑 integrity_check、用备份密钥
//! 解密全部加密凭据），不新增路由、不改策略表。
//!
//! ## P2-09（下载）
//! `GET /api/system/backup/{name}` 不再 `tokio::fs::read` 整文件进内存：用
//! `tower_http::services::fs::AsyncReadBody` 包装带超时/字节上限/审计的
//! `GuardedDownloadReader`，按 64KiB 分块流式发送。限制全部从 env 读取、每次
//! 请求生效：`DATA2X_BACKUP_DOWNLOAD_MAX_BYTES`（默认 1 GiB，超限 413）、
//! `DATA2X_BACKUP_DOWNLOAD_CONCURRENCY`（默认 2，超限 429）、
//! `DATA2X_BACKUP_DOWNLOAD_TIMEOUT_SECS`（默认 1800s，超时中断流）。
//! 每次请求（含被拒绝的）都写入 `backup_download_audit` 表并输出 tracing 日志：
//! 用户、文件、实际送出字节、文件总字节、结果、开始/结束时间。

use crate::engine::backup;
use crate::error::{ApiError, ApiResult, ErrExt};
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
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

/// 备份操作的管理员校验；成功返回用于审计的操作者标识。
///
/// 认证整体关闭（`auth_on=false`，本地开发 / 内网可信）时视为管理员，审计里
/// 记为 `"local"`：这时全局守卫本身也是全部放行的，如果这里强行 401，本地点
/// 不了「立即备份」，发布钩子（release 脚本）也会被卡住——那和「关认证」这个
/// 配置的意图矛盾。
///
/// 会话查询失败（DB 错）→ 500 且不放行；没有有效会话 → 401；非 admin → 403。
/// 全局策略表已把 `/api/system/backup*` 标为 Admin-only，这里是 handler 内的
/// 第二道闸门（纵深），并保留备份专用的错误文案。
async fn ensure_admin(st: &AppState, headers: &HeaderMap) -> ApiResult<String> {
    if !st.cfg.auth_on {
        return Ok("local".to_string());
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
        tracing::warn!(user = %user.username, "非管理员尝试访问备份接口");
        return Err(ApiError::new(StatusCode::FORBIDDEN, "只有管理员能备份"));
    }
    Ok(user.username)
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

/// `POST /api/system/backup` —— 立即备份一次。
///
/// 返回体保留旧的 `{"file","bytes","integrity","trigger"}`，并新增 P2-08 结论：
/// `ok` / `recoverable` / `db_integrity` / `recovery_integrity` / `key_included` /
/// `dbt_config_included` / `encrypted_credentials` / `decrypted_credentials` /
/// `manifest_file` / `manifest_sha256` / `manifest` / `problems` / `message`。
///
/// `integrity` 可能以 `fail:` 开头（包括 key 缺失/复制失败等恢复完整性问题）：
/// 文件已经生成，只是校验没过。仍然返回 200，因为「产出了可疑备份」和「备份
/// 动作本身失败」是两件事，前端要能把文件列出来、把结论标红；真正的 IO/DB 错误
/// 才会是 5xx。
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
    /// `?verify=1`：对每份备份跑完整校验（重算 hash + DB integrity + 解密凭据）。
    /// 默认不校验大文件，只读 manifest/sidecar/stat，保证列表接口轻量。
    verify: Option<String>,
}

fn truthy(raw: Option<&str>) -> bool {
    matches!(
        raw.unwrap_or("").trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

/// `GET /api/system/backups?limit=50[&verify=1]` —— 备份记录列表（按 id 倒序 = 新 → 旧）。
///
/// `limit` 收成字符串再自己 parse：`Query<struct{limit:Option<usize>}>` 在收到
/// `?limit=` 空值时会直接 400，而前端清空输入框发的是空串；这里空串回落到 50，
/// 非法值才 400，和 `api/quality.rs` 的写法保持一致。
///
/// 每项字段：
/// - 旧字段（始终保留）：`file, bytes, at, integrity, trigger`；
/// - 新字段（始终给出）：`ok, recoverable, db_integrity, recovery_integrity,
///   key_included, dbt_config_included, encrypted_credentials, manifest_file,
///   manifest_sha256, manifest_missing`；
/// - 仅 `verify=1` 时：`verdict, decrypted_credentials, files, problems, manifest`
///   （`files` 逐文件校验结果，`problems` 为失败明细）。
///
/// 旧版备份没有 manifest：`ok=false, recoverable=false,
/// recovery_integrity="unknown", manifest_missing=true`，但旧 `integrity` 仍按
/// 数据库记录值返回（前端沿用旧展示）。
async fn list_backups(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ListQuery>,
) -> ApiResult<Json<Value>> {
    // 第二个闸门：列表里含文件名、大小、完整性结论（含 verify 明细），与下载/删除
    // 同属管理员操作。路由守卫可能被关闭（本机/测试直连），这里必须自己校验。
    let _actor = ensure_admin(&state, &headers).await?;
    let limit = match query.limit.as_deref() {
        None | Some("") => 50usize,
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| ApiError::bad_request(format!("limit 不是合法数字：{raw}")))?,
    }
    .clamp(1, 200);
    let verify = truthy(query.verify.as_deref());

    let rows = sqlx::query(
        "SELECT file, bytes, at, integrity, trigger FROM backup_log \
         WHERE file <> '' ORDER BY id DESC LIMIT ?",
    )
    .bind(limit as i64)
    .fetch_all(&state.db)
    .await
    .api_err()?;

    let dir = backup::data_dir().join("backups");
    let mut items: Vec<Value> = Vec::with_capacity(rows.len());
    for row in &rows {
        let file: String = row.get("file");
        let bytes: i64 = row.get("bytes");
        let at: String = row.get("at");
        let recorded_integrity: String = row.get("integrity");
        let trigger: String = row.get("trigger");
        let manifest_file = backup::manifest_name(&file);

        let mut item = match backup::read_manifest_checked(&dir, &file).await {
            backup::ManifestRead::Valid {
                manifest,
                manifest_sha256,
            } => {
                // 旧 `integrity`：DB 与恢复都 ok 才是 ok；DB 自身有更具体的失败就
                // 沿用 db_integrity，否则用恢复失败原因。与写入时的口径一致。
                let eff = if manifest.db_integrity != "ok" {
                    manifest.db_integrity.clone()
                } else {
                    manifest.recovery_integrity.clone()
                };
                json!({
                    "file": file,
                    "bytes": bytes,
                    "at": at,
                    "integrity": eff,
                    "trigger": trigger,
                    "ok": eff == "ok",
                    "recoverable": eff == "ok",
                    "db_integrity": manifest.db_integrity,
                    "recovery_integrity": manifest.recovery_integrity,
                    "key_included": manifest.key_included,
                    "dbt_config_included": manifest.dbt_config_included,
                    "encrypted_credentials": manifest.encrypted_credentials,
                    "manifest_file": manifest_file,
                    "manifest_sha256": manifest_sha256,
                    "manifest_missing": false,
                })
            }
            backup::ManifestRead::Missing => json!({
                "file": file,
                "bytes": bytes,
                "at": at,
                // 旧记录原样返回，前端旧展示不变；但恢复完整性无法证明。
                "integrity": recorded_integrity,
                "trigger": trigger,
                "ok": false,
                "recoverable": false,
                "db_integrity": "unknown",
                "recovery_integrity": "unknown",
                "manifest_file": manifest_file,
                "manifest_sha256": Value::Null,
                "manifest_missing": true,
            }),
            backup::ManifestRead::Invalid { verdict } => json!({
                "file": file,
                "bytes": bytes,
                "at": at,
                "integrity": verdict,
                "trigger": trigger,
                "ok": false,
                "recoverable": false,
                "db_integrity": "unknown",
                "recovery_integrity": verdict,
                "manifest_file": manifest_file,
                "manifest_sha256": Value::Null,
                "manifest_missing": false,
            }),
        };

        if verify {
            // 完整校验：重算 db/key/dbt 的 sha256、重跑 DB integrity、用备份密钥
            // 解密全部 enc:v1: 凭据。失败明细放 problems，方便 E2E 断言。
            let report = backup::verify_backup(&dir, &file).await;
            if let Some(obj) = item.as_object_mut() {
                obj.insert("integrity".to_string(), json!(report.effective_integrity()));
                obj.insert("ok".to_string(), json!(report.ok));
                obj.insert("recoverable".to_string(), json!(report.ok));
                obj.insert("verdict".to_string(), json!(report.verdict));
                obj.insert("db_integrity".to_string(), json!(report.db_integrity));
                obj.insert(
                    "recovery_integrity".to_string(),
                    json!(report.recovery_integrity),
                );
                obj.insert("key_included".to_string(), json!(report.key_included));
                obj.insert(
                    "encrypted_credentials".to_string(),
                    json!(report.encrypted_credentials),
                );
                obj.insert(
                    "decrypted_credentials".to_string(),
                    json!(report.decrypted_credentials),
                );
                obj.insert("manifest_sha256".to_string(), json!(report.manifest_sha256));
                obj.insert(
                    "manifest_missing".to_string(),
                    json!(report.manifest_sha256.is_none()),
                );
                obj.insert("files".to_string(), json!(report.files));
                obj.insert("problems".to_string(), json!(report.problems));
                obj.insert("manifest".to_string(), json!(report.manifest));
            }
        }
        items.push(item);
    }

    Ok(Json(json!({ "items": items })))
}

/// `GET /api/system/backup/{name}` —— 流式下载备份文件（仅 admin）。
///
/// 顺序：管理员校验 → 文件名白名单 → 查 `backup_log`（404 "备份不存在"）→
/// `metadata`（缺失 404 "备份文件不存在"）→ 大小硬校验（超限 413，**不打开
/// 文件、不占用并发名额**）→ 打开文件 → 抢并发名额（满 429）→ 写审计 started
/// → 返回流式响应体（携带并发令牌与审计令牌，随响应体释放/收尾）。
///
/// 响应头保持旧的 `Content-Type: application/octet-stream`、
/// `Content-Disposition: attachment; filename="<name>"`、`Content-Length`，新增
/// `X-Content-Type-Options: nosniff` 与 `Cache-Control: no-store`。
///
/// 任何拒绝/异常都会写 `backup_download_audit` 并打 tracing 日志；审计写失败只
/// warn，绝不影响下载本身。
async fn download_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> ApiResult<Response> {
    let actor = ensure_admin(&state, &headers).await?;
    let name = safe_db_name(&name)?.to_string();
    let limits = backup::DownloadLimits::from_env();
    let dir = backup::data_dir().join("backups");
    let path = dir.join(&name);

    // 先查记录（文件可能是被手工删掉的），不存在直接 404，避免无谓的磁盘读。
    let row = sqlx::query("SELECT file FROM backup_log WHERE file = ? ORDER BY id DESC LIMIT 1")
        .bind(&name)
        .fetch_optional(&state.db)
        .await
        .api_err()?;
    if row.is_none() {
        backup::audit_record(
            &state.db,
            &actor,
            &name,
            0,
            0,
            backup::DL_NOT_FOUND,
            "备份记录不存在",
        )
        .await;
        return Err(ApiError::new(StatusCode::NOT_FOUND, "备份不存在"));
    }

    // metadata 硬校验：以磁盘实际大小为准（不信 DB 里的 bytes），超限直接拒绝。
    let meta = match tokio::fs::metadata(&path).await {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => {
            backup::audit_record(
                &state.db,
                &actor,
                &name,
                0,
                0,
                backup::DL_NOT_FOUND,
                "备份路径不是普通文件",
            )
            .await;
            return Err(ApiError::new(StatusCode::NOT_FOUND, "备份文件不存在"));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            backup::audit_record(
                &state.db,
                &actor,
                &name,
                0,
                0,
                backup::DL_NOT_FOUND,
                "备份文件不存在（可能已被手工删除）",
            )
            .await;
            return Err(ApiError::new(StatusCode::NOT_FOUND, "备份文件不存在"));
        }
        Err(e) => {
            tracing::error!(actor = %actor, file = %name, error = %e, "读取备份文件元数据失败");
            backup::audit_record(
                &state.db,
                &actor,
                &name,
                0,
                0,
                backup::DL_ERROR,
                "读取备份文件元数据失败",
            )
            .await;
            return Err(ApiError::internal(format!("读取备份文件失败：{e}")));
        }
    };
    let total = meta.len();
    if total > limits.max_bytes {
        tracing::warn!(
            actor = %actor, file = %name, total, max = limits.max_bytes,
            "备份下载被拒绝：文件超过大小上限"
        );
        backup::audit_record(
            &state.db,
            &actor,
            &name,
            0,
            total,
            backup::DL_REJECTED_TOO_LARGE,
            &format!("大小 {total} 字节超过上限 {} 字节", limits.max_bytes),
        )
        .await;
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!(
                "备份文件大小 {total} 字节超过下载上限 {} 字节",
                limits.max_bytes
            ),
        ));
    }

    let file = match tokio::fs::File::open(&path).await {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            backup::audit_record(
                &state.db,
                &actor,
                &name,
                0,
                total,
                backup::DL_NOT_FOUND,
                "打开时备份文件已不存在",
            )
            .await;
            return Err(ApiError::new(StatusCode::NOT_FOUND, "备份文件不存在"));
        }
        Err(e) => {
            tracing::error!(actor = %actor, file = %name, error = %e, "打开备份文件失败");
            backup::audit_record(
                &state.db,
                &actor,
                &name,
                0,
                total,
                backup::DL_ERROR,
                "打开备份文件失败",
            )
            .await;
            return Err(ApiError::internal(format!("读取备份文件失败：{e}")));
        }
    };

    // 并发闸门：名额随响应体存活；达到上限立即 429（不排队，避免管理员/脚本
    // 长时间挂起占连接）。注意此处审计 `rejected_busy` 在响应返回前同步写完。
    let Some(slot) = backup::try_acquire_download_slot(limits.concurrency) else {
        tracing::warn!(
            actor = %actor, file = %name, active = backup::active_downloads(),
            limit = limits.concurrency, "备份下载被拒绝：并发数已达上限"
        );
        backup::audit_record(
            &state.db,
            &actor,
            &name,
            0,
            total,
            backup::DL_REJECTED_BUSY,
            &format!(
                "并发下载数已达上限 {}（当前 {} 个）",
                limits.concurrency,
                backup::active_downloads()
            ),
        )
        .await;
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            format!(
                "备份下载并发数已达上限（{}），请稍后重试",
                limits.concurrency
            ),
        ));
    };

    // 审计开始行；row_id 为 None 时（审计表初始化/插入失败）读取器收尾会补插整行。
    let row_id = backup::audit_start(&state.db, &actor, &name, total).await;
    let audit = backup::DownloadAuditToken {
        db: state.db.clone(),
        row_id,
        user: actor,
        file: name.clone(),
        total_bytes: total,
    };
    let body = backup::download_body(file, total, limits, audit, slot);

    // 文件名已经在白名单里，不会再含引号/分号；这里仍用双引号包住，
    // 让浏览器按原名保存（`.db` 后缀会被识别成 SQLite，不危险）。
    let disposition = format!("attachment; filename=\"{name}\"");
    let mut resp = Response::new(body);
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
    head.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    head.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(resp)
}

/// `DELETE /api/system/backup/{name}` —— 删除备份（仅 admin）。
///
/// 顺序：先删日志行，再删文件。反过来会出现「文件删了、行还在」的幽灵记录，
/// 列表里仍能看到、下载 404，比多一个孤儿文件更难排查。日志行删成功而文件
/// 删除失败时，文件也不会再出现在列表里，运维可以手工清（不阻塞接口）。
///
/// P2-08：清理范围是整份备份——db、key 副本、manifest、manifest 摘要、dbt 配置
/// 副本（`backup::remove_backup_files`，与轮转共用同一份清单）。
async fn delete_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let _actor = ensure_admin(&state, &headers).await?;
    let name = safe_db_name(&name)?.to_string();

    let deleted = sqlx::query("DELETE FROM backup_log WHERE file = ?")
        .bind(&name)
        .execute(&state.db)
        .await
        .api_err()?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "备份不存在"));
    }

    // 删文件与配套的密钥/manifest/dbt 副本；文件可能已被手工清理，不存在视为成功（幂等）。
    let dir = backup::data_dir().join("backups");
    backup::remove_backup_files(&dir, &name).await;

    Ok(Json(json!({ "ok": true, "file": name })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::AppState;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use axum::Router;
    use sqlx::SqlitePool;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use tower::ServiceExt;

    static SEQ: AtomicU64 = AtomicU64::new(0);
    // PT-10：进程级 env（DATA2X_DB / DATA2X_DBT_DIR / 下载限制）由 crate 级
    // `paths::TEST_ENV_LOCK` 统一串行化，避免只锁住本模块、却与 `paths::tests`
    // 或 `api::auth::tests` 并行时互相污染。

    /// 进测试时保存 env 原值、退出时恢复，避免污染同进程其他测试。
    struct EnvGuard {
        _lock: tokio::sync::MutexGuard<'static, ()>,
        saved: Vec<(&'static str, Option<std::ffi::OsString>)>,
    }

    impl EnvGuard {
        async fn new(vars: &[(&'static str, Option<String>)]) -> Self {
            let lock = crate::paths::TEST_ENV_LOCK.lock().await;
            let mut saved = Vec::with_capacity(vars.len());
            for (key, value) in vars {
                saved.push((*key, std::env::var_os(key)));
                match value {
                    Some(v) => std::env::set_var(key, v),
                    None => std::env::remove_var(key),
                }
            }
            Self { _lock: lock, saved }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            for (key, old) in &self.saved {
                match old {
                    Some(v) => std::env::set_var(key, v),
                    None => std::env::remove_var(key),
                }
            }
        }
    }

    /// 一套隔离的「数据目录 + 临时库 + 已建 dbt 配置 + 路由」，不碰真实 data2x.db。
    struct Fixture {
        state: AppState,
        app: Router,
        root: PathBuf,
        env: EnvGuard,
    }

    impl Fixture {
        async fn new(tag: &str, extra_env: &[(&'static str, Option<&str>)]) -> Self {
            let n = SEQ.fetch_add(1, Ordering::SeqCst);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let root = std::env::temp_dir().join(format!(
                "data2x-system-{}-{tag}-{n}-{nanos}",
                std::process::id()
            ));
            let data_dir = root.join("data");
            let dbt_dir = data_dir.join("dbt");
            std::fs::create_dir_all(&dbt_dir).expect("创建测试 data/dbt 目录");
            // 固定 32 字节测试密钥；本模块只验证 key 随备份落盘与清单校验，
            // 加密凭据的解密在 engine::backup 的单测里覆盖。
            std::fs::write(data_dir.join(".d2xkey"), [0x5au8; 32]).expect("写测试 .d2xkey");
            std::fs::write(
                dbt_dir.join("profiles.yml"),
                "d2x:\n  target: dev\n  outputs:\n    dev:\n      type: doris\n",
            )
            .expect("写测试 profiles.yml");
            std::fs::write(
                dbt_dir.join("dbt_project.yml"),
                "name: d2x\nversion: '1.0'\n",
            )
            .expect("写测试 dbt_project.yml");

            let mut vars: Vec<(&'static str, Option<String>)> = vec![
                (
                    "DATA2X_DB",
                    Some(data_dir.join("data2x.db").to_string_lossy().to_string()),
                ),
                (
                    "DATA2X_DBT_DIR",
                    Some(dbt_dir.to_string_lossy().to_string()),
                ),
                ("DATA2X_BACKUP_DOWNLOAD_MAX_BYTES", None),
                ("DATA2X_BACKUP_DOWNLOAD_CONCURRENCY", None),
                ("DATA2X_BACKUP_DOWNLOAD_TIMEOUT_SECS", None),
            ];
            for (key, value) in extra_env {
                vars.retain(|(k, _)| k != key);
                vars.push((key, value.map(str::to_string)));
            }
            let env = EnvGuard::new(&vars).await;

            let db_path = data_dir.join("data2x.db");
            let db = crate::db::open(db_path.to_str().expect("临时库路径须为 UTF-8"))
                .await
                .expect("打开临时 SQLite 失败");
            let cfg = crate::state::Settings {
                engine: "native".into(),
                st_url: "http://127.0.0.1:1".into(),
                work_dir: data_dir.join("runs").to_string_lossy().to_string(),
                retries: 0,
                poll_ms: 1000,
                webhook: None,
                webhook_kind: "dingtalk".into(),
                webhook_on: "fail".into(),
                max_runs: 1,
                role: "all".into(),
                internal_token: "system-test-token".into(),
                executor_url: None,
                notify_url: None,
                deps: vec![],
                auth_on: false,
                session_hours: 1,
            };
            let state = AppState {
                db,
                st: crate::engine::seatunnel::StClient::new("http://127.0.0.1:1"),
                native: std::sync::Arc::new(crate::engine::native::Hub::new()),
                running: Default::default(),
                sem: std::sync::Arc::new(tokio::sync::Semaphore::new(1)),
                gate: std::sync::Arc::new(crate::engine::resource::Gate::new()),
                limiter: std::sync::Arc::new(crate::engine::ratelimit::Limiter::default()),
                cfg: std::sync::Arc::new(cfg),
            };
            let app = routes().with_state(state.clone());
            Self {
                state,
                app,
                root,
                env,
            }
        }

        fn backup_dir(&self) -> PathBuf {
            self.root.join("data").join("backups")
        }

        /// 走真实 HTTP handler 做一次手动备份，返回 JSON 响应与状态码。
        async fn create_backup(&self) -> (StatusCode, Value) {
            let resp = call(&self.app, "POST", "/api/system/backup").await;
            let status = resp.status();
            (status, json_body(resp).await)
        }

        /// 显式收尾：先关连接池并丢掉所有 pool 克隆，再删临时目录（Windows 文件
        /// 句柄未释放时删不掉）。
        async fn cleanup(self) {
            let Fixture {
                state,
                app,
                root,
                env,
            } = self;
            let db = state.db.clone();
            drop(app);
            drop(state);
            db.close().await;
            drop(db);
            drop(env);
            let _ = std::fs::remove_dir_all(&root);
        }
    }

    async fn call(app: &Router, method: &str, uri: &str) -> Response {
        app.clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .body(Body::empty())
                    .expect("构造测试请求"),
            )
            .await
            .expect("Router 不应失败")
    }

    async fn json_body(resp: Response) -> Value {
        let bytes = axum::body::to_bytes(resp.into_body(), 16 * 1024 * 1024)
            .await
            .expect("读取响应体");
        serde_json::from_slice(&bytes).expect("响应应为 JSON")
    }

    async fn text_body(resp: Response) -> String {
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .expect("读取错误响应体");
        String::from_utf8_lossy(&bytes).into_owned()
    }

    /// 取指定文件最新一条下载审计：(user, bytes, total_bytes, result, note)。
    async fn latest_audit(
        db: &SqlitePool,
        file: &str,
    ) -> Option<(String, i64, i64, String, String)> {
        sqlx::query_as::<_, (String, i64, i64, String, String)>(
            "SELECT user, bytes, total_bytes, result, note FROM backup_download_audit \
             WHERE file = ? ORDER BY id DESC LIMIT 1",
        )
        .bind(file)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
    }

    /// 等后台收尾任务把审计行更新到期望结果（流结束后由 spawn 的 task 写入，非同步）。
    ///
    /// 按 id 顺序扫描该文件的全部审计行，而不是只看最新一行：并发用例里
    /// 第一笔下载的 `started` 行之后又插入了第二笔的 `rejected_busy` 行，
    /// 只看最新行会永远看不到第一笔收尾成 `aborted`。
    async fn wait_audit(
        db: &SqlitePool,
        file: &str,
        mut ok: impl FnMut(&str) -> bool,
    ) -> (String, i64, i64, String, String) {
        for _ in 0..300 {
            let rows = sqlx::query_as::<_, (String, i64, i64, String, String)>(
                "SELECT user, bytes, total_bytes, result, note FROM backup_download_audit \
                 WHERE file = ? ORDER BY id",
            )
            .bind(file)
            .fetch_all(db)
            .await
            .ok();
            if let Some(rows) = rows {
                if let Some(row) = rows.into_iter().find(|row| ok(&row.3)) {
                    return row;
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("等待 {file} 的下载审计收尾超时");
    }

    async fn wait_active_downloads(expected: usize) -> usize {
        for _ in 0..200 {
            let active = backup::active_downloads();
            if active == expected {
                return active;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        backup::active_downloads()
    }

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

    #[test]
    fn truthy_only_accepts_explicit_truthy_values() {
        for yes in ["1", "true", "TRUE", " yes ", "on"] {
            assert!(truthy(Some(yes)), "{yes:?} 应为真");
        }
        for no in [
            None,
            Some(""),
            Some("0"),
            Some("false"),
            Some("no"),
            Some("off"),
            Some("2"),
        ] {
            assert!(!truthy(no), "{no:?} 应为假");
        }
    }

    /// P2-08：备份响应/清单暴露 DB 与恢复完整性、文件 sha256；列表与 `?verify=1`
    /// 能读到 manifest；篡改 DB 内容（大小不变）或 manifest 后校验能检出。
    #[tokio::test]
    async fn create_backup_exposes_manifest_and_verify_detects_tamper() {
        let f = Fixture::new("manifest", &[]).await;
        let (status, v) = f.create_backup().await;
        assert_eq!(status, StatusCode::OK, "创建备份应 200：{v}");
        assert_eq!(v["ok"], true, "正常备份应为可恢复：{v}");
        assert_eq!(v["recoverable"], true);
        assert_eq!(v["integrity"], "ok");
        assert_eq!(v["db_integrity"], "ok");
        assert_eq!(v["recovery_integrity"], "ok");
        assert_eq!(v["key_included"], true);
        assert_eq!(v["dbt_config_included"], true);
        assert_eq!(v["encrypted_credentials"], 0);
        assert_eq!(v["decrypted_credentials"], 0);
        assert_eq!(v["trigger"], "manual");
        let file = v["file"].as_str().expect("file").to_string();
        assert!(
            file.starts_with("data2x-") && file.ends_with(".db"),
            "{file}"
        );
        let bytes = v["bytes"].as_u64().expect("bytes");
        assert!(bytes > 0);

        // 落盘：db + key + manifest + sha256 + 两个 dbt 配置副本
        let dir = f.backup_dir();
        for name in [
            file.clone(),
            backup::key_name(&file),
            backup::manifest_name(&file),
            backup::manifest_sha_name(&file),
            format!("{}.dbt-profiles.yml", file.trim_end_matches(".db")),
            format!("{}.dbt-dbt_project.yml", file.trim_end_matches(".db")),
        ] {
            assert!(dir.join(&name).is_file(), "缺少备份配套文件 {name}");
        }
        let manifest_path = dir.join(backup::manifest_name(&file));
        let manifest_bytes = std::fs::read(&manifest_path).expect("读 manifest");
        let manifest: Value = serde_json::from_slice(&manifest_bytes).expect("manifest 应为 JSON");
        assert_eq!(manifest["version"], 1);
        assert_eq!(manifest["backup"], file.as_str());
        assert_eq!(manifest["db_integrity"], "ok");
        assert_eq!(manifest["recovery_integrity"], "ok");
        assert_eq!(manifest["key_included"], true);
        assert_eq!(manifest["dbt_config_included"], true);
        let files = manifest["files"].as_array().expect("files");
        let roles: Vec<&str> = files
            .iter()
            .map(|x| x["role"].as_str().unwrap_or(""))
            .collect();
        assert!(
            roles.iter().filter(|r| **r == "db").count() == 1,
            "{roles:?}"
        );
        assert!(
            roles.iter().filter(|r| **r == "key").count() == 1,
            "{roles:?}"
        );
        assert!(
            roles.iter().filter(|r| **r == "dbt_config").count() == 2,
            "{roles:?}"
        );
        for entry in files {
            assert_eq!(
                entry["sha256"].as_str().map(str::len),
                Some(64),
                "每个文件都要有 64 位 sha256：{entry}"
            );
            assert!(entry["bytes"].as_u64().unwrap_or(0) > 0, "{entry}");
        }
        // sidecar 里记录的 manifest 摘要 == 响应里的 manifest_sha256，且与实际 manifest 字节 sha256 一致
        let sidecar = std::fs::read_to_string(dir.join(backup::manifest_sha_name(&file)))
            .expect("读 manifest sidecar");
        let sidecar_sha = sidecar.split_whitespace().next().unwrap_or("").to_string();
        assert_eq!(sidecar_sha.len(), 64);
        assert_eq!(v["manifest_sha256"], sidecar_sha.as_str());
        use sha2::{Digest, Sha256};
        let actual_sha = {
            let digest = Sha256::digest(&manifest_bytes);
            digest
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        };
        assert_eq!(
            actual_sha, sidecar_sha,
            "sidecar 应等于 manifest 实际字节的 sha256"
        );

        // 默认列表：保留旧字段 + 新字段；不包含 verify=1 才有的逐文件明细
        let resp = call(&f.app, "GET", "/api/system/backups").await;
        assert_eq!(resp.status(), StatusCode::OK);
        let list = json_body(resp).await;
        let items = list["items"].as_array().expect("items");
        assert_eq!(items.len(), 1, "{list}");
        let item = &items[0];
        assert_eq!(item["file"], file.as_str());
        assert_eq!(item["bytes"], bytes as i64);
        assert_eq!(item["integrity"], "ok");
        assert_eq!(item["ok"], true);
        assert_eq!(item["recoverable"], true);
        assert_eq!(item["db_integrity"], "ok");
        assert_eq!(item["recovery_integrity"], "ok");
        assert_eq!(item["key_included"], true);
        assert_eq!(item["manifest_file"], backup::manifest_name(&file));
        assert_eq!(item["manifest_sha256"], sidecar_sha.as_str());
        assert_eq!(item["manifest_missing"], false);
        assert!(
            item.get("files").is_none(),
            "默认列表不做逐文件校验：{item}"
        );
        assert!(item.get("problems").is_none());

        // verify=1：完整校验通过
        let resp = call(&f.app, "GET", "/api/system/backups?verify=1").await;
        assert_eq!(resp.status(), StatusCode::OK);
        let verified = json_body(resp).await;
        let item = &verified["items"][0];
        assert_eq!(item["ok"], true, "{item}");
        assert_eq!(item["verdict"], "ok", "{item}");
        assert_eq!(item["integrity"], "ok");
        assert_eq!(item["decrypted_credentials"], 0);
        let vfiles = item["files"].as_array().expect("verify=1 应返回 files");
        assert_eq!(vfiles.len(), 4, "db + key + 2 份 dbt 配置：{vfiles:?}");
        assert!(vfiles.iter().all(|x| x["ok"] == true), "{vfiles:?}");
        assert_eq!(item["problems"].as_array().map(Vec::len), Some(0));

        // 篡改 1：只改 DB 内容一个字节（大小不变）→ 默认列表只 stat 不重算 hash 仍 ok，
        // verify=1 必须检出 sha256 不匹配且整体 ok=false。
        let db_path = dir.join(&file);
        let mut raw = std::fs::read(&db_path).expect("读 db");
        let last = raw.len() - 1;
        raw[last] ^= 0xff;
        std::fs::write(&db_path, &raw).expect("写回被篡改的 db");
        let resp = call(&f.app, "GET", "/api/system/backups").await;
        let list = json_body(resp).await;
        assert_eq!(list["items"][0]["ok"], true, "默认列表不重算大文件 hash");
        let resp = call(&f.app, "GET", "/api/system/backups?verify=1").await;
        let verified = json_body(resp).await;
        let item = &verified["items"][0];
        assert_eq!(item["ok"], false, "篡改 DB 必须被 verify 检出：{item}");
        assert_eq!(item["verdict"], "fail:sha256_mismatch", "{item}");
        assert!(
            item["integrity"]
                .as_str()
                .unwrap_or("")
                .starts_with("fail:"),
            "{item}"
        );
        assert!(
            item["problems"]
                .as_array()
                .map(|p| p
                    .iter()
                    .any(|x| x.as_str().unwrap_or("").contains("sha256")))
                .unwrap_or(false),
            "problems 应指出 sha256 不匹配：{item}"
        );
        assert!(item["decrypted_credentials"] == 0);

        // 篡改 2：往 manifest 末尾追加内容（sidecar 不再匹配）→ 即使默认列表也检出。
        let manifest_path = dir.join(backup::manifest_name(&file));
        let mut mraw = std::fs::read(&manifest_path).expect("读 manifest");
        mraw.extend_from_slice(b"\n");
        std::fs::write(&manifest_path, &mraw).expect("写回被篡改的 manifest");
        let resp = call(&f.app, "GET", "/api/system/backups").await;
        let list = json_body(resp).await;
        let item = &list["items"][0];
        assert_eq!(item["ok"], false, "{item}");
        assert_eq!(item["recoverable"], false);
        assert_eq!(item["integrity"], "fail:manifest_hash_mismatch", "{item}");
        assert_eq!(item["recovery_integrity"], "fail:manifest_hash_mismatch");
        assert_eq!(item["manifest_missing"], false);

        // verify=1 同样 fail，且给出同样原因
        let resp = call(&f.app, "GET", "/api/system/backups?verify=1").await;
        let verified = json_body(resp).await;
        let item = &verified["items"][0];
        assert_eq!(item["ok"], false);
        assert_eq!(item["verdict"], "fail:manifest_hash_mismatch", "{item}");

        f.cleanup().await;
    }

    /// P2-09：小文件正常下载必须是流式响应（有 Content-Length，body 与磁盘逐字节
    /// 一致），旧响应头保留，并写审计行 `ok`（用户/文件/字节/结果）。
    #[tokio::test]
    async fn download_streams_file_with_headers_and_ok_audit() {
        let f = Fixture::new("stream", &[]).await;
        let (_, created) = f.create_backup().await;
        let file = created["file"].as_str().expect("file").to_string();
        let disk = f.backup_dir().join(&file);
        let expect = std::fs::read(&disk).expect("读备份文件");
        let total = expect.len() as u64;

        let resp = call(&f.app, "GET", &format!("/api/system/backup/{file}")).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let head = resp.headers().clone();
        assert_eq!(
            head.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()),
            Some("application/octet-stream")
        );
        assert_eq!(
            head.get(header::CONTENT_DISPOSITION)
                .and_then(|v| v.to_str().ok()),
            Some(format!("attachment; filename=\"{file}\"").as_str())
        );
        assert_eq!(
            head.get(header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok()),
            Some(total),
            "Content-Length 必须等于磁盘文件大小"
        );
        assert_eq!(
            head.get(header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            head.get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        // 测试夹具里刚建的库很小，整份读完比对；生产由 GuardedDownloadReader 分块读取。
        assert!(total > 0);
        let body = axum::body::to_bytes(resp.into_body(), 64 * 1024 * 1024)
            .await
            .expect("读取下载响应体");
        assert_eq!(body.len() as u64, total, "实际收到字节数 = Content-Length");
        assert_eq!(
            &body[..],
            &expect[..],
            "流式下载内容必须与备份文件逐字节一致"
        );

        let (user, bytes, total_bytes, result, note) =
            wait_audit(&f.state.db, &file, |r| r == "ok").await;
        assert_eq!(user, "local", "auth off 时审计用户记为 local");
        assert_eq!(bytes, total as i64, "审计 bytes = 实际送出字节");
        assert_eq!(total_bytes, total as i64, "审计 total_bytes = 文件大小");
        assert_eq!(result, "ok");
        assert_eq!(note, "");
        // 响应体读完后并发名额应已释放
        assert_eq!(
            wait_active_downloads(0).await,
            0,
            "下载完成后并发名额必须释放"
        );

        f.cleanup().await;
    }

    /// P2-09：metadata 大小硬校验（413 + 审计 rejected_too_large），以及缺失 404
    /// （无记录 / 有记录但文件没了）与审计 not_found。
    #[tokio::test]
    async fn download_rejects_oversize_and_missing_with_audit() {
        let f = Fixture::new("limits", &[]).await;
        let (_, created) = f.create_backup().await;
        let file = created["file"].as_str().expect("file").to_string();
        let total = created["bytes"].as_u64().expect("bytes");

        // 超限：把上限调到 1 字节（每次请求读 env，无需重启/重建 fixture）。
        std::env::set_var(backup::DOWNLOAD_MAX_BYTES_ENV, "1");
        let resp = call(&f.app, "GET", &format!("/api/system/backup/{file}")).await;
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE, "超限必须 413");
        let text = text_body(resp).await;
        assert!(
            text.contains("超过下载上限") && text.contains(&total.to_string()),
            "413 错误文案应含实际大小与上限提示：{text}"
        );
        let (user, bytes, total_bytes, result, note) = latest_audit(&f.state.db, &file)
            .await
            .expect("应有拒绝审计");
        assert_eq!(user, "local");
        assert_eq!(bytes, 0);
        assert_eq!(total_bytes, total as i64);
        assert_eq!(result, "rejected_too_large", "{note}");
        assert!(note.contains("超过上限"), "{note}");
        assert_eq!(backup::active_downloads(), 0, "超限拒绝不应占用并发名额");
        // 超限请求没有生成 started 行：只应有 1 条审计
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM backup_download_audit WHERE file = ?")
                .bind(&file)
                .fetch_one(&f.state.db)
                .await
                .expect("count audit");
        assert_eq!(count, 1);

        // 恢复默认上限后应能正常下载（证明 413 只由上限触发，不是文件坏了）
        std::env::remove_var(backup::DOWNLOAD_MAX_BYTES_ENV);
        let resp = call(&f.app, "GET", &format!("/api/system/backup/{file}")).await;
        assert_eq!(resp.status(), StatusCode::OK, "默认上限下应能下载");
        let body = axum::body::to_bytes(resp.into_body(), 64 * 1024 * 1024)
            .await
            .expect("读响应体");
        assert_eq!(body.len() as u64, total);

        // 缺失 1：backup_log 没有这条记录 → 404 "备份不存在" + 审计 not_found
        let ghost = "data2x-20000101-000000.db";
        let resp = call(&f.app, "GET", &format!("/api/system/backup/{ghost}")).await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        let text = text_body(resp).await;
        assert!(text.contains("备份不存在"), "应提示备份不存在：{text}");
        let (_, bytes, total_bytes, result, _) = latest_audit(&f.state.db, ghost)
            .await
            .expect("缺失也应审计");
        assert_eq!(result, "not_found");
        assert_eq!(bytes, 0);
        assert_eq!(total_bytes, 0);

        // 缺失 2：有记录但文件被手工删了 → 404 "备份文件不存在" + 审计 not_found
        let gone = "data2x-20000101-000001.db";
        sqlx::query(
            "INSERT INTO backup_log (at, file, bytes, integrity, trigger, message) VALUES (?,?,?,?,?,?)",
        )
        .bind("2026-12-05T02:30:00+08:00")
        .bind(gone)
        .bind(123i64)
        .bind("ok")
        .bind("manual")
        .bind("")
        .execute(&f.state.db)
        .await
        .expect("插入幽灵备份记录");
        let resp = call(&f.app, "GET", &format!("/api/system/backup/{gone}")).await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        let text = text_body(resp).await;
        assert!(text.contains("备份文件不存在"), "应提示文件不存在：{text}");
        let (_, bytes, total_bytes, result, note) = latest_audit(&f.state.db, gone)
            .await
            .expect("缺失文件也应审计");
        assert_eq!(result, "not_found");
        assert_eq!(bytes, 0);
        assert_eq!(total_bytes, 0);
        assert!(note.contains("不存在") || note.contains("删除"), "{note}");

        // 非法文件名仍然是 400（白名单不变）
        let resp = call(&f.app, "GET", "/api/system/backup/..%2F..%2Fdata2x.db").await;
        assert!(
            matches!(
                resp.status(),
                StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND
            ),
            "路径穿越应被拒：{}",
            resp.status()
        );

        f.cleanup().await;
    }

    /// P2-09：并发限制（默认由 env 配置，这里设 1）——第一个流未读完时第二个请求
    /// 429 并审计 rejected_busy；首个响应体被丢弃后释放名额（审计 aborted），
    /// 后续请求恢复正常。
    #[tokio::test]
    async fn download_concurrency_limit_returns_429_then_recovers() {
        let f = Fixture::new("concurrency", &[]).await;
        let (_, created) = f.create_backup().await;
        let file = created["file"].as_str().expect("file").to_string();
        let total = created["bytes"].as_u64().expect("bytes");
        std::env::set_var(backup::DOWNLOAD_CONCURRENCY_ENV, "1");

        // 请求 1：拿到 200 响应体但先不读，模拟慢客户端占住名额。
        let resp1 = call(&f.app, "GET", &format!("/api/system/backup/{file}")).await;
        assert_eq!(resp1.status(), StatusCode::OK);
        assert_eq!(
            wait_active_downloads(1).await,
            1,
            "第一个流-response 存活期间应占用 1 个并发名额"
        );

        // 请求 2：并发已满 → 429，错误文案明确，且审计 rejected_busy。
        let resp2 = call(&f.app, "GET", &format!("/api/system/backup/{file}")).await;
        assert_eq!(
            resp2.status(),
            StatusCode::TOO_MANY_REQUESTS,
            "并发超限必须 429"
        );
        let text = text_body(resp2).await;
        assert!(
            text.contains("并发数已达上限"),
            "429 文案应说明并发上限：{text}"
        );
        let (user, bytes, total_bytes, result, note) = latest_audit(&f.state.db, &file)
            .await
            .expect("并发拒绝也要审计");
        assert_eq!(user, "local");
        assert_eq!(bytes, 0);
        assert_eq!(total_bytes, total as i64);
        assert_eq!(result, "rejected_busy", "{note}");
        assert!(note.contains("并发"), "{note}");
        assert_eq!(backup::active_downloads(), 1, "被拒绝的请求不得占用名额");

        // 丢弃第一个未读完的响应体 → 读取器 Drop：记 aborted 并释放名额。
        drop(resp1);
        let (_, bytes, total_bytes, result, _) =
            wait_audit(&f.state.db, &file, |r| r == "aborted").await;
        assert_eq!(result, "aborted");
        assert!(bytes >= 0 && bytes <= total as i64);
        assert_eq!(total_bytes, total as i64);
        assert_eq!(
            wait_active_downloads(0).await,
            0,
            "响应体丢弃后必须释放名额"
        );

        // 请求 3：名额已释放，恢复正常流式下载并成功收尾。
        let resp3 = call(&f.app, "GET", &format!("/api/system/backup/{file}")).await;
        assert_eq!(resp3.status(), StatusCode::OK, "释放后应恢复可下载");
        let body = axum::body::to_bytes(resp3.into_body(), 64 * 1024 * 1024)
            .await
            .expect("读响应体");
        assert_eq!(body.len() as u64, total);
        let (_, bytes, total_bytes, result, _) =
            wait_audit(&f.state.db, &file, |r| r == "ok").await;
        assert_eq!(result, "ok");
        assert_eq!(bytes, total as i64);
        assert_eq!(total_bytes, total as i64);
        assert_eq!(wait_active_downloads(0).await, 0);

        // 审计中应能同时看到 rejected_busy / aborted / ok 三种结果
        let results: Vec<String> = sqlx::query_scalar(
            "SELECT result FROM backup_download_audit WHERE file = ? ORDER BY id",
        )
        .bind(&file)
        .fetch_all(&f.state.db)
        .await
        .expect("查审计结果");
        assert!(results.iter().any(|r| r == "rejected_busy"), "{results:?}");
        assert!(results.iter().any(|r| r == "aborted"), "{results:?}");
        assert!(results.iter().any(|r| r == "ok"), "{results:?}");

        f.cleanup().await;
    }

    /// 鉴权保持：auth_on=true 且无会话时下载/创建备份均应 401（不会因为改成流式
    /// 或加审计而绕过 admin 校验）。
    #[tokio::test]
    async fn backup_endpoints_still_require_admin_session() {
        let mut f = Fixture::new("auth", &[]).await;
        let mut cfg = (*f.state.cfg).clone();
        cfg.auth_on = true;
        f.state.cfg = std::sync::Arc::new(cfg);
        f.app = routes().with_state(f.state.clone());

        for (method, uri) in [
            ("POST", "/api/system/backup"),
            ("GET", "/api/system/backups"),
            ("GET", "/api/system/backup/data2x-20261205-023000.db"),
            ("DELETE", "/api/system/backup/data2x-20261205-023000.db"),
        ] {
            let resp = call(&f.app, method, uri).await;
            assert_eq!(
                resp.status(),
                StatusCode::UNAUTHORIZED,
                "{method} {uri} 无会话应 401"
            );
            let text = text_body(resp).await;
            assert!(text.contains("未登录"), "{method} {uri}: {text}");
        }
        // 未通过鉴权的请求不应产生下载审计
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM backup_download_audit")
            .fetch_one(&f.state.db)
            .await
            .unwrap_or(0);
        assert_eq!(count, 0, "401 在审计之前被拦截");

        f.cleanup().await;
    }

    /// 删除：日志行 + db + key + manifest + sidecar + dbt 副本全部清掉；不存在 404。
    #[tokio::test]
    async fn delete_backup_removes_manifest_key_and_dbt_copies() {
        let f = Fixture::new("delete", &[]).await;
        let (_, created) = f.create_backup().await;
        let file = created["file"].as_str().expect("file").to_string();
        let dir = f.backup_dir();
        let aux = [
            backup::key_name(&file),
            backup::manifest_name(&file),
            backup::manifest_sha_name(&file),
            format!("{}.dbt-profiles.yml", file.trim_end_matches(".db")),
            format!("{}.dbt-dbt_project.yml", file.trim_end_matches(".db")),
        ];
        for name in &aux {
            assert!(dir.join(name).is_file(), "删除前应存在 {name}");
        }
        let resp = call(&f.app, "DELETE", &format!("/api/system/backup/{file}")).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let v = json_body(resp).await;
        assert_eq!(v["ok"], true);
        assert_eq!(v["file"], file.as_str());
        assert!(!dir.join(&file).exists(), "db 应被删除");
        for name in &aux {
            assert!(!dir.join(name).exists(), "{name} 应随备份一起删除");
        }
        let resp = call(&f.app, "DELETE", &format!("/api/system/backup/{file}")).await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "重复删除应 404");
        let resp = call(&f.app, "GET", "/api/system/backups").await;
        let list = json_body(resp).await;
        assert_eq!(list["items"].as_array().map(Vec::len), Some(0));

        f.cleanup().await;
    }
}
