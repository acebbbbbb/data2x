//! 健康检查：`/api/health`（本进程 + 库）与 `/api/health/deps`（下游服务）。
//!
//! 为什么不能只回 `{"ok": true}`：进程活着不等于服务可用。SQLite 被写锁死、
//! 库文件所在盘写满、WAL 损坏，进程都还活着，但所有接口都会报错——编排层看到
//! 的却是「健康」，于是永远不重启、也永远不告警。所以这里至少要做一次真查询。
//!
//! `/api/health/deps` 是给拆分部署用的：控制面自己不搬数据，它的「可用」取决于
//! 执行器/通知/对外接口/建模四个下游。只看 control 是绿的没有意义。
//!
//! 探活本身必须快且有超时：健康检查不能把库锁或下游挂起拖成雪崩。库查询 2 秒、
//! 下游每个 1.5 秒、并发打。
//!
//! P2-04 信息暴露收敛：`/api/health/deps` 是**公开**路径（编排层/负载均衡探活不带登录态），
//! 但它的完整结果包含下游名称、原始 URL（可能带 userinfo/token query）、下游 `/api/health`
//! 的 `role/version` 与错误详情，属于内部拓扑信息。现在：
//! - 匿名访问只得到最小状态：`{ok, name, db, deps:[{name, ok, status}]}`；
//! - 完整详情只给**管理员**（登录 Cookie / 管理令牌，auth off 时本机视为管理员）或
//!   持有服务间共享令牌的内部探活（`x-d2x-token` 或 `Authorization: Bearer`）；
//! - 详情里的下游 URL 一律经过 [`sanitize_url`]：剥掉 userinfo、query、fragment，
//!   下游请求失败的错误文本也去掉 URL（`without_url`），避免凭据/查询串泄漏。

use crate::state::AppState;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Value};
use std::time::Duration;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/health/deps", get(deps))
}

/// 给库一次「活着且能应答」的机会。`SELECT 1` 足够：它要拿执行权，被写锁死时
/// 会一直等到 busy_timeout（10 秒）——所以外面套 2 秒超时，超时即判不健康。
async fn db_ok(st: &AppState) -> Option<String> {
    match tokio::time::timeout(
        Duration::from_secs(2),
        sqlx::query_scalar::<_, i64>("SELECT 1").fetch_one(&st.db),
    )
    .await
    {
        Ok(Ok(_)) => None,
        Ok(Err(e)) => Some(format!("查询失败：{e}")),
        Err(_) => Some("查询超时（>2s，库可能被写锁占住）".to_string()),
    }
}

fn db_text(db_err: &Option<String>) -> String {
    match db_err {
        None => "ok".to_string(),
        Some(e) => format!("error: {e}"),
    }
}

fn body(st: &AppState, db_err: Option<String>) -> (StatusCode, Value) {
    let ok = db_err.is_none();
    let code = if ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        code,
        json!({
            "ok": ok,
            "name": "data2x",
            "version": env!("CARGO_PKG_VERSION"),
            "role": st.cfg.role,
            "db": db_text(&db_err),
        }),
    )
}

async fn health(State(st): State<AppState>) -> (StatusCode, Json<Value>) {
    let (code, v) = body(&st, db_ok(&st).await);
    (code, Json(v))
}

// ———————————————— P2-04：探活详情的鉴权与脱敏 ————————————————

/// 常量时间比较，避免按字节提前返回给令牌猜测留时间差。
fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 内部探活令牌：`x-d2x-token: <token>` 或 `Authorization: Bearer <token>`。
/// 只从请求头取，不接受 query string（URL 会进访问日志/Referer）。
fn internal_probe_token(headers: &HeaderMap) -> Option<String> {
    if let Some(v) = headers.get("x-d2x-token").and_then(|v| v.to_str().ok()) {
        let t = v.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    let v = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())?
        .trim();
    let rest = v
        .strip_prefix("Bearer ")
        .or_else(|| v.strip_prefix("bearer "))?
        .trim();
    if rest.is_empty() {
        None
    } else {
        Some(rest.to_string())
    }
}

/// 完整详情可见：管理员会话/管理令牌，或服务间共享令牌（内部探活）。
/// `auth_on=false` 时 `require_admin` 按全局语义放行（本地/内网联调即管理员）。
async fn can_see_details(st: &AppState, headers: &HeaderMap) -> bool {
    let expected = st.cfg.internal_token.trim();
    if !expected.is_empty() {
        if let Some(token) = internal_probe_token(headers) {
            if ct_eq(&token, expected) {
                return true;
            }
        }
    }
    crate::api::auth::require_admin(st, headers).await.is_ok()
}

/// 对外输出前的 URL 脱敏：只保留 `scheme://host[:port][/path]`。
/// 剥掉 userinfo（`user:pass@` / `token@`）、`?query`、`#fragment`（含其中的凭据）。
fn sanitize_url(raw: &str) -> String {
    let raw = raw.trim();
    let (scheme, rest) = match raw.find("://") {
        Some(i) => (Some(&raw[..i]), &raw[i + 3..]),
        None => (None, raw),
    };
    // fragment 在最前（可能包含 '?'），先剥；再剥 query。
    let rest = rest.split('#').next().unwrap_or(rest);
    let rest = rest.split('?').next().unwrap_or(rest);
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    // userinfo 是 authority 最后一个 '@' 之前的一切（密码里也可能含 '@'，用 rsplit）。
    let hostport = authority.rsplit('@').next().unwrap_or(authority);
    // 双保险：path 里若还残留 query/fragment 也去掉。
    let path = path.split('#').next().unwrap_or(path);
    let path = path.split('?').next().unwrap_or(path);
    match scheme {
        Some(s) => format!("{s}://{hostport}{path}"),
        None => format!("{hostport}{path}"),
    }
}

/// 公开视图里单个依赖只保留最小状态：name / ok / status（HTTP 状态码，没有则 null）。
fn deps_public_item(d: &Value) -> Value {
    json!({
        "name": d.get("name").cloned().unwrap_or(Value::Null),
        "ok": d.get("ok").and_then(Value::as_bool).unwrap_or(false),
        "status": d.get("status").cloned().unwrap_or(Value::Null),
    })
}

/// 公开视图：只有 `{ok, name, db, deps}`；不含 version/role/mode/url/error/detail/内部下游输出。
fn deps_public_response(ok: bool, name: &str, db_ok: bool, deps: &[Value]) -> Value {
    json!({
        "ok": ok,
        "name": name,
        "db": if db_ok { "ok" } else { "error" },
        "deps": deps.iter().map(deps_public_item).collect::<Vec<_>>(),
    })
}

fn deps_status_code(ok: bool) -> StatusCode {
    if ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    }
}

async fn deps(State(st): State<AppState>, headers: HeaderMap) -> (StatusCode, Json<Value>) {
    let detailed = can_see_details(&st, &headers).await;
    let db_err = db_ok(&st).await;
    let db_healthy = db_err.is_none();
    let configured = st.cfg.deps.clone();
    let mode = if st.cfg.role == "all" {
        "all-in-one"
    } else {
        "single"
    };

    // 单体模式没有下游：全部子功能都在本进程里，deps 为空即代表「无外部依赖」。
    if configured.is_empty() {
        let ok = db_healthy;
        let body = if detailed {
            json!({
                "ok": ok,
                "name": "data2x",
                "version": env!("CARGO_PKG_VERSION"),
                "role": st.cfg.role,
                "db": db_text(&db_err),
                "mode": mode,
                "deps": [],
            })
        } else {
            deps_public_response(ok, "data2x", db_healthy, &[])
        };
        return (deps_status_code(ok), Json(body));
    }

    let mut list: Vec<Value> = Vec::new();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(1500))
        .build();
    let client = match client {
        Ok(c) => c,
        Err(e) => {
            // 不把客户端构建错误当详情返回给匿名调用方；内部仍保留明确失败项。
            list.push(json!({
                "name": "client",
                "ok": false,
                "status": Value::Null,
                "error": e.to_string(),
            }));
            let ok = db_healthy && false;
            let body = if detailed {
                json!({
                    "ok": ok,
                    "name": "data2x",
                    "version": env!("CARGO_PKG_VERSION"),
                    "role": st.cfg.role,
                    "db": db_text(&db_err),
                    "deps": list,
                })
            } else {
                deps_public_response(ok, "data2x", db_healthy, &list)
            };
            return (deps_status_code(ok), Json(body));
        }
    };

    // 并发打，避免四个下游 × 1.5 秒串成 6 秒——探活必须秒回。
    let mut tasks = Vec::new();
    for d in configured {
        let c = client.clone();
        let token = st.cfg.internal_token.clone();
        // 真实请求用原始 URL（可能含内网认证/查询参数）；输出只用脱敏后的 URL。
        let base = d.url.trim_end_matches('/').to_string();
        let safe_url = sanitize_url(&d.url);
        let name = d.name.clone();
        tasks.push(tokio::spawn(async move {
            let url = format!("{base}/api/health");
            match c.get(&url).header("x-d2x-token", token).send().await {
                Ok(r) => {
                    let code = r.status();
                    let body: Value = r.json().await.unwrap_or(Value::Null);
                    let inner_ok = body.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                    json!({
                        "name": name,
                        "url": safe_url,
                        "ok": code.is_success() && inner_ok,
                        "status": code.as_u16(),
                        "detail": body,
                    })
                }
                Err(e) => {
                    // without_url：去掉错误文本里的完整请求 URL（可能含 userinfo/query 凭据）
                    let msg = e.without_url().to_string();
                    json!({
                        "name": name,
                        "url": safe_url,
                        "ok": false,
                        "status": Value::Null,
                        "error": msg,
                    })
                }
            }
        }));
    }

    let mut list = Vec::new();
    for t in tasks {
        match t.await {
            Ok(v) => list.push(v),
            Err(e) => list.push(json!({
                "name": "?",
                "ok": false,
                "status": Value::Null,
                "error": format!("探活任务失败：{e}"),
            })),
        }
    }
    let all_deps_ok = list
        .iter()
        .all(|d| d.get("ok").and_then(|v| v.as_bool()).unwrap_or(false));
    let ok = db_healthy && all_deps_ok;
    let body = if detailed {
        json!({
            "ok": ok,
            "name": "data2x",
            "version": env!("CARGO_PKG_VERSION"),
            "role": st.cfg.role,
            "db": db_text(&db_err),
            "deps": list,
        })
    } else {
        deps_public_response(ok, "data2x", db_healthy, &list)
    };
    (deps_status_code(ok), Json(body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use axum::Router;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tower::ServiceExt;

    fn base_settings(deps: Vec<crate::state::Dep>) -> crate::state::Settings {
        crate::state::Settings {
            engine: "native".into(),
            st_url: "http://127.0.0.1:1".into(),
            work_dir: std::env::temp_dir()
                .join("d2x-health-tests")
                .to_string_lossy()
                .to_string(),
            retries: 0,
            poll_ms: 1000,
            webhook: None,
            webhook_kind: "dingtalk".into(),
            webhook_on: "fail".into(),
            max_runs: 1,
            role: "all".into(),
            internal_token: "health-internal-token".into(),
            executor_url: None,
            notify_url: None,
            deps,
            auth_on: true,
            session_hours: 24,
        }
    }

    async fn test_state(deps: Vec<crate::state::Dep>) -> (AppState, std::path::PathBuf) {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "d2x-health-test-{}-{}-{}.db",
            std::process::id(),
            nanos,
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let db = crate::db::open(path.to_str().unwrap()).await.unwrap();
        let cfg = base_settings(deps);
        let st = AppState {
            db,
            st: crate::engine::seatunnel::StClient::new(cfg.st_url.clone()),
            native: Arc::new(crate::engine::native::Hub::new()),
            running: Default::default(),
            sem: Arc::new(tokio::sync::Semaphore::new(1)),
            gate: Arc::new(crate::engine::resource::Gate::new()),
            limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
            cfg: Arc::new(cfg),
        };
        (st, path)
    }

    fn cleanup(path: &std::path::Path) {
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
    }

    async fn get_json(
        st: &AppState,
        uri: &str,
        headers: &[(&str, &str)],
    ) -> (StatusCode, Value, String) {
        let app = Router::new().merge(routes()).with_state(st.clone());
        let mut b = Request::builder().method("GET").uri(uri);
        for (k, v) in headers {
            b = b.header(*k, *v);
        }
        let resp = app.oneshot(b.body(Body::empty()).unwrap()).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 4 << 20)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&bytes).to_string();
        let v: Value = serde_json::from_str(&text)
            .unwrap_or_else(|e| panic!("响应不是 JSON: {e}; body={text}"));
        (status, v, text)
    }

    async fn add_admin_session(st: &AppState) -> String {
        let ts = "2026-01-01T00:00:00Z";
        let id = sqlx::query(
            "INSERT INTO app_user (username, password_hash, role, enabled, created_at, updated_at) \
             VALUES ('health-admin', 'hash-not-used-by-session', 'admin', 1, ?, ?)",
        )
        .bind(ts)
        .bind(ts)
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid();
        let token = crate::auth::create_session(&st.db, id, 24, "health-test", "127.0.0.1")
            .await
            .unwrap();
        format!("{}={token}", crate::api::auth::COOKIE)
    }

    fn keys(v: &Value) -> Vec<String> {
        let mut k: Vec<String> = v
            .as_object()
            .expect("应为 JSON 对象")
            .keys()
            .cloned()
            .collect();
        k.sort();
        k
    }

    #[test]
    fn p2_04_sanitize_url_strips_credentials_query_and_fragment() {
        // userinfo（含密码里带 '@'）、query、fragment 全部剥掉，只留 scheme://host[:port]/path。
        assert_eq!(
            sanitize_url("http://user:pass@10.0.0.5:8791/base?token=SECRET#frag"),
            "http://10.0.0.5:8791/base"
        );
        assert_eq!(
            sanitize_url("https://token@exec.internal/"),
            "https://exec.internal/"
        );
        assert_eq!(
            sanitize_url("http://u:p@ss@host:1/x?y=1#z"),
            "http://host:1/x"
        );
        assert_eq!(sanitize_url("http://host:8791?token=x"), "http://host:8791");
        assert_eq!(
            sanitize_url("http://host:8791/#frag?x=1"),
            "http://host:8791/"
        );
        assert_eq!(
            sanitize_url("http://host:8791/path?x=1#f"),
            "http://host:8791/path"
        );
        // 无 scheme 的写法也剥凭据。
        assert_eq!(sanitize_url("user:pass@host:9/path?a=b#c"), "host:9/path");
        // 普通地址原样保留。
        assert_eq!(
            sanitize_url("http://127.0.0.1:8791"),
            "http://127.0.0.1:8791"
        );
        assert_eq!(
            sanitize_url("http://127.0.0.1:8791/"),
            "http://127.0.0.1:8791/"
        );
    }

    #[test]
    fn p2_04_public_deps_view_only_keeps_name_ok_status() {
        let detailed = json!({
            "name": "executor",
            "url": "http://127.0.0.1:9/probe",
            "ok": true,
            "status": 200,
            "detail": {"ok": true, "role": "executor", "version": "9.9.9"},
            "error": "should-not-leak",
        });
        let pub_item = deps_public_item(&detailed);
        assert_eq!(keys(&pub_item), vec!["name", "ok", "status"]);
        assert_eq!(pub_item["name"], "executor");
        assert_eq!(pub_item["ok"], true);
        assert_eq!(pub_item["status"], 200);

        let body = deps_public_response(true, "data2x", true, &[detailed]);
        assert_eq!(keys(&body), vec!["db", "deps", "name", "ok"]);
        let text = body.to_string();
        for leak in [
            "url",
            "detail",
            "error",
            "version",
            "role",
            "127.0.0.1",
            "should-not-leak",
            "9.9.9",
        ] {
            assert!(!text.contains(leak), "公开视图泄漏 `{leak}`: {text}");
        }
        // 失败项在公开视图里是 ok=false / status=null，但同样不带 error/url。
        let failed = json!({"name": "notify", "url": "http://h:1/?t=x", "ok": false, "status": Value::Null, "error": "boom http://h:1/?t=x"});
        let pub_failed = deps_public_item(&failed);
        assert_eq!(keys(&pub_failed), vec!["name", "ok", "status"]);
        assert_eq!(pub_failed["ok"], false);
        assert_eq!(pub_failed["status"], Value::Null);
    }

    #[tokio::test]
    async fn p2_04_deps_anonymous_gets_minimal_status_for_unreachable_downstream() {
        // 下游不可达（127.0.0.1:9 拒绝连接），URL 里带 userinfo 与 token query。
        let (st, path) = test_state(vec![crate::state::Dep {
            name: "executor".into(),
            url: "http://probe-user:probe-pass@127.0.0.1:9/probe?token=QSECRET#frag".into(),
        }])
        .await;
        let (status, v, text) = get_json(&st, "/api/health/deps", &[]).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{text}");
        assert_eq!(keys(&v), vec!["db", "deps", "name", "ok"]);
        assert_eq!(v["ok"], false);
        assert_eq!(v["name"], "data2x");
        assert_eq!(v["db"], "ok");
        let item = &v["deps"][0];
        assert_eq!(keys(item), vec!["name", "ok", "status"]);
        assert_eq!(item["name"], "executor");
        assert_eq!(item["ok"], false);
        assert_eq!(item["status"], Value::Null);
        for leak in [
            "probe-user",
            "probe-pass",
            "QSECRET",
            "token=",
            "127.0.0.1",
            "probe",
            "url",
            "error",
            "version",
            "role",
        ] {
            assert!(!text.contains(leak), "匿名响应泄漏 `{leak}`: {text}");
        }

        // 持有内部探活令牌（两种写法）或管理员登录才得到完整详情；详情 URL 已脱敏。
        for (hdr_name, hdr_val) in [
            ("x-d2x-token", "health-internal-token"),
            ("authorization", "Bearer health-internal-token"),
        ] {
            let (status, v, text) = get_json(&st, "/api/health/deps", &[(hdr_name, hdr_val)]).await;
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{text}");
            assert_eq!(v["version"], env!("CARGO_PKG_VERSION"));
            assert_eq!(v["role"], "all");
            assert_eq!(
                keys(&v),
                vec!["db", "deps", "name", "ok", "role", "version"]
            );
            let item = &v["deps"][0];
            assert_eq!(item["url"], "http://127.0.0.1:9/probe", "{text}");
            assert_eq!(item["ok"], false);
            assert!(item.get("error").is_some(), "详情应保留错误: {text}");
            assert!(
                !text.contains("probe-user") && !text.contains("probe-pass"),
                "{text}"
            );
            assert!(
                !text.contains("QSECRET") && !text.contains("token="),
                "{text}"
            );
        }

        // 管理员会话同样可见详情。
        let admin_cookie = add_admin_session(&st).await;
        let (status, v, text) = get_json(
            &st,
            "/api/health/deps",
            &[("cookie", admin_cookie.as_str())],
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{text}");
        assert_eq!(v["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(v["deps"][0]["url"], "http://127.0.0.1:9/probe");
        assert!(
            !text.contains("probe-pass") && !text.contains("QSECRET"),
            "{text}"
        );

        // 错误的内部令牌 / 普通用户会话只能拿到公开最小状态。
        let (_, v, text) =
            get_json(&st, "/api/health/deps", &[("x-d2x-token", "wrong-token")]).await;
        assert_eq!(keys(&v), vec!["db", "deps", "name", "ok"], "{text}");
        assert!(v.get("version").is_none() && v.get("role").is_none());
        assert!(
            !text.contains("127.0.0.1") && !text.contains("probe"),
            "{text}"
        );

        let ts = "2026-01-01T00:00:00Z";
        let viewer_id = sqlx::query(
            "INSERT INTO app_user (username, password_hash, role, enabled, created_at, updated_at) \
             VALUES ('health-viewer', 'hash-not-used-by-session', 'viewer', 1, ?, ?)",
        )
        .bind(ts)
        .bind(ts)
        .execute(&st.db)
        .await
        .unwrap()
        .last_insert_rowid();
        let viewer_token =
            crate::auth::create_session(&st.db, viewer_id, 24, "health-test", "127.0.0.1")
                .await
                .unwrap();
        let viewer_cookie = format!("{}={viewer_token}", crate::api::auth::COOKIE);
        let (_, v, text) = get_json(
            &st,
            "/api/health/deps",
            &[("cookie", viewer_cookie.as_str())],
        )
        .await;
        assert_eq!(keys(&v), vec!["db", "deps", "name", "ok"], "{text}");
        assert!(v.get("version").is_none() && v.get("role").is_none());

        cleanup(&path);
    }

    #[tokio::test]
    async fn p2_04_deps_live_downstream_ok_public_minimal_admin_details() {
        // 本地起一个假下游：/api/health 返回 ok + role/version（内部信息）。
        let downstream = Router::new().fallback(|| async {
            Json(json!({"ok": true, "role": "executor", "version": "9.9.9", "db": "ok"}))
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, downstream).await;
        });

        let (st, path) = test_state(vec![crate::state::Dep {
            name: "executor".into(),
            url: format!("http://probe-user:probe-pass@127.0.0.1:{port}/base?token=QSECRET#frag"),
        }])
        .await;

        // 匿名：200（库与下游都健康），但只给 name/ok/status。
        let (status, v, text) = get_json(&st, "/api/health/deps", &[]).await;
        assert_eq!(status, StatusCode::OK, "{text}");
        assert_eq!(keys(&v), vec!["db", "deps", "name", "ok"]);
        assert_eq!(v["ok"], true);
        assert_eq!(v["db"], "ok");
        let item = &v["deps"][0];
        assert_eq!(keys(item), vec!["name", "ok", "status"]);
        assert_eq!(item["name"], "executor");
        assert_eq!(item["ok"], true);
        assert_eq!(item["status"], 200);
        for leak in [
            "probe-user",
            "probe-pass",
            "QSECRET",
            "token=",
            "127.0.0.1",
            "version",
            "role",
            "9.9.9",
            "url",
            "detail",
        ] {
            assert!(!text.contains(leak), "匿名响应泄漏 `{leak}`: {text}");
        }

        // 管理员：完整详情，URL 已脱敏（无 userinfo/query/fragment），下游内部输出保留。
        let admin_cookie = add_admin_session(&st).await;
        let (status, v, text) = get_json(
            &st,
            "/api/health/deps",
            &[("cookie", admin_cookie.as_str())],
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{text}");
        assert_eq!(v["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(v["role"], "all");
        assert_eq!(v["deps"][0]["url"], format!("http://127.0.0.1:{port}/base"));
        assert_eq!(v["deps"][0]["ok"], true);
        assert_eq!(v["deps"][0]["status"], 200);
        assert_eq!(v["deps"][0]["detail"]["role"], "executor");
        assert_eq!(v["deps"][0]["detail"]["version"], "9.9.9");
        assert!(
            !text.contains("probe-user") && !text.contains("probe-pass"),
            "{text}"
        );
        assert!(
            !text.contains("QSECRET") && !text.contains("token="),
            "{text}"
        );

        // 内部探活令牌：同样得到详情。
        let (status, v, text) = get_json(
            &st,
            "/api/health/deps",
            &[("x-d2x-token", "health-internal-token")],
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{text}");
        assert_eq!(v["role"], "all");
        assert_eq!(v["deps"][0]["url"], format!("http://127.0.0.1:{port}/base"));
        assert!(v.get("version").is_some());

        server.abort();
        cleanup(&path);
    }
}
