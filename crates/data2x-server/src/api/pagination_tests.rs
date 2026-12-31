//! PAGE-01/02/03 的 SQLite + HTTP 集成测试与 view fake 单元测试。
//!
//! 说明：
//! - 真实 SQL 路径走临时 SQLite 文件（`crates/data2x-server/../../data/_testtmp/pagination-tests/`），
//!   不依赖系统 TEMP（当前桌面环境默认 TEMP 有权限问题；见实现文档「环境注意点」）。
//! - 真实 Doris 在 QA 不可达：view 的跨源 keyset 用可注入 `FakeViewSource` 验证；真实 Doris
//!   的 `tasks()` SQL 能力（CAST/ORDER BY/绑定）仍属未验证开放项，不宣称真机通过。

use crate::api::pagination::{self, CursorToken, RunStatusFilter, Scalar};
use crate::api::runs::{self, AllSortKey, ViewQuery, ViewRow, ViewSource, ViewSourceError};
use crate::state::{AppState, Settings};
use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use axum::Router;
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::cmp::{Ordering as CmpOrdering, Reverse};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tower::ServiceExt;

static DB_SEQ: AtomicU64 = AtomicU64::new(0);

fn test_settings(auth_on: bool) -> Settings {
    Settings {
        engine: "native".into(),
        st_url: "http://127.0.0.1:1".into(),
        work_dir: test_db_dir().to_string_lossy().to_string(),
        retries: 0,
        poll_ms: 1000,
        webhook: None,
        webhook_kind: "dingtalk".into(),
        webhook_on: "fail".into(),
        max_runs: 1,
        role: "all".into(),
        internal_token: "pagination-test-token-0123456789abcdef0123456789abcdef".into(),
        executor_url: None,
        notify_url: None,
        deps: vec![],
        auth_on,
        session_hours: 24,
    }
}

fn test_db_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../data/_testtmp/pagination-tests")
}

async fn new_state(tag: &str, auth_on: bool) -> (AppState, PathBuf) {
    let dir = test_db_dir();
    std::fs::create_dir_all(&dir).expect("创建测试库目录失败");
    let n = DB_SEQ.fetch_add(1, Ordering::SeqCst);
    let path = dir.join(format!("{tag}-{}-{n}.db", std::process::id()));
    remove_db_files(&path);
    let db = crate::db::open(path.to_str().expect("测试库路径须为 UTF-8"))
        .await
        .expect("打开测试 SQLite 失败");
    let st = AppState {
        db,
        st: crate::engine::seatunnel::StClient::new("http://127.0.0.1:1".to_string()),
        native: Arc::new(crate::engine::native::Hub::new()),
        running: Default::default(),
        sem: Arc::new(tokio::sync::Semaphore::new(1)),
        gate: Arc::new(crate::engine::resource::Gate::new()),
        limiter: Arc::new(crate::engine::ratelimit::Limiter::default()),
        cfg: Arc::new(test_settings(auth_on)),
    };
    (st, path)
}

fn remove_db_files(path: &PathBuf) {
    let _ = std::fs::remove_file(path);
    let _ = std::fs::remove_file(format!("{}-wal", path.display()));
    let _ = std::fs::remove_file(format!("{}-shm", path.display()));
}

async fn cleanup(st: AppState, path: PathBuf) {
    st.db.close().await;
    remove_db_files(&path);
}

fn api_router(st: &AppState) -> Router {
    Router::new()
        .merge(crate::api::jobs::routes())
        .merge(crate::api::runs::routes())
        .with_state(st.clone())
}

async fn get_json_auth(app: &Router, uri: &str, token: Option<&str>) -> (StatusCode, Value) {
    let mut req = Request::builder().method(Method::GET).uri(uri);
    if let Some(t) = token {
        req = req.header("authorization", format!("Bearer {t}"));
    }
    let req = req.body(Body::empty()).expect("构造请求失败");
    let resp = app.clone().oneshot(req).await.expect("oneshot 失败");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 32 << 20)
        .await
        .expect("读取响应体失败");
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

async fn get_json(app: &Router, uri: &str) -> (StatusCode, Value) {
    get_json_auth(app, uri, None).await
}

async fn post_json(app: &Router, uri: &str, body: &str) -> (StatusCode, Value) {
    let req = Request::builder()
        .method(Method::POST)
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .expect("构造 POST 请求失败");
    let resp = app.clone().oneshot(req).await.expect("oneshot 失败");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 32 << 20)
        .await
        .expect("读取响应体失败");
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

/// 取第一页 + 用 next_cursor 取第二页（用于大集排序/筛选的白名单覆盖；完整翻完由
/// `walk_page` 在默认排序、tables 排序、runs 与 runs/all 等用例中覆盖）。
async fn first_two_pages(app: &Router, base: &str, limit: usize) -> (Value, Vec<Value>) {
    let sep = if base.contains('?') { '&' } else { '?' };
    let uri1 = format!("{base}{sep}pagination=cursor&limit={limit}");
    let (s, p1) = get_json(app, &uri1).await;
    assert_eq!(s, StatusCode::OK, "GET {uri1} 失败：{p1}");
    assert_eq!(p1["has_more"], true, "大集首页应有下一页：{p1}");
    let c = p1["next_cursor"]
        .as_str()
        .expect("首页 next_cursor")
        .to_string();
    let items1 = p1["items"].as_array().unwrap().clone();
    let uri2 = format!("{uri1}&cursor={}", enc(&c));
    let (s, p2) = get_json(app, &uri2).await;
    assert_eq!(s, StatusCode::OK, "GET {uri2} 失败：{p2}");
    assert_eq!(p2["total"], p1["total"], "两页 total 应一致");
    let mut items = items1;
    items.extend(p2["items"].as_array().unwrap().iter().cloned());
    (p1, items)
}

async fn expect_error(
    app: &Router,
    uri: &str,
    status: StatusCode,
    code: &str,
    field: Option<&str>,
) {
    let (s, body) = get_json(app, uri).await;
    assert_eq!(s, status, "GET {uri} 状态码不符，body={body}");
    assert!(
        body["error"].as_str().is_some_and(|m| !m.is_empty()),
        "错误体必须保留 error 字符串：{body}"
    );
    assert_eq!(body["code"], code, "GET {uri} 错误 code 不符，body={body}");
    if let Some(f) = field {
        assert_eq!(body["field"], f, "GET {uri} 错误 field 不符，body={body}");
    }
}

fn enc(s: &str) -> String {
    urlencoding::encode(s).into_owned()
}

/// 沿 `next_cursor` 走完所有页；校验 has_more/next_cursor 互斥、每页 <= limit、
/// total 在各页一致，并对 jobs/runs 校验 total == 实际条数。
async fn walk_page(
    app: &Router,
    base: &str,
    limit: usize,
    expected_total: Option<i64>,
) -> Vec<Value> {
    let sep = if base.contains('?') { '&' } else { '?' };
    let is_runs_all = base.starts_with("/api/runs/all");
    let mut out: Vec<Value> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut seen_total: Option<i64> = None;
    let mut pages = 0usize;
    loop {
        pages += 1;
        assert!(pages <= 400, "分页超过 400 页，cursor 可能没有前进：{base}");
        let mut uri = format!("{base}{sep}pagination=cursor&limit={limit}");
        if let Some(c) = &cursor {
            uri.push_str(&format!("&cursor={}", enc(c)));
        }
        let (status, body) = get_json(app, &uri).await;
        assert_eq!(status, StatusCode::OK, "GET {uri} 失败：{body}");
        let items = body["items"]
            .as_array()
            .unwrap_or_else(|| panic!("items 不是数组：{body}"));
        assert!(items.len() <= limit, "单页条数超过 limit：{uri}");
        let has_more = body["has_more"]
            .as_bool()
            .unwrap_or_else(|| panic!("has_more 不是布尔：{body}"));
        let nc = &body["next_cursor"];
        if let Some(t) = expected_total {
            assert_eq!(body["total"], json!(t), "total 不符：{uri}");
        }
        if is_runs_all {
            assert_eq!(
                body["total"],
                Value::Null,
                "runs/all v1 的 total 应恒为 null"
            );
        }
        match &body["total"] {
            Value::Number(n) => {
                let t = n.as_i64().expect("total 必须是整数");
                if let Some(prev) = seen_total {
                    assert_eq!(prev, t, "total 在翻页过程中不应变化：{uri}");
                }
                seen_total = Some(t);
            }
            Value::Null => {}
            other => panic!("total 形状非法：{other}"),
        }
        if has_more {
            let c = nc
                .as_str()
                .unwrap_or_else(|| panic!("has_more=true 但 next_cursor 不是非空字符串：{body}"));
            assert!(!c.is_empty(), "next_cursor 不能是空字符串");
            cursor = Some(c.to_string());
        } else {
            assert!(
                nc.is_null(),
                "has_more=false 时 next_cursor 必须为 null：{body}"
            );
            cursor = None;
        }
        out.extend(items.iter().cloned());
        if !has_more {
            break;
        }
    }
    if !is_runs_all {
        if let Some(t) = seen_total {
            assert_eq!(out.len() as i64, t, "翻页总数与 total 不一致：{base}");
        }
    }
    out
}

fn ids_of(items: &[Value]) -> Vec<i64> {
    items
        .iter()
        .map(|v| v["id"].as_i64().expect("item.id 必须是整数"))
        .collect()
}

fn assert_unique_all(items: &[Value], expected_count: usize) {
    let ids = ids_of(items);
    let mut sorted = ids.clone();
    sorted.sort_unstable();
    sorted.dedup();
    assert_eq!(ids.len(), expected_count, "条数不符");
    assert_eq!(sorted.len(), expected_count, "出现重复 id");
}

fn assert_sorted_by<T: Ord + std::fmt::Debug>(
    items: &[Value],
    label: &str,
    key: impl Fn(&Value) -> T,
) {
    let keys: Vec<T> = items.iter().map(&key).collect();
    for w in keys.windows(2) {
        assert!(
            w[0] <= w[1],
            "{label} 顺序错误：{:?} 排在了 {:?} 前面",
            w[0],
            w[1]
        );
    }
}

/* ------------------------------- 数据种子 ------------------------------- */

async fn add_conn(db: &SqlitePool, name: &str, kind: &str, host: &str, port: i64) -> i64 {
    let ts = "2026-01-01T00:00:00+08:00";
    sqlx::query(
        "INSERT INTO conn (name, kind, host, port, database, username, password, created_at, updated_at) \
         VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .bind(name)
    .bind(kind)
    .bind(host)
    .bind(port)
    .bind("dwd")
    .bind("tester")
    .bind("")
    .bind(ts)
    .bind(ts)
    .execute(db)
    .await
    .expect("插入测试连接失败")
    .last_insert_rowid()
}

async fn seed_conns(db: &SqlitePool, with_doris: bool) {
    add_conn(db, "src-1", "hana", "127.0.0.1", 30015).await;
    add_conn(db, "src-2", "hana", "127.0.0.1", 30016).await;
    add_conn(db, "src-3", "hana", "127.0.0.1", 30017).await;
    if with_doris {
        // 故意指向不可达端口：table/chain 不应访问它；需要 view 时快速失败 → 503。
        add_conn(db, "doris-down", "doris", "127.0.0.1", 1).await;
    }
}

#[allow(clippy::too_many_arguments)]
async fn insert_job(
    db: &SqlitePool,
    name: &str,
    source_conn_id: i64,
    target_db: &str,
    enabled: bool,
    created_at: &str,
    updated_at: &str,
) -> i64 {
    sqlx::query(
        "INSERT INTO job (name, source_conn_id, target_conn_id, target_db, enabled, created_at, updated_at) \
         VALUES (?,?,?,?,?,?,?)",
    )
    .bind(name)
    .bind(source_conn_id)
    .bind(2i64)
    .bind(target_db)
    .bind(if enabled { 1i64 } else { 0 })
    .bind(created_at)
    .bind(updated_at)
    .execute(db)
    .await
    .expect("插入测试 job 失败")
    .last_insert_rowid()
}

async fn insert_job_table(
    db: &SqlitePool,
    job_id: i64,
    source_schema: &str,
    source_table: &str,
    target_table: &str,
    load_mode: &str,
) -> i64 {
    let ts = "2026-01-01T00:00:00+08:00";
    sqlx::query(
        "INSERT INTO job_table (job_id, source_schema, source_table, target_table, load_mode, created_at, updated_at) \
         VALUES (?,?,?,?,?,?,?)",
    )
    .bind(job_id)
    .bind(source_schema)
    .bind(source_table)
    .bind(target_table)
    .bind(load_mode)
    .bind(ts)
    .bind(ts)
    .execute(db)
    .await
    .expect("插入测试 job_table 失败")
    .last_insert_rowid()
}

async fn insert_run(
    db: &SqlitePool,
    job_id: i64,
    status: &str,
    started_at: &str,
    message: Option<&str>,
) -> i64 {
    sqlx::query(
        "INSERT INTO run (job_id, trigger, status, total_tables, ok_tables, failed_tables, started_at, message) \
         VALUES (?,?,?,?,?,?,?,?)",
    )
    .bind(job_id)
    .bind("cron")
    .bind(status)
    .bind(1i64)
    .bind(0i64)
    .bind(0i64)
    .bind(started_at)
    .bind(message)
    .execute(db)
    .await
    .expect("插入测试 run 失败")
    .last_insert_rowid()
}

async fn insert_chain(db: &SqlitePool, name: &str, target_job_id: i64) -> i64 {
    let ts = "2026-01-01T00:00:00+08:00";
    sqlx::query(
        "INSERT INTO chain (name, source_conn_id, queue_sql, target_job_id, created_at, updated_at) \
         VALUES (?,?,?,?,?,?)",
    )
    .bind(name)
    .bind(1i64)
    .bind("SELECT 1")
    .bind(target_job_id)
    .bind(ts)
    .bind(ts)
    .execute(db)
    .await
    .expect("插入测试 chain 失败")
    .last_insert_rowid()
}

#[allow(clippy::too_many_arguments)]
async fn insert_chain_run(
    db: &SqlitePool,
    chain_id: i64,
    ts: &str,
    status: &str,
    message: Option<&str>,
    run_id: i64,
    since: Option<&str>,
    until: Option<&str>,
    marked: i64,
) -> i64 {
    sqlx::query(
        "INSERT INTO chain_run (chain_id, ts, since_ts, until_ts, doc_cnt, run_id, status, message, marked) \
         VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .bind(chain_id)
    .bind(ts)
    .bind(since)
    .bind(until)
    .bind(3i64)
    .bind(run_id)
    .bind(status)
    .bind(message)
    .bind(marked)
    .execute(db)
    .await
    .expect("插入测试 chain_run 失败")
    .last_insert_rowid()
}

/* ------------------------- 小数据集（jobs 语义/排序/错误） ------------------------- */

async fn seed_small_jobs(st: &AppState) -> Vec<i64> {
    seed_conns(&st.db, true).await;
    let d1 = "2026-01-01T10:00:00+08:00";
    let d2 = "2026-01-02T12:00:00+08:00";
    let d3 = "2026-01-03T09:00:00+08:00";
    let c1 = "2026-01-01T09:00:00+08:00";
    let c2 = "2026-01-01T08:00:00+08:00";
    let c4 = "2026-01-02T09:00:00+08:00";
    let c6 = "2026-01-03T09:00:00+08:00";
    // id=1 Alpha: updated day1 10:00, enabled, source 1, tables 1 full
    let j1 = insert_job(&st.db, "Alpha", 1, "DWD_A", true, c1, d1).await;
    insert_job_table(&st.db, j1, "S1", "orders", "ods_orders", "full").await;
    // id=2 alpha: 与 Alpha 在 NOCASE 下同名；同 updated_at / created_at / 表数
    let j2 = insert_job(&st.db, "alpha", 1, "dwd_a", false, c1, d1).await;
    insert_job_table(&st.db, j2, "S1", "order_items", "ods_order_items", "full").await;
    // id=3 Beta: 同 updated_at day1；tables=2（其中一行 slice）
    let j3 = insert_job(&st.db, "Beta", 2, "ADS", true, c6, d1).await;
    insert_job_table(&st.db, j3, "S2", "invoices", "fact_invoices", "full").await;
    insert_job_table(&st.db, j3, "S2", "payments", "fact_payments", "slice").await;
    // id=4 Gamma: updated day2 12:00；无表 → mode full
    let j4 = insert_job(&st.db, "Gamma", 2, "dwd_b", false, c4, d2).await;
    // id=5 delta: 与 Gamma 同 updated_at / created_at；无表
    let j5 = insert_job(&st.db, "delta", 3, "dwd_c", true, c4, d2).await;
    // id=6 Epsilon: 更新；1 张 slice 表
    let j6 = insert_job(&st.db, "Epsilon", 3, "dwd_a", true, c2, d3).await;
    insert_job_table(&st.db, j6, "S3", "shipments", "ods_shipments", "slice").await;

    // 最近一次运行（MAX(run.id)）语义：历史 FAILED 后成功不算 failed；历史 SUCCEEDED 后失败算 failed。
    insert_run(
        &st.db,
        j1,
        "FAILED",
        "2026-01-01T10:01:00+08:00",
        Some("old fail"),
    )
    .await;
    insert_run(
        &st.db,
        j1,
        "SUCCEEDED",
        "2026-01-01T10:02:00+08:00",
        Some("later ok"),
    )
    .await;
    insert_run(
        &st.db,
        j2,
        "SUCCEEDED",
        "2026-01-01T10:03:00+08:00",
        Some("ok"),
    )
    .await;
    insert_run(
        &st.db,
        j2,
        "FAILED",
        "2026-01-01T10:04:00+08:00",
        Some("latest fail"),
    )
    .await;
    insert_run(
        &st.db,
        j3,
        "RUNNING",
        "2026-01-01T10:05:00+08:00",
        Some("running"),
    )
    .await;
    insert_run(
        &st.db,
        j3,
        "STOPPED",
        "2026-01-01T10:06:00+08:00",
        Some("stopped"),
    )
    .await;
    insert_run(
        &st.db,
        j4,
        "RUNNING",
        "2026-01-01T10:07:00+08:00",
        Some("running"),
    )
    .await;
    // j5 没有任何 run
    insert_run(
        &st.db,
        j6,
        "FAILED",
        "2026-01-01T10:08:00+08:00",
        Some("old fail"),
    )
    .await;
    insert_run(
        &st.db,
        j6,
        "RUNNING",
        "2026-01-01T10:09:00+08:00",
        Some("latest running"),
    )
    .await;
    vec![j1, j2, j3, j4, j5, j6]
}

#[tokio::test]
async fn jobs_cursor_sorting_filters_ties_errors_and_legacy() {
    let (st, path) = new_state("jobs-small", false).await;
    let _ = seed_small_jobs(&st).await;
    let app = api_router(&st);

    // 先看每项都有加法暴露的 updated_at。
    let (s, first) = get_json(
        &app,
        "/api/jobs?pagination=cursor&limit=2&sort=updated_at&order=desc",
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{first}");
    assert_eq!(first["total"], 6);
    assert_eq!(first["has_more"], true);
    assert_eq!(ids_of(first["items"].as_array().unwrap()), vec![6, 5]);
    assert_eq!(first["items"][0]["updated_at"], "2026-01-03T09:00:00+08:00");

    // 各白名单排序：limit=2 跨页走完，顺带覆盖 tie 跨页（Alpha/alpha、tables 同数、同 updated_at）。
    let cases: Vec<(&str, &str, Vec<i64>)> = vec![
        ("updated_at", "desc", vec![6, 5, 4, 3, 2, 1]),
        ("updated_at", "asc", vec![1, 2, 3, 4, 5, 6]),
        ("created_at", "desc", vec![3, 5, 4, 2, 1, 6]),
        ("created_at", "asc", vec![6, 1, 2, 4, 5, 3]),
        ("name", "asc", vec![1, 2, 3, 5, 6, 4]),
        ("name", "desc", vec![4, 6, 5, 3, 2, 1]),
        ("tables", "desc", vec![3, 6, 2, 1, 5, 4]),
        ("tables", "asc", vec![4, 5, 1, 2, 6, 3]),
        ("id", "desc", vec![6, 5, 4, 3, 2, 1]),
        ("id", "asc", vec![1, 2, 3, 4, 5, 6]),
    ];
    for (sort, order, want) in cases {
        let base = format!("/api/jobs?sort={sort}&order={order}");
        let items = walk_page(&app, &base, 2, Some(6)).await;
        assert_eq!(ids_of(&items), want, "sort={sort} order={order}");
        // tables 每页都正确批量装载（顺序按 job_table.id）。
        for it in &items {
            let id = it["id"].as_i64().unwrap();
            let want_tables = match id {
                1 | 2 | 6 => 1,
                3 => 2,
                _ => 0,
            };
            assert_eq!(
                it["tables"].as_array().unwrap().len(),
                want_tables,
                "job {id} tables 数"
            );
        }
    }

    // 筛选：failed/running 依据最近一次运行（MAX(run.id)），不是任意历史运行。
    let failed = walk_page(&app, "/api/jobs?status=failed", 2, Some(1)).await;
    assert_eq!(ids_of(&failed), vec![2]);
    let running = walk_page(&app, "/api/jobs?status=running", 2, Some(2)).await;
    // 默认 updated_at DESC：job6（day3）在 job4（day2）之前。
    assert_eq!(ids_of(&running), vec![6, 4]);
    let enabled = walk_page(&app, "/api/jobs?status=enabled", 2, Some(4)).await;
    assert_eq!(ids_of(&enabled), vec![6, 5, 3, 1]);
    let disabled = walk_page(&app, "/api/jobs?status=disabled", 2, Some(2)).await;
    assert_eq!(ids_of(&disabled), vec![4, 2]);
    let slice = walk_page(&app, "/api/jobs?mode=slice", 2, Some(2)).await;
    assert_eq!(ids_of(&slice), vec![6, 3]);
    let full = walk_page(&app, "/api/jobs?mode=full", 2, Some(4)).await;
    assert_eq!(ids_of(&full), vec![5, 4, 2, 1]);
    let src2 = walk_page(&app, "/api/jobs?source_id=2", 2, Some(2)).await;
    assert_eq!(ids_of(&src2), vec![4, 3]);
    let combo = walk_page(
        &app,
        "/api/jobs?source_id=2&mode=slice&status=enabled",
        2,
        Some(1),
    )
    .await;
    assert_eq!(ids_of(&combo), vec![3]);

    // keyword：name（ASCII 不区分大小写）/ #id / id / target_db / 表 schema·table·target_table；
    // % 与 _ 是字面量（instr 而非 LIKE）。
    let kw = |raw: &str| format!("/api/jobs?keyword={}", enc(raw));
    let check_kw = |items: Vec<Value>, want: Vec<i64>| {
        let mut got = ids_of(&items);
        got.sort_unstable();
        assert_eq!(got, want);
    };
    check_kw(walk_page(&app, &kw("alpha"), 2, Some(2)).await, vec![1, 2]);
    check_kw(walk_page(&app, &kw("ALPHA"), 2, Some(2)).await, vec![1, 2]);
    check_kw(walk_page(&app, &kw("orders"), 2, Some(1)).await, vec![1]);
    check_kw(
        walk_page(&app, &kw("ods_order_items"), 2, Some(1)).await,
        vec![2],
    );
    check_kw(walk_page(&app, &kw("invoices"), 2, Some(1)).await, vec![3]);
    check_kw(walk_page(&app, &kw("payments"), 2, Some(1)).await, vec![3]);
    check_kw(walk_page(&app, &kw("S2"), 2, Some(1)).await, vec![3]);
    check_kw(walk_page(&app, &kw("ADS"), 2, Some(1)).await, vec![3]);
    check_kw(
        walk_page(&app, &kw("dwd_a"), 2, Some(3)).await,
        vec![1, 2, 6],
    );
    check_kw(walk_page(&app, &kw("#4"), 2, Some(1)).await, vec![4]);
    check_kw(walk_page(&app, &kw("4"), 2, Some(1)).await, vec![4]);
    check_kw(walk_page(&app, &kw("%"), 2, Some(0)).await, vec![]);
    check_kw(walk_page(&app, &kw("Alph_"), 2, Some(0)).await, vec![]);
    check_kw(
        walk_page(&app, &kw("' OR 1=1 --"), 2, Some(0)).await,
        vec![],
    );
    // 空结果 envelope。
    let (s, empty) = get_json(&app, "/api/jobs?pagination=cursor&keyword=zzz-not-found").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(empty["items"], json!([]));
    assert_eq!(empty["next_cursor"], Value::Null);
    assert_eq!(empty["has_more"], false);
    assert_eq!(empty["total"], 0);

    // 游标绑定：limit 可改；筛选/排序/来源/模式/顺序变化 → 400 cursor_filter_mismatch。
    let (_, p1) = get_json(
        &app,
        "/api/jobs?pagination=cursor&sort=updated_at&order=desc&limit=2",
    )
    .await;
    let c = p1["next_cursor"].as_str().unwrap().to_string();
    let (s, p2) = get_json(
        &app,
        &format!(
            "/api/jobs?pagination=cursor&sort=updated_at&order=desc&limit=3&cursor={}",
            enc(&c)
        ),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{p2}");
    assert_eq!(ids_of(p2["items"].as_array().unwrap()), vec![4, 3, 2]);
    let mismatch_uris = [
        format!(
            "/api/jobs?pagination=cursor&status=enabled&limit=2&cursor={}",
            enc(&c)
        ),
        format!(
            "/api/jobs?pagination=cursor&sort=name&order=desc&limit=2&cursor={}",
            enc(&c)
        ),
        format!(
            "/api/jobs?pagination=cursor&sort=updated_at&order=asc&limit=2&cursor={}",
            enc(&c)
        ),
        format!(
            "/api/jobs?pagination=cursor&keyword=x&limit=2&cursor={}",
            enc(&c)
        ),
        format!(
            "/api/jobs?pagination=cursor&source_id=2&limit=2&cursor={}",
            enc(&c)
        ),
        format!(
            "/api/jobs?pagination=cursor&mode=slice&limit=2&cursor={}",
            enc(&c)
        ),
        format!("/api/runs?pagination=cursor&limit=2&cursor={}", enc(&c)),
    ];
    for uri in &mismatch_uris {
        expect_error(
            &app,
            uri,
            StatusCode::BAD_REQUEST,
            "cursor_filter_mismatch",
            Some("cursor"),
        )
        .await;
    }

    // 非法参数 / 未知参数 / 重复参数。
    expect_error(
        &app,
        "/api/jobs?pagination=foo",
        StatusCode::BAD_REQUEST,
        "invalid_pagination_mode",
        Some("pagination"),
    )
    .await;
    for (q, code, field) in [
        ("limit=0", "invalid_limit", "limit"),
        ("limit=201", "invalid_limit", "limit"),
        ("limit=-1", "invalid_limit", "limit"),
        ("limit=abc", "invalid_limit", "limit"),
        ("status=bogus", "invalid_status", "status"),
        ("sort=bogus", "invalid_sort", "sort"),
        ("order=sideways", "invalid_order", "order"),
        ("source_id=0", "invalid_source_id", "source_id"),
        ("source_id=-1", "invalid_source_id", "source_id"),
        ("source_id=abc", "invalid_source_id", "source_id"),
        ("mode=bogus", "invalid_mode", "mode"),
        ("page=2", "unknown_parameter", "page"),
        ("q=alpha", "unknown_parameter", "q"),
        ("size=10", "unknown_parameter", "size"),
        ("limit=5&limit=6", "duplicate_parameter", "limit"),
    ] {
        let uri = format!("/api/jobs?pagination=cursor&{q}");
        expect_error(&app, &uri, StatusCode::BAD_REQUEST, code, Some(field)).await;
    }

    // 非法 cursor：坏 base64 / 坏 JSON / 错版本 / 错 endpoint / 错 key 形状。
    let default_fp = pagination::jobs_fingerprint("", "all", None, "all", "updated_at", "desc");
    let bad_b64 = "not base64!!";
    let bad_json = base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        b"{not json",
    );
    let variants: Vec<CursorToken> = vec![
        CursorToken {
            v: 2,
            endpoint: "jobs".into(),
            sort: "updated_at".into(),
            order: "desc".into(),
            fp: default_fp.clone(),
            key: vec![Scalar::Str("x".into()), Scalar::Int(1)],
        },
        CursorToken {
            v: 1,
            endpoint: "unknown".into(),
            sort: "updated_at".into(),
            order: "desc".into(),
            fp: default_fp.clone(),
            key: vec![Scalar::Str("x".into()), Scalar::Int(1)],
        },
        CursorToken {
            v: 1,
            endpoint: "jobs".into(),
            sort: "updated_at".into(),
            order: "desc".into(),
            fp: default_fp.clone(),
            key: vec![Scalar::Str("x".into()), Scalar::Str("not-int".into())],
        },
        CursorToken {
            v: 1,
            endpoint: "jobs".into(),
            sort: "updated_at".into(),
            order: "desc".into(),
            fp: default_fp.clone(),
            key: vec![Scalar::Int(5), Scalar::Int(1)],
        },
    ];
    let mut bad_cursors: Vec<String> = vec![
        bad_b64.to_string(),
        bad_json,
        "AAAA".to_string(),
        pagination::encode_cursor(&variants[0]),
        pagination::encode_cursor(&variants[1]),
        pagination::encode_cursor(&variants[2]),
        pagination::encode_cursor(&variants[3]),
    ];
    // 合法 base64url、合法 JSON、规范 token 字段，但 key 不是数组。
    let no_key = base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        br#"{"v":1,"endpoint":"jobs","sort":"updated_at","order":"desc","fp":"0785f5872718beda","key":"oops"}"#,
    );
    bad_cursors.push(no_key);
    for c in bad_cursors {
        let uri = format!("/api/jobs?pagination=cursor&cursor={}", enc(&c));
        expect_error(
            &app,
            &uri,
            StatusCode::BAD_REQUEST,
            "invalid_cursor",
            Some("cursor"),
        )
        .await;
    }

    // legacy 兼容：无 pagination 时忽略未知参数，裸数组、id DESC、全量。
    let (s, legacy) = get_json(&app, "/api/jobs").await;
    assert_eq!(s, StatusCode::OK);
    assert!(legacy.is_array(), "legacy /api/jobs 必须是裸数组：{legacy}");
    assert_eq!(ids_of(legacy.as_array().unwrap()), vec![6, 5, 4, 3, 2, 1]);
    assert!(legacy[0]["updated_at"].is_string());
    let (s, legacy2) = get_json(
        &app,
        "/api/jobs?limit=1&status=failed&bogus=1&pagination_x=1",
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(
        legacy2.as_array().unwrap().len(),
        6,
        "legacy 忽略新参数/未知参数"
    );

    cleanup(st, path).await;
}

/* ----------------------------- N+1 / 批量装载 ----------------------------- */

// 说明：尝试用 tracing layer 捕获 sqlx 的 `db.statement` 事件，但在
// `tracing::subscriber::set_default` 作用域 + 已缓存 callsite interest 的测试进程里
// 捕获数为 0（非产品路径问题）。因此改为在 jobs.rs 放线程局部 test-only 计数器：
// cursor 页必须调用批量装载 `load_tables_for_jobs` 恰好 1 次、`load_job` 0 次
// （后者是旧路径的 1+2N 逐条加载）；批量函数内部只有 1 条 `... WHERE job_id IN (...)`。

#[tokio::test]
async fn jobs_cursor_batch_loads_tables_without_n_plus_1() {
    use crate::api::jobs::{JOB_TABLE_BATCH_QUERIES, LOAD_JOB_CALLS};
    let (st, path) = new_state("jobs-nplus1", false).await;
    let _ = seed_small_jobs(&st).await;
    let app = api_router(&st);

    LOAD_JOB_CALLS.with(|c| c.set(0));
    JOB_TABLE_BATCH_QUERIES.with(|c| c.set(0));
    let (s, body) = get_json(&app, "/api/jobs?pagination=cursor&limit=10").await;
    assert_eq!(s, StatusCode::OK, "{body}");
    let items = body["items"].as_array().unwrap();
    assert_eq!(items.len(), 6);
    // 6 个任务共 5 张表；一次批量查询装载，顺序按 job_table.id（job 3 两张表）。
    assert_eq!(items[0]["id"], 6);
    assert_eq!(items[0]["tables"].as_array().unwrap().len(), 1);
    let job4 = items.iter().find(|it| it["id"] == 4).expect("应包含 job 4");
    assert_eq!(job4["tables"], json!([]));
    let job3 = items.iter().find(|it| it["id"] == 3).expect("应包含 job 3");
    let t: Vec<&str> = job3["tables"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["target_table"].as_str().unwrap())
        .collect();
    assert_eq!(t, vec!["fact_invoices", "fact_payments"]);
    assert_eq!(
        LOAD_JOB_CALLS.with(|c| c.get()),
        0,
        "cursor 页不能退化为逐条 load_job（N+1）"
    );
    assert_eq!(
        JOB_TABLE_BATCH_QUERIES.with(|c| c.get()),
        1,
        "当页所有 job 的 tables 应只由一次批量装载查询取回"
    );
    // 4 张有表的 job（1、2、3、6）共 5 张表都已装载；job3 两张表顺序与旧路径一致。
    let table_total: usize = items
        .iter()
        .map(|it| it["tables"].as_array().unwrap().len())
        .sum();
    assert_eq!(table_total, 5);

    // limit=1：同样只批量装载 1 次（批量查询次数不随当页 job 数 N 线性增长）。
    LOAD_JOB_CALLS.with(|c| c.set(0));
    JOB_TABLE_BATCH_QUERIES.with(|c| c.set(0));
    let (s, one) = get_json(&app, "/api/jobs?pagination=cursor&limit=1").await;
    assert_eq!(s, StatusCode::OK, "{one}");
    assert_eq!(one["items"].as_array().unwrap().len(), 1);
    assert_eq!(LOAD_JOB_CALLS.with(|c| c.get()), 0);
    assert_eq!(JOB_TABLE_BATCH_QUERIES.with(|c| c.get()), 1);

    cleanup(st, path).await;
}

/* ------------------------- 大数据集：5000 jobs ------------------------- */

async fn seed_big_jobs(st: &AppState) {
    seed_conns(&st.db, true).await;
    let mut tx = st.db.begin().await.expect("begin");
    for i in 0..5000i64 {
        let name = format!("job-{i:04}");
        let updated = format!("2026-01-{:02}T12:00:00+08:00", 1 + (i / 100) % 28);
        let created = format!(
            "2026-01-{:02}T{:02}:00:00+08:00",
            1 + (i % 28),
            (i / 28) % 24
        );
        let source = 1 + (i % 3);
        let target_db = if i % 7 == 0 { "ads" } else { "dwd" };
        let enabled = i % 2 == 0;
        let job_id = sqlx::query(
            "INSERT INTO job (name, source_conn_id, target_conn_id, target_db, enabled, created_at, updated_at) \
             VALUES (?,?,?,?,?,?,?)",
        )
        .bind(&name)
        .bind(source)
        .bind(2i64)
        .bind(target_db)
        .bind(if enabled { 1i64 } else { 0 })
        .bind(&created)
        .bind(&updated)
        .execute(&mut *tx)
        .await
        .expect("插入 big job 失败")
        .last_insert_rowid();
        assert_eq!(job_id, i + 1, "job id 应从 1 连续自增");
        let table_count = 1 + (i % 3);
        for k in 0..table_count {
            let mode = if i % 10 == 0 && k == 0 {
                "slice"
            } else {
                "full"
            };
            sqlx::query(
                "INSERT INTO job_table (job_id, source_schema, source_table, target_table, load_mode, created_at, updated_at) \
                 VALUES (?,?,?,?,?,?,?)",
            )
            .bind(job_id)
            .bind(format!("schema{}", i % 5))
            .bind(format!("src_{i}_{k}"))
            .bind(format!("tgt_{i}_{k}"))
            .bind(mode)
            .bind("2026-01-01T00:00:00+08:00")
            .bind("2026-01-01T00:00:00+08:00")
            .execute(&mut *tx)
            .await
            .expect("插入 big job_table 失败");
        }
        let status = match i % 5 {
            0 => "FAILED",
            1 => "SUCCEEDED",
            2 => "RUNNING",
            3 => "STOPPED",
            _ => "SUCCEEDED",
        };
        let started = format!("2026-01-{:02}T10:00:00+08:00", 1 + (i / 100) % 28);
        sqlx::query(
            "INSERT INTO run (job_id, trigger, status, total_tables, ok_tables, failed_tables, started_at, message) \
             VALUES (?,?,?,?,?,?,?,?)",
        )
        .bind(job_id)
        .bind("cron")
        .bind(status)
        .bind(1i64)
        .bind(0i64)
        .bind(0i64)
        .bind(&started)
        .bind(format!("run-{i}"))
        .execute(&mut *tx)
        .await
        .expect("插入 big run 失败");
    }
    tx.commit().await.expect("commit big seed");
}

#[tokio::test]
async fn jobs_cursor_5000_dataset_all_sorts_and_filters() {
    let (st, path) = new_state("jobs-big", false).await;
    seed_big_jobs(&st).await;
    let app = api_router(&st);

    // 默认 updated_at DESC：limit=137 跨页（同秒组 100 条会被页边界切开），走完 5000 条无重无漏。
    let by_updated = walk_page(&app, "/api/jobs", 137, Some(5000)).await;
    assert_unique_all(&by_updated, 5000);
    assert_sorted_by(&by_updated, "updated_at desc", |v| {
        (
            Reverse(v["updated_at"].as_str().unwrap().to_string()),
            Reverse(v["id"].as_i64().unwrap()),
        )
    });
    let first = &by_updated[0];
    // updated_at 最大的是 2026-01-28：i/100=27 → i=2700..2799，组内 id DESC 先取 id=2800。
    assert_eq!(first["id"], 2800, "同 updated_at 组内 id DESC 先取最大 id");
    assert_eq!(first["updated_at"], "2026-01-28T12:00:00+08:00");
    // id=2800 => i=2799; 2799 % 3 = 0 => tables=1
    assert_eq!(first["tables"].as_array().unwrap().len(), 1);

    // 其余白名单排序：首页 + 第二页（各 200 条，跨页验证 keyset 与 tie）；total=5000。
    let (p_name, by_name) = first_two_pages(&app, "/api/jobs?sort=name&order=asc", 200).await;
    assert_eq!(p_name["total"], 5000);
    assert_eq!(by_name.len(), 400);
    assert_unique_all(&by_name, 400);
    assert_sorted_by(&by_name, "name asc", |v| {
        (
            v["name"].as_str().unwrap().to_ascii_lowercase(),
            v["id"].as_i64().unwrap(),
        )
    });

    let by_tables = walk_page(&app, "/api/jobs?sort=tables&order=desc", 200, Some(5000)).await;
    assert_unique_all(&by_tables, 5000);
    assert_sorted_by(&by_tables, "tables desc", |v| {
        (
            Reverse(v["tables"].as_array().unwrap().len() as i64),
            Reverse(v["id"].as_i64().unwrap()),
        )
    });
    // 表数排序值应与批量装载的 tables 数一致（keyset 用同一聚合表达式）。
    assert_eq!(by_tables[0]["tables"].as_array().unwrap().len(), 3);
    assert_eq!(
        by_tables[0]["id"], 4998,
        "tables=3 (i%3==2) 时 id 最大为 i=4997 → id=4998"
    );

    let (p_created, by_created) =
        first_two_pages(&app, "/api/jobs?sort=created_at&order=asc", 200).await;
    assert_eq!(p_created["total"], 5000);
    assert_eq!(by_created.len(), 400);
    assert_unique_all(&by_created, 400);
    assert_sorted_by(&by_created, "created_at asc", |v| {
        (
            v["created_at"].as_str().unwrap().to_string(),
            v["id"].as_i64().unwrap(),
        )
    });

    let (p_id, by_id) = first_two_pages(&app, "/api/jobs?sort=id&order=asc", 200).await;
    assert_eq!(p_id["total"], 5000);
    assert_eq!(ids_of(&by_id), (1..=400).collect::<Vec<i64>>());

    // 筛选（按 5000 数据集的确定性公式）。
    let failed = walk_page(&app, "/api/jobs?status=failed", 200, Some(1000)).await;
    assert_unique_all(&failed, 1000);
    assert!(ids_of(&failed).iter().all(|id| (id - 1) % 5 == 0));

    let running = walk_page(&app, "/api/jobs?status=running", 200, Some(1000)).await;
    assert!(ids_of(&running).iter().all(|id| (id - 1) % 5 == 2));

    let (p_enabled, enabled) = first_two_pages(&app, "/api/jobs?status=enabled", 200).await;
    assert_eq!(p_enabled["total"], 2500);
    assert!(ids_of(&enabled).iter().all(|id| id % 2 == 1));

    let (p_disabled, disabled) = first_two_pages(&app, "/api/jobs?status=disabled", 200).await;
    assert_eq!(p_disabled["total"], 2500);
    assert!(ids_of(&disabled).iter().all(|id| id % 2 == 0));

    let (p_src2, src2) = first_two_pages(&app, "/api/jobs?source_id=2", 200).await;
    assert_eq!(p_src2["total"], 1667);
    assert!(ids_of(&src2).iter().all(|id| (id - 1) % 3 == 1));

    let slice = walk_page(&app, "/api/jobs?mode=slice", 200, Some(500)).await;
    assert!(ids_of(&slice).iter().all(|id| (id - 1) % 10 == 0));

    let (p_full, full) = first_two_pages(&app, "/api/jobs?mode=full", 200).await;
    assert_eq!(p_full["total"], 4500);
    assert!(ids_of(&full).iter().all(|id| (id - 1) % 10 != 0));

    let combo = walk_page(
        &app,
        "/api/jobs?source_id=2&mode=slice&status=enabled&keyword=job-",
        200,
        Some(167),
    )
    .await;
    let combo_ids = ids_of(&combo);
    assert!(combo_ids.iter().all(|id| {
        let i = id - 1;
        i % 10 == 0 && i % 3 == 1 && i % 2 == 0
    }));

    // keyword 各字段 + 字面量 % / _ + 注入串。
    let one = walk_page(
        &app,
        &format!("/api/jobs?keyword={}", enc("job-2500")),
        50,
        Some(1),
    )
    .await;
    assert_eq!(ids_of(&one), vec![2501]);
    let hash_id = walk_page(
        &app,
        &format!("/api/jobs?keyword={}", enc("#42")),
        200,
        Some(111),
    )
    .await;
    // instr 是子串匹配（契约 SQL）：'#'||id 以 "#42" 开头的 id 全部命中：
    // 42、420..=429、4200..=4299 → 1 + 10 + 100 = 111。
    let hash_ids = ids_of(&hash_id);
    let mut expected_hash: Vec<i64> = vec![42];
    expected_hash.extend(420..=429);
    expected_hash.extend(4200..=4299);
    let mut got_sorted = hash_ids.clone();
    got_sorted.sort_unstable();
    assert_eq!(got_sorted, expected_hash);
    let src_tbl = walk_page(
        &app,
        &format!("/api/jobs?keyword={}", enc("src_42_0")),
        50,
        Some(1),
    )
    .await;
    assert_eq!(ids_of(&src_tbl), vec![43]);
    let (p_schema, schema) =
        first_two_pages(&app, &format!("/api/jobs?keyword={}", enc("schema4")), 200).await;
    assert_eq!(p_schema["total"], 1000);
    assert_eq!(schema.len(), 400);
    assert!(ids_of(&schema).iter().all(|id| (id - 1) % 5 == 4));
    let (p_ads, ads) =
        first_two_pages(&app, &format!("/api/jobs?keyword={}", enc("ads")), 200).await;
    assert_eq!(p_ads["total"], 715);
    assert_eq!(ads.len(), 400);
    assert!(ads.iter().all(|v| v["target_db"] == "ads"));
    assert!(ids_of(&ads).iter().all(|id| (id - 1) % 7 == 0));
    let pct = walk_page(
        &app,
        &format!("/api/jobs?keyword={}", enc("%")),
        50,
        Some(0),
    )
    .await;
    assert!(pct.is_empty());
    let under = walk_page(
        &app,
        &format!("/api/jobs?keyword={}", enc("job-000_")),
        50,
        Some(0),
    )
    .await;
    assert!(
        under.is_empty(),
        "下划线必须是字面量，不能像 LIKE 一样匹配 job-0000"
    );
    let inj = walk_page(
        &app,
        &format!("/api/jobs?keyword={}", enc("' OR 1=1 --")),
        50,
        Some(0),
    )
    .await;
    assert!(inj.is_empty());

    // 空结果 envelope。
    let (s, empty) = get_json(&app, "/api/jobs?pagination=cursor&keyword=no-such-thing").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(empty["items"], json!([]));
    assert_eq!(empty["next_cursor"], Value::Null);
    assert_eq!(empty["has_more"], false);
    assert_eq!(empty["total"], 0);

    cleanup(st, path).await;
}

/* ------------------------- runs & runs/all 大数据集 ------------------------- */

async fn seed_runs_big(st: &AppState) -> Vec<i64> {
    seed_conns(&st.db, false).await; // 故意没有 Doris 连接：table/chain 不应访问 Doris
    let ts = "2026-01-01T00:00:00+08:00";
    let j1 = insert_job(&st.db, "job-a", 1, "dwd", true, ts, ts).await;
    let j2 = insert_job(&st.db, "job-b", 1, "dwd", true, ts, ts).await;
    let j3 = insert_job(&st.db, "job-c", 1, "dwd", true, ts, ts).await;
    let chain = insert_chain(&st.db, "chain-alpha", j1).await;

    // 1205 条 table run 全在 2026-03-15（> 旧 1000 上限）：
    // 第 1 条 00:00:00、第 2 条 23:59:59、其余 12:00:00，覆盖当天首尾边界。
    let mut run_ids = Vec::with_capacity(1209);
    for i in 0..1205i64 {
        let started = match i {
            0 => "2026-03-15T00:00:00+08:00",
            1 => "2026-03-15T23:59:59+08:00",
            _ => "2026-03-15T12:00:00+08:00",
        };
        let status = match i % 4 {
            0 => "SUCCEEDED",
            1 => "FAILED",
            2 => "RUNNING",
            _ => "STOPPED",
        };
        let job_id = match i % 3 {
            0 => j1,
            1 => j2,
            _ => j3,
        };
        let message = if i % 100 == 0 {
            format!("needle-{i}")
        } else {
            format!("msg-{i}")
        };
        run_ids.push(insert_run(&st.db, job_id, status, started, Some(&message)).await);
    }
    // 相邻日各 2 条，用于 from/to 半开边界（排除 03-14 / 03-16）。
    for (i, day) in ["2026-03-14", "2026-03-16"].iter().enumerate() {
        for k in 0..2i64 {
            let started = format!("{day}T{:02}:00:00+08:00", 8 + i as i64 * 4 + k);
            run_ids.push(insert_run(&st.db, j1, "SUCCEEDED", &started, Some("boundary")).await);
        }
    }
    // 03-14 23:59:59 与 03-16 00:00:00 也在相邻日集合内（见上：03-14 08/09 点、03-16 12/13 点），
    // 另外补两条极端边界：03-14T23:59:59 与 03-16T00:00:00，确保不是整点也能被正确排除/包含。
    run_ids.push(
        insert_run(
            &st.db,
            j2,
            "FAILED",
            "2026-03-14T23:59:59+08:00",
            Some("boundary-end"),
        )
        .await,
    );
    run_ids.push(
        insert_run(
            &st.db,
            j3,
            "SUCCEEDED",
            "2026-03-16T00:00:00+08:00",
            Some("boundary-start"),
        )
        .await,
    );

    // chain：1 个链、3 条 marked=1 + 1 条 marked=0（必须被排除）+ 1 条相邻日。
    insert_chain_run(
        &st.db,
        chain,
        "2026-03-15T12:00:00+08:00",
        "RUNNING",
        Some("chain-msg"),
        j1,
        Some("2026-03-15T11:00:00"),
        Some("2026-03-15T12:00:00"),
        1,
    )
    .await;
    insert_chain_run(
        &st.db,
        chain,
        "2026-03-15T12:00:00+08:00",
        "SUCCEEDED",
        Some("chain-msg-2"),
        j1,
        Some("2026-03-15T11:00:00"),
        Some("2026-03-15T12:00:00"),
        1,
    )
    .await;
    insert_chain_run(
        &st.db,
        chain,
        "2026-03-15T23:59:59+08:00",
        "FAILED",
        Some("chain-late"),
        j1,
        Some("2026-03-15T23:00:00"),
        Some("2026-03-15T23:59:59"),
        1,
    )
    .await;
    insert_chain_run(
        &st.db,
        chain,
        "2026-03-15T12:00:00+08:00",
        "FAILED",
        Some("chain-unmarked"),
        j1,
        Some("2026-03-15T11:00:00"),
        Some("2026-03-15T12:00:00"),
        0,
    )
    .await;
    insert_chain_run(
        &st.db,
        chain,
        "2026-03-16T00:00:00+08:00",
        "SUCCEEDED",
        Some("chain-next-day"),
        j1,
        Some("2026-03-16T00:00:00"),
        Some("2026-03-16T00:01:00"),
        1,
    )
    .await;
    run_ids
}

#[tokio::test]
async fn runs_cursor_filters_orders_legacy_negative_limit_and_1000_plus() {
    let (st, path) = new_state("runs-big", false).await;
    let run_ids = seed_runs_big(&st).await;
    let app = api_router(&st);
    // 1205 (03-15) + 2 (03-14) + 2 (03-16) + 2 极端边界 = 1211 table runs
    let expected_total = run_ids.len() as i64;
    assert_eq!(expected_total, 1211);

    // 默认 started_at DESC, id DESC；limit=100 走完 1211 条（含同日 >1000）。
    let all = walk_page(&app, "/api/runs", 100, Some(expected_total)).await;
    assert_unique_all(&all, run_ids.len());
    assert_sorted_by(&all, "runs started_at desc", |v| {
        (
            Reverse(v["started_at"].as_str().unwrap().to_string()),
            Reverse(v["id"].as_i64().unwrap()),
        )
    });
    // 逐条核对 DB 中的 started_at（按 id 索引）。
    for it in &all {
        let id = it["id"].as_i64().unwrap();
        let want = sqlx::query_scalar::<_, String>("SELECT started_at FROM run WHERE id = ?")
            .bind(id)
            .fetch_one(&st.db)
            .await
            .unwrap();
        assert_eq!(it["started_at"].as_str().unwrap(), want);
    }

    // status 白名单映射：ok=SUCCESS|SUCCEEDED、fail=FAILED、running=RUNNING|PENDING、stopped=STOPPED。
    for (status, pred) in [
        (
            "ok",
            (|s: &str| s == "SUCCEEDED" || s == "SUCCESS") as fn(&str) -> bool,
        ),
        ("fail", |s: &str| s == "FAILED"),
        ("running", |s: &str| s == "RUNNING" || s == "PENDING"),
        ("stopped", |s: &str| s == "STOPPED"),
    ] {
        let base = format!("/api/runs?status={status}");
        let (s, first) = get_json(&app, &format!("{base}&pagination=cursor&limit=200")).await;
        assert_eq!(s, StatusCode::OK, "{first}");
        let total = first["total"].as_i64().expect("runs total 应为精确数字");
        let items = walk_page(&app, &base, 200, Some(total)).await;
        assert_eq!(items.len() as i64, total);
        assert!(
            items.iter().all(|v| pred(v["status"].as_str().unwrap())),
            "status={status}"
        );
        assert!(total > 0);
    }
    // 具体条数可核对：03-15 共 1205（i%4: ok 2/4、fail1/4、running1/4、stopped1/4）+ 相邻日若干。
    let (_, fail_first) = get_json(&app, "/api/runs?status=fail&pagination=cursor&limit=1").await;
    // 03-15 FAILED: i=1,5,...1201 → 301；03-14 极端边界 FAILED 1 条；相邻日 0 → 302
    assert_eq!(fail_first["total"], 302);

    // keyword：job.name / message / id；% 与 _ 字面量。
    let by_job = walk_page(
        &app,
        &format!("/api/runs?keyword={}", enc("job-b")),
        200,
        None,
    )
    .await;
    let by_job_total = by_job.len();
    assert!(by_job_total > 0);
    assert!(by_job.iter().all(|v| v["job_name"] == "job-b"));
    let (_, bfirst) = get_json(
        &app,
        &format!(
            "/api/runs?keyword={}&pagination=cursor&limit=1",
            enc("job-b")
        ),
    )
    .await;
    assert_eq!(bfirst["total"].as_i64().unwrap() as usize, by_job_total);
    let needle = walk_page(
        &app,
        &format!("/api/runs?keyword={}", enc("needle-500")),
        50,
        Some(1),
    )
    .await;
    assert_eq!(ids_of(&needle), vec![501]);
    let needle_job = walk_page(
        &app,
        &format!("/api/runs?keyword={}", enc("needle-0")),
        50,
        None,
    )
    .await;
    assert_eq!(ids_of(&needle_job), vec![1]);
    let pct = walk_page(
        &app,
        &format!("/api/runs?keyword={}", enc("%")),
        50,
        Some(0),
    )
    .await;
    assert!(pct.is_empty());
    let under = walk_page(
        &app,
        &format!("/api/runs?keyword={}", enc("job_b")),
        50,
        Some(0),
    )
    .await;
    assert!(under.is_empty());

    // sort=id asc/desc；order=asc。
    let id_asc = walk_page(
        &app,
        "/api/runs?sort=id&order=asc",
        200,
        Some(expected_total),
    )
    .await;
    assert_eq!(ids_of(&id_asc), (1..=expected_total).collect::<Vec<i64>>());
    let by_time_asc = walk_page(
        &app,
        "/api/runs?sort=started_at&order=asc",
        200,
        Some(expected_total),
    )
    .await;
    assert_sorted_by(&by_time_asc, "runs started_at asc", |v| {
        (
            v["started_at"].as_str().unwrap().to_string(),
            v["id"].as_i64().unwrap(),
        )
    });

    // 游标条件变化 → 400 cursor_filter_mismatch；limit 变化允许。
    let (_, p) = get_json(&app, "/api/runs?pagination=cursor&limit=5").await;
    let c = p["next_cursor"].as_str().unwrap().to_string();
    let (s, p2) = get_json(
        &app,
        &format!("/api/runs?pagination=cursor&limit=10&cursor={}", enc(&c)),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{p2}");
    assert_eq!(p2["items"].as_array().unwrap().len(), 10);
    for uri in [
        format!("/api/runs?pagination=cursor&status=fail&cursor={}", enc(&c)),
        format!("/api/runs?pagination=cursor&sort=id&cursor={}", enc(&c)),
        format!("/api/runs?pagination=cursor&order=asc&cursor={}", enc(&c)),
        format!("/api/runs?pagination=cursor&keyword=x&cursor={}", enc(&c)),
        format!("/api/jobs?pagination=cursor&cursor={}", enc(&c)),
    ] {
        expect_error(
            &app,
            &uri,
            StatusCode::BAD_REQUEST,
            "cursor_filter_mismatch",
            Some("cursor"),
        )
        .await;
    }
    // 非法参数。
    for (q, code) in [
        ("limit=0", "invalid_limit"),
        ("limit=201", "invalid_limit"),
        ("limit=abc", "invalid_limit"),
        ("status=bogus", "invalid_status"),
        ("sort=bogus", "invalid_sort"),
        ("order=sideways", "invalid_order"),
        ("page=1", "unknown_parameter"),
        ("source_id=1", "unknown_parameter"),
        ("cursor=bad!!", "invalid_cursor"),
    ] {
        expect_error(
            &app,
            &format!("/api/runs?pagination=cursor&{q}"),
            StatusCode::BAD_REQUEST,
            code,
            None,
        )
        .await;
    }

    // legacy：负 limit 不再全量；0 → 1；正数保持；>500 封顶 500；默认 50；裸数组、id DESC。
    let (s, neg) = get_json(&app, "/api/runs?limit=-1").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(neg.as_array().unwrap().len(), 1, "limit=-1 绝不能全量返回");
    let (_, zero) = get_json(&app, "/api/runs?limit=0").await;
    assert_eq!(zero.as_array().unwrap().len(), 1);
    let (_, small) = get_json(&app, "/api/runs?limit=7").await;
    let small_ids = ids_of(small.as_array().unwrap());
    assert_eq!(small_ids, vec![1211, 1210, 1209, 1208, 1207, 1206, 1205]);
    let (_, def) = get_json(&app, "/api/runs").await;
    assert_eq!(def.as_array().unwrap().len(), 50);
    let (_, capped) = get_json(&app, "/api/runs?limit=100000").await;
    assert_eq!(
        capped.as_array().unwrap().len(),
        500,
        "legacy 正数上限仍为 500"
    );
    let (s, _) = get_json(&app, "/api/runs?limit=abc").await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, legacy_unknown) = get_json(&app, "/api/runs?bogus=1&status=fail&limit=7").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(
        legacy_unknown.as_array().unwrap().len(),
        7,
        "legacy 忽略未知/新参数"
    );

    cleanup(st, path).await;
}

#[tokio::test]
async fn runs_all_cursor_table_chain_over_1000_same_day_and_legacy() {
    let (st, path) = new_state("runs-all-big", false).await;
    let _ = seed_runs_big(&st).await;
    let app = api_router(&st);

    // kind=table：不访问 Doris（本库没有 Doris 连接，若有依赖会 503）。单日 1205 条，limit=100 全翻完。
    let base = "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=table";
    let table = walk_page(&app, base, 100, None).await;
    assert_eq!(
        table.len(),
        1205,
        "2026-03-15 当天 1205 条 table run 必须全部可达"
    );
    assert_unique_all(&table, 1205);
    assert!(table.iter().all(|v| v["kind"] == "table"));
    assert_sorted_by(&table, "runs-all table order", |v| {
        (
            Reverse(v["started_at"].as_str().unwrap().replace('T', " ")),
            Reverse(v["id"].as_i64().unwrap()),
        )
    });
    assert_eq!(table[0]["started_at"], "2026-03-15T23:59:59+08:00");
    assert_eq!(table[0]["id"], 2);
    assert_eq!(
        table.last().unwrap()["started_at"],
        "2026-03-15T00:00:00+08:00"
    );
    assert_eq!(table.last().unwrap()["id"], 1);
    // 响应额外回显 from/to/kind，total 为 null。
    let (s, first) = get_json(&app, &format!("{base}&pagination=cursor&limit=2")).await;
    assert_eq!(s, StatusCode::OK, "{first}");
    assert_eq!(first["from"], "2026-03-15");
    assert_eq!(first["to"], "2026-03-15");
    assert_eq!(first["kind"], "table");
    assert_eq!(first["total"], Value::Null);
    assert_eq!(first["has_more"], true);
    assert!(first["next_cursor"].is_string());

    // kind=chain：仅 marked=1；同一自然日 3 条（含 23:59:59），mark=0 被排除；不访问 Doris。
    let chains = walk_page(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=chain",
        2,
        None,
    )
    .await;
    assert_eq!(chains.len(), 3, "marked=0 不能出现：{chains:#?}");
    assert!(chains.iter().all(|v| v["kind"] == "chain"));
    assert_eq!(chains[0]["started_at"], "2026-03-15T23:59:59+08:00");
    assert_eq!(
        chains[0]["window"],
        "2026-03-15T23:00:00 → 2026-03-15T23:59:59"
    );
    assert!(chains.iter().all(|v| v["message"] != "chain-unmarked"));
    // 同一 chain 同 started_at 的 tie：chain id DESC（先 id=2 后 id=1）。
    assert_eq!(chains[1]["id"], 2);
    assert_eq!(chains[2]["id"], 1);

    // 日期边界：半开 [from, to+1)；03-14 的 23:59:59 被包含，03-16 00:00:00 被包含。
    let d14 = walk_page(
        &app,
        "/api/runs/all?from=2026-03-14&to=2026-03-14&kind=table",
        100,
        None,
    )
    .await;
    assert_eq!(d14.len(), 3, "03-14: 08/09 点两条 + 23:59:59 一条");
    assert_eq!(d14[0]["started_at"], "2026-03-14T23:59:59+08:00");
    let d16 = walk_page(
        &app,
        "/api/runs/all?from=2026-03-16&to=2026-03-16&kind=table",
        100,
        None,
    )
    .await;
    assert_eq!(d16.len(), 3, "03-16: 00:00:00 一条 + 12/13 点两条");
    assert_eq!(
        d16.last().unwrap()["started_at"],
        "2026-03-16T00:00:00+08:00"
    );
    let both = walk_page(
        &app,
        "/api/runs/all?from=2026-03-14&to=2026-03-15&kind=table",
        200,
        None,
    )
    .await;
    assert_eq!(both.len(), 1208);
    let both2 = walk_page(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-16&kind=table",
        200,
        None,
    )
    .await;
    assert_eq!(both2.len(), 1208);

    // status / keyword 下推（table）。
    let ok = walk_page(
        &app,
        "/api/runs/all?from=2026-03-14&to=2026-03-16&kind=table&status=ok",
        200,
        None,
    )
    .await;
    assert!(!ok.is_empty());
    assert!(ok
        .iter()
        .all(|v| matches!(v["status"].as_str(), Some("SUCCEEDED" | "SUCCESS"))));
    let fail = walk_page(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=table&status=fail",
        200,
        None,
    )
    .await;
    assert_eq!(
        fail.len(),
        301,
        "03-15 当天 FAILED = i%4==1 的 301 条（不含 03-14 的 23:59:59）"
    );
    assert!(fail
        .iter()
        .all(|v| v["started_at"].as_str().unwrap().starts_with("2026-03-15")));
    // 跨日时 03-14 的 FAILED 也被包含（301 + 1 = 302）。
    let fail_both = walk_page(
        &app,
        "/api/runs/all?from=2026-03-14&to=2026-03-15&kind=table&status=fail",
        200,
        None,
    )
    .await;
    assert_eq!(fail_both.len(), 302);
    // 组合下推：needle-* 都是 i%100==0 → i%4==0 → SUCCEEDED，共 13 条（i=0,100,...1200）。
    let needle_ok = walk_page(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=table&status=ok&keyword=needle",
        50,
        None,
    )
    .await;
    assert_eq!(needle_ok.len(), 13);
    assert!(needle_ok.iter().all(
        |v| v["status"] == "SUCCEEDED" && v["message"].as_str().unwrap().starts_with("needle-")
    ));
    let kw_msg = walk_page(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=table&keyword=needle-500",
        50,
        None,
    )
    .await;
    assert_eq!(ids_of(&kw_msg), vec![501]);
    let kw_job = walk_page(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=table&keyword=job-c",
        200,
        None,
    )
    .await;
    assert!(!kw_job.is_empty());
    // table kind 的 legacy 投影里 job_name 放在 `name` 字段（没有单独 job_name 键）。
    assert!(kw_job.iter().all(|v| v["name"] == "job-c"));
    let pct = walk_page(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=table&keyword=%25",
        50,
        None,
    )
    .await;
    assert!(pct.is_empty());

    // chain keyword：chain.name / job.name / message / window / id。
    let chain_kw = walk_page(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=chain&keyword=chain-msg",
        10,
        None,
    )
    .await;
    assert_eq!(
        chain_kw.len(),
        2,
        "chain-msg / chain-msg-2 命中；chain-late 不命中"
    );
    let chain_kw2 = walk_page(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=chain&keyword=chain-alpha",
        10,
        None,
    )
    .await;
    assert_eq!(chain_kw2.len(), 3);
    let chain_window = walk_page(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=chain&keyword=23%3A59%3A59",
        10,
        None,
    )
    .await;
    assert_eq!(chain_window.len(), 1);
    assert_eq!(chain_window[0]["id"], 3);
    let chain_job = walk_page(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=chain&keyword=job-a",
        10,
        None,
    )
    .await;
    assert_eq!(chain_job.len(), 3);
    let chain_status = walk_page(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=chain&status=fail",
        10,
        None,
    )
    .await;
    assert_eq!(chain_status.len(), 1);
    assert_eq!(chain_status[0]["id"], 3);

    // 需要 view（kind=all/view）且没有 Doris 连接 → 503 source_unavailable，不返回部分结果。
    for kind in ["all", "view"] {
        let (s, body) = get_json(
            &app,
            &format!("/api/runs/all?pagination=cursor&from=2026-03-15&to=2026-03-15&kind={kind}"),
        )
        .await;
        assert_eq!(
            s,
            StatusCode::SERVICE_UNAVAILABLE,
            "kind={kind} body={body}"
        );
        assert_eq!(body["code"], "source_unavailable");
        assert!(body["error"].as_str().is_some());
        assert!(body.get("items").is_none(), "503 不能带部分 items：{body}");
        assert!(body.get("next_cursor").is_none());
    }
    // 有 Doris 连接但不可达（127.0.0.1:1）同样 fail-closed 503；table/chain 不访问它。
    let (st2, path2) = new_state("runs-all-doris-down", false).await;
    seed_conns(&st2.db, true).await;
    let (s, body) = get_json(
        &api_router(&st2),
        "/api/runs/all?pagination=cursor&from=2026-03-15&to=2026-03-15&kind=all",
    )
    .await;
    assert_eq!(
        s,
        StatusCode::SERVICE_UNAVAILABLE,
        "Doris 不可达应 503：{body}"
    );
    assert_eq!(body["code"], "source_unavailable");
    let (s, ok_table) = get_json(
        &api_router(&st2),
        "/api/runs/all?pagination=cursor&from=2026-03-15&to=2026-03-15&kind=table",
    )
    .await;
    assert_eq!(s, StatusCode::OK, "kind=table 不应访问 Doris：{ok_table}");
    cleanup(st2, path2).await;

    // 参数/日期校验。
    expect_error(
        &app,
        "/api/runs/all?pagination=cursor&to=2026-03-15",
        StatusCode::BAD_REQUEST,
        "missing_from",
        Some("from"),
    )
    .await;
    expect_error(
        &app,
        "/api/runs/all?pagination=cursor&from=2026-03-15",
        StatusCode::BAD_REQUEST,
        "missing_to",
        Some("to"),
    )
    .await;
    expect_error(
        &app,
        "/api/runs/all?pagination=cursor&from=&to=2026-03-15",
        StatusCode::BAD_REQUEST,
        "missing_from",
        Some("from"),
    )
    .await;
    expect_error(
        &app,
        "/api/runs/all?pagination=cursor&from=2026-02-29&to=2026-03-15",
        StatusCode::BAD_REQUEST,
        "invalid_from",
        Some("from"),
    )
    .await;
    expect_error(
        &app,
        "/api/runs/all?pagination=cursor&from=2026-03-15&to=2026-02-30",
        StatusCode::BAD_REQUEST,
        "invalid_to",
        Some("to"),
    )
    .await;
    expect_error(
        &app,
        "/api/runs/all?pagination=cursor&from=2026-03-15&to=2026-03-14",
        StatusCode::BAD_REQUEST,
        "invalid_date_range",
        Some("from"),
    )
    .await;
    expect_error(
        &app,
        "/api/runs/all?pagination=cursor&from=2026-01-01&to=9999-12-31",
        StatusCode::BAD_REQUEST,
        "invalid_date_range",
        Some("to"),
    )
    .await;
    // 2024-02-29（闰日）合法。
    let leap = walk_page(
        &app,
        "/api/runs/all?from=2024-02-29&to=2024-02-29&kind=table",
        10,
        None,
    )
    .await;
    assert!(leap.is_empty());
    for (q, code, field) in [
        ("limit=0", "invalid_limit", "limit"),
        ("limit=201", "invalid_limit", "limit"),
        ("kind=bogus", "invalid_kind", "kind"),
        ("status=bogus", "invalid_status", "status"),
        ("sort=id", "invalid_sort", "sort"),
        ("order=asc", "invalid_order", "order"),
        ("since=2026-03-15", "unsupported_filter", "since"),
        ("latest=true", "unsupported_filter", "latest"),
        ("source_id=1", "unknown_parameter", "source_id"),
        ("page=1", "unknown_parameter", "page"),
        ("cursor=bad!!", "invalid_cursor", "cursor"),
    ] {
        expect_error(
            &app,
            &format!("/api/runs/all?pagination=cursor&from=2026-03-15&to=2026-03-15&{q}"),
            StatusCode::BAD_REQUEST,
            code,
            Some(field),
        )
        .await;
    }
    // 游标条件变化：from/to/kind/status/keyword 任一变化 → 400 cursor_filter_mismatch。
    let (_, fp1) = get_json(
        &app,
        "/api/runs/all?pagination=cursor&from=2026-03-15&to=2026-03-15&kind=table&limit=2",
    )
    .await;
    let c = fp1["next_cursor"].as_str().unwrap().to_string();
    for uri in [
        format!("/api/runs/all?pagination=cursor&from=2026-03-14&to=2026-03-15&kind=table&cursor={}", enc(&c)),
        format!("/api/runs/all?pagination=cursor&from=2026-03-15&to=2026-03-15&kind=chain&cursor={}", enc(&c)),
        format!("/api/runs/all?pagination=cursor&from=2026-03-15&to=2026-03-15&kind=table&status=fail&cursor={}", enc(&c)),
        format!("/api/runs/all?pagination=cursor&from=2026-03-15&to=2026-03-15&kind=table&keyword=job-a&cursor={}", enc(&c)),
        format!("/api/runs?pagination=cursor&cursor={}", enc(&c)),
    ] {
        expect_error(&app, &uri, StatusCode::BAD_REQUEST, "cursor_filter_mismatch", Some("cursor")).await;
    }

    // legacy `/api/runs/all`：对象形状不变（无 has_more/next_cursor/total）；limit≤1000；
    // kind=all 不含 chain；view 失败静默留空；from/to 非法静默回退；since/latest 可用；未知 kind 返回空。
    let (s, legacy) = get_json(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=all&limit=1000",
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let obj = legacy.as_object().unwrap();
    let keys: Vec<&String> = obj.keys().collect();
    let mut keys_sorted = keys.clone();
    keys_sorted.sort();
    assert_eq!(
        keys_sorted,
        vec!["from", "items", "kind", "to"],
        "legacy 形状只能是 from/to/kind/items"
    );
    assert_eq!(legacy["from"], "2026-03-15");
    assert_eq!(legacy["to"], "2026-03-15");
    assert_eq!(legacy["kind"], "all");
    assert_eq!(
        legacy["items"].as_array().unwrap().len(),
        1000,
        "legacy limit 上限 1000"
    );
    assert!(
        legacy["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|v| v["kind"] == "table"),
        "legacy all 不含 chain"
    );

    let (s, legacy_chain) = get_json(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=chain&limit=1000",
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(legacy_chain["items"].as_array().unwrap().len(), 3);
    // 新游标 kind=all 含 chain、legacy kind=all 不含 —— 两者由 pagination 开关隔离。
    let (s, legacy_view) = get_json(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=view&limit=1000",
    )
    .await;
    assert_eq!(s, StatusCode::OK, "legacy view 无 Doris 时仍 200");
    assert_eq!(
        legacy_view["items"],
        json!([]),
        "legacy view 无连接时静默空"
    );
    let (s, legacy_latest) = get_json(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=view&latest=true&since=2026-03-15",
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(legacy_latest["items"], json!([]));
    let (s, legacy_bad_date) = get_json(
        &app,
        "/api/runs/all?from=2026-02-30&to=2026-99-99&kind=table&limit=5",
    )
    .await;
    assert_eq!(s, StatusCode::OK, "legacy 非法日期静默回退默认范围");
    assert_eq!(legacy_bad_date["from"].as_str().unwrap().len(), 10);
    let (s, legacy_unknown) = get_json(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=bogus&limit=10",
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(
        legacy_unknown["items"],
        json!([]),
        "legacy 未知 kind 旧行为是空数组不是 400"
    );
    let (s, legacy_neg) = get_json(
        &app,
        "/api/runs/all?from=2026-03-15&to=2026-03-15&kind=table&limit=-1",
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(
        legacy_neg["items"].as_array().unwrap().len(),
        1,
        "legacy limit clamp(1,1000) 保留"
    );

    cleanup(st, path).await;
}

/* ------------------------- 跨源 tie + fake view keyset ------------------------- */

struct FakeViewSource {
    rows: Vec<ViewRow>,
}

fn view_row(mv: &str, status: &str, create: &str, task: &str, err: &str) -> ViewRow {
    ViewRow {
        mv_name: mv.into(),
        status: status.into(),
        duration_ms: 10,
        create_time: create.into(),
        finish_time: create.into(),
        error_msg: err.into(),
        task_id: task.into(),
    }
}

fn view_key(row: &ViewRow) -> AllSortKey {
    AllSortKey {
        started_at_key: row.create_time.clone(),
        rank: 1,
        id: row.task_id.parse::<i64>().ok().unwrap_or(0),
        name: row.mv_name.clone(),
        raw_task_id: row.task_id.clone(),
    }
}

impl ViewSource for FakeViewSource {
    fn fetch<'a>(
        &'a self,
        req: ViewQuery,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<Vec<ViewRow>, ViewSourceError>> + Send + 'a>,
    > {
        Box::pin(async move {
            let lo = format!("{} 00:00:00", req.from);
            let hi = format!("{} 00:00:00", req.to_exclusive);
            let mut rows: Vec<(AllSortKey, ViewRow)> = self
                .rows
                .iter()
                .filter(|row| {
                    if row.status.is_empty() {
                        return false;
                    }
                    if row.create_time < lo || row.create_time >= hi {
                        return false;
                    }
                    let status_ok = match req.status {
                        RunStatusFilter::All => true,
                        RunStatusFilter::Ok => {
                            matches!(row.status.as_str(), "SUCCESS" | "SUCCEEDED")
                        }
                        RunStatusFilter::Fail => row.status == "FAILED",
                        RunStatusFilter::Running => {
                            matches!(row.status.as_str(), "RUNNING" | "PENDING")
                        }
                        RunStatusFilter::Stopped => row.status == "STOPPED",
                    };
                    if !status_ok {
                        return false;
                    }
                    if let Some(kw) = req.keyword_lower.as_deref() {
                        let hit = row.mv_name.to_ascii_lowercase().contains(kw)
                            || row.error_msg.to_ascii_lowercase().contains(kw)
                            || row.task_id.to_ascii_lowercase().contains(kw);
                        if !hit {
                            return false;
                        }
                    }
                    let key = view_key(row);
                    if let Some(c) = &req.cursor {
                        if runs::cmp_all_keys(&key, c) != CmpOrdering::Greater {
                            return false;
                        }
                    }
                    true
                })
                .map(|row| (view_key(row), row.clone()))
                .collect();
            rows.sort_by(|a, b| runs::cmp_all_keys(&a.0, &b.0));
            rows.dedup_by(|a, b| a.0 == b.0);
            rows.truncate(req.limit);
            Ok(rows.into_iter().map(|(_, row)| row).collect())
        })
    }
}

async fn walk_all_with_fake(
    st: &AppState,
    base: &str,
    limit: usize,
    fake: &FakeViewSource,
) -> Vec<Value> {
    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..100 {
        let mut raw = base.to_string();
        if let Some(c) = &cursor {
            raw.push_str(&format!("&cursor={}", enc(c)));
        }
        let body = runs::all_cursor_with_source(st, Some(&raw), fake)
            .await
            .unwrap_or_else(|e| panic!("all_cursor_with_source 失败: {}", err_text(e)));
        let items = body["items"].as_array().unwrap().clone();
        assert!(items.len() <= limit);
        let has_more = body["has_more"].as_bool().unwrap();
        let nc = &body["next_cursor"];
        assert_eq!(body["total"], Value::Null);
        if has_more {
            cursor = Some(nc.as_str().expect("next_cursor").to_string());
        } else {
            assert!(nc.is_null());
            cursor = None;
        }
        out.extend(items);
        if !has_more {
            return out;
        }
    }
    panic!("fake all 分页循环过多");
}

fn err_text(e: crate::api::pagination::ListError) -> String {
    match e {
        crate::api::pagination::ListError::Page(p) => format!("{:?}: {}", p.status, p.message),
        crate::api::pagination::ListError::Api(a) => format!("{:?}: {}", a.status, a.message),
    }
}

#[tokio::test]
async fn runs_all_cross_kind_tie_order_and_fake_view_keyset() {
    let (st, path) = new_state("runs-all-cross", false).await;
    seed_conns(&st.db, false).await;
    let ts = "2026-01-01T00:00:00+08:00";
    let j1 = insert_job(&st.db, "任务A", 1, "dwd", true, ts, ts).await;
    let j2 = insert_job(&st.db, "任务B", 1, "dwd", true, ts, ts).await;
    let chain = insert_chain(&st.db, "链A", j1).await;
    // table：显式 id 1,2,3；12:00:00 的 id=2/id=1 与 view、chain 同刻。
    let t1 = insert_run(
        &st.db,
        j1,
        "SUCCEEDED",
        "2026-04-01T12:00:00+08:00",
        Some("t1"),
    )
    .await;
    let t2 = insert_run(
        &st.db,
        j1,
        "FAILED",
        "2026-04-01T12:00:00+08:00",
        Some("t2"),
    )
    .await;
    let t3 = insert_run(
        &st.db,
        j2,
        "RUNNING",
        "2026-04-01T11:00:00+08:00",
        Some("t3"),
    )
    .await;
    // chain：id=1,2 在 12:00:00；id=3 在 13:00:00（全局最先）；id=4 是 marked=0 应排除。
    let c1 = insert_chain_run(
        &st.db,
        chain,
        "2026-04-01T12:00:00+08:00",
        "RUNNING",
        Some("c1"),
        j1,
        Some("2026-04-01T11:00:00"),
        Some("2026-04-01T12:00:00"),
        1,
    )
    .await;
    let c2 = insert_chain_run(
        &st.db,
        chain,
        "2026-04-01T12:00:00+08:00",
        "SUCCEEDED",
        Some("c2"),
        j1,
        Some("2026-04-01T11:00:00"),
        Some("2026-04-01T12:00:00"),
        1,
    )
    .await;
    let c3 = insert_chain_run(
        &st.db,
        chain,
        "2026-04-01T13:00:00+08:00",
        "SUCCEEDED",
        Some("c3"),
        j1,
        Some("2026-04-01T12:00:00"),
        Some("2026-04-01T13:00:00"),
        1,
    )
    .await;
    let _c4 = insert_chain_run(
        &st.db,
        chain,
        "2026-04-01T12:00:00+08:00",
        "FAILED",
        Some("c-unmarked"),
        j1,
        Some("2026-04-01T11:00:00"),
        Some("2026-04-01T12:00:00"),
        0,
    )
    .await;
    assert_eq!((t1, t2, t3, c1, c2, c3), (1, 2, 3, 1, 2, 3));

    let fake = FakeViewSource {
        rows: vec![
            // 同一时间、同一解析 id=0 的两条 view：靠 MvName / 原始 TaskId 排序并跨页保留。
            view_row("mv_a", "SUCCESS", "2026-04-01 12:00:00", "abc", ""),
            view_row("mv_a", "FAILED", "2026-04-01 12:00:00", "0", "boom"),
            view_row("mv_b", "SUCCESS", "2026-04-01 12:00:00", "7", ""),
            view_row("mv_c", "SUCCESS", "2026-04-01 12:00:00", "7", ""),
            // 范围外/空状态行不应出现。
            view_row("mv_old", "SUCCESS", "2026-03-31 23:59:59", "8", ""),
            view_row("mv_new", "SUCCESS", "2026-04-02 00:00:00", "9", ""),
            view_row("mv_empty", "", "2026-04-01 12:00:00", "10", ""),
            // 完全重复行应去重。
            view_row("mv_b", "SUCCESS", "2026-04-01 12:00:00", "7", ""),
        ],
    };

    // 期望全局顺序（started desc, rank asc table0/view1/chain2, id desc, name asc, raw asc）：
    // 1) chain id3 13:00
    // 2) table id2 12:00
    // 3) table id1 12:00
    // 4) view id7 mv_b
    // 5) view id7 mv_c
    // 6) view id0 mv_a raw "0"
    // 7) view id0 mv_a raw "abc"
    // 8) chain id2 12:00
    // 9) chain id1 12:00
    // 10) table id3 11:00
    let got = walk_all_with_fake(
        &st,
        "pagination=cursor&from=2026-04-01&to=2026-04-01&kind=all&limit=3",
        3,
        &fake,
    )
    .await;
    let got_keys: Vec<(String, i64, i64, String)> = got
        .iter()
        .map(|v| {
            (
                v["kind"].as_str().unwrap().to_string(),
                v["id"].as_i64().unwrap(),
                v["job_id"].as_i64().unwrap(),
                v["name"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    assert_eq!(
        got_keys,
        vec![
            ("chain".into(), 3, j1, "链A".into()),
            ("table".into(), 2, j1, "任务A".into()),
            ("table".into(), 1, j1, "任务A".into()),
            ("view".into(), 7, 0, "mv_b".into()),
            ("view".into(), 7, 0, "mv_c".into()),
            ("view".into(), 0, 0, "mv_a".into()),
            ("view".into(), 0, 0, "mv_a".into()),
            ("chain".into(), 2, j1, "链A".into()),
            ("chain".into(), 1, j1, "链A".into()),
            ("table".into(), 3, j2, "任务B".into()),
        ],
        "跨源全局顺序不符：{got:#?}"
    );
    // 同 id 跨 kind 都保留；两条 view id=0 是不同原始 TaskId（"0"/"abc"）。
    assert_eq!(
        got.iter().filter(|v| v["id"] == 1).count(),
        2,
        "table#1 与 chain#1 是不同记录"
    );
    let view_rows: Vec<&Value> = got.iter().filter(|v| v["kind"] == "view").collect();
    assert_eq!(view_rows.len(), 4);
    assert_eq!(view_rows[2]["message"], "boom");
    assert_eq!(view_rows[2]["ms"], 10);
    assert_eq!(view_rows[2]["started_at"], "2026-04-01 12:00:00");
    assert_eq!(view_rows[2]["finished_at"], "2026-04-01 12:00:00");
    assert!(got
        .iter()
        .all(|v| v["id"] != 8 && v["id"] != 9 && v["name"] != "mv_old" && v["name"] != "mv_empty"));

    // limit=1 逐条走：跨页不重不漏且顺序同上（最严格地验证三源 keyset 边界）。
    let one = walk_all_with_fake(
        &st,
        "pagination=cursor&from=2026-04-01&to=2026-04-01&kind=all&limit=1",
        1,
        &fake,
    )
    .await;
    assert_eq!(
        one.iter()
            .map(|v| (
                v["kind"].as_str().unwrap().to_string(),
                v["id"].as_i64().unwrap()
            ))
            .collect::<Vec<_>>(),
        got_keys
            .iter()
            .map(|(k, id, _, _)| (k.clone(), *id))
            .collect::<Vec<_>>()
    );

    // kind=view 单源 + status/keyword 下推（fake 模拟来源侧过滤）。
    let view_only = walk_all_with_fake(
        &st,
        "pagination=cursor&from=2026-04-01&to=2026-04-01&kind=view&limit=2",
        2,
        &fake,
    )
    .await;
    assert_eq!(view_only.len(), 4);
    assert!(view_only.iter().all(|v| v["kind"] == "view"));
    let view_ok = walk_all_with_fake(
        &st,
        "pagination=cursor&from=2026-04-01&to=2026-04-01&kind=view&status=ok&limit=10",
        10,
        &fake,
    )
    .await;
    assert_eq!(view_ok.len(), 3, "mv_a(SUCCESS), mv_b, mv_c");
    let view_fail = walk_all_with_fake(
        &st,
        "pagination=cursor&from=2026-04-01&to=2026-04-01&kind=view&status=fail&limit=10",
        10,
        &fake,
    )
    .await;
    assert_eq!(view_fail.len(), 1);
    assert_eq!(view_fail[0]["message"], "boom");
    let view_kw_err = walk_all_with_fake(
        &st,
        "pagination=cursor&from=2026-04-01&to=2026-04-01&kind=view&keyword=boom&limit=10",
        10,
        &fake,
    )
    .await;
    assert_eq!(view_kw_err.len(), 1);
    assert_eq!(view_kw_err[0]["id"], 0);
    let view_kw_task = walk_all_with_fake(
        &st,
        "pagination=cursor&from=2026-04-01&to=2026-04-01&kind=view&keyword=abc&limit=10",
        10,
        &fake,
    )
    .await;
    assert_eq!(view_kw_task.len(), 1);
    assert_eq!(
        view_kw_task[0]["task_id"],
        Value::Null,
        "输出形状保持 legacy，不新增 task_id 字段"
    );
    let view_kw_mv = walk_all_with_fake(
        &st,
        "pagination=cursor&from=2026-04-01&to=2026-04-01&kind=view&keyword=mv_c&limit=10",
        10,
        &fake,
    )
    .await;
    assert_eq!(view_kw_mv.len(), 1);
    assert_eq!(view_kw_mv[0]["name"], "mv_c");

    // kind=table / kind=chain 单源不调用 view（用一个会 panic 的 fake 证明）。
    struct PanicView;
    impl ViewSource for PanicView {
        fn fetch<'a>(
            &'a self,
            _req: ViewQuery,
        ) -> std::pin::Pin<
            Box<
                dyn std::future::Future<Output = Result<Vec<ViewRow>, ViewSourceError>> + Send + 'a,
            >,
        > {
            Box::pin(async move { panic!("kind=table/chain 不应调用 view 来源") })
        }
    }
    for kind in ["table", "chain"] {
        let body = runs::all_cursor_with_source(
            &st,
            Some(&format!(
                "pagination=cursor&from=2026-04-01&to=2026-04-01&kind={kind}&limit=10"
            )),
            &PanicView,
        )
        .await
        .expect("table/chain 不应依赖 view");
        assert!(body["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|v| v["kind"] == kind));
        assert!(body["items"].as_array().unwrap().len() >= 3);
    }

    cleanup(st, path).await;
}

/* ------------------------- 迁移 v3 / 权限 guard ------------------------- */

#[tokio::test]
async fn schema_v3_indexes_upgrade_idempotent_and_failure_blocks_startup() {
    let dir = test_db_dir();
    std::fs::create_dir_all(&dir).unwrap();
    let n = DB_SEQ.fetch_add(1, Ordering::SeqCst);
    let path = dir.join(format!("migration-v3-{}-{n}.db", std::process::id()));
    remove_db_files(&path);
    let path_s = path.to_str().unwrap().to_string();

    // 新建库 → 最新版本（v3 列表分页索引 + v4 任务组父级索引 + v5 资源队列列/索引）就位。
    let pool = crate::db::open(&path_s).await.expect("新库 open");
    let ver: i64 = sqlx::query_scalar("SELECT MAX(version) FROM schema_migration")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(ver, crate::db::SCHEMA_VERSION);
    assert_eq!(ver, 5);
    for idx in [
        "idx_job_updated_id",
        "idx_job_created_id",
        "idx_job_source_updated_id",
        "idx_job_enabled_updated_id",
        "idx_job_name_nocase_id",
        "idx_job_table_job_id_id",
        "idx_job_table_job_mode",
        "idx_run_job_id_id",
        "idx_run_started_id",
        "idx_run_status_started_id",
        "idx_run_status_id",
        "idx_chain_run_ts_id",
        "idx_chain_run_status_ts_id",
        "idx_job_parent_id_id",
    ] {
        let c: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name = ?",
        )
        .bind(idx)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(c, 1, "新索引 {idx} 缺失");
    }
    // 写入数据，然后模拟「已升级到 v3 之前」的旧库：删除 v3/v4 记录与对应索引 → 重开应重跑 v3+v4 并保留数据。
    // job.source_conn_id/target_conn_id 有外键 → 先插两条 conn（迁移测试也顺带验证旧数据保留）。
    sqlx::raw_sql(
        "INSERT INTO conn (name, kind, host, port, database, username, password, created_at, updated_at) \
         VALUES ('legacy-src','hana','127.0.0.1',30015,'dwd','u','','2026-01-01T00:00:00+08:00','2026-01-01T00:00:00+08:00'), \
                ('legacy-dst','doris','127.0.0.1',9030,'dwd','u','','2026-01-01T00:00:00+08:00','2026-01-01T00:00:00+08:00');",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO job (name, source_conn_id, target_conn_id, target_db, enabled, created_at, updated_at) VALUES ('legacy-job',1,2,'dwd',1,'2026-01-01T00:00:00+08:00','2026-01-01T00:00:00+08:00')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::raw_sql(
        "DROP INDEX idx_job_updated_id; DROP INDEX idx_run_started_id; \
         DROP INDEX idx_chain_run_ts_id; DROP INDEX idx_job_parent_id_id; \
         DELETE FROM schema_migration WHERE version >= 3;",
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    let pool = crate::db::open(&path_s)
        .await
        .expect("v2 → 最新版本升级 open");
    let ver: i64 = sqlx::query_scalar("SELECT MAX(version) FROM schema_migration")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(ver, 5);
    for v in [3i64, 4, 5] {
        let rows: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM schema_migration WHERE version = ?")
                .bind(v)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(rows, 1, "v{v} 迁移记录只能有一行");
    }
    for idx in [
        "idx_job_updated_id",
        "idx_run_started_id",
        "idx_chain_run_ts_id",
        "idx_job_parent_id_id",
    ] {
        let c: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name = ?",
        )
        .bind(idx)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(c, 1, "升级后索引 {idx} 缺失");
    }
    let kept: String = sqlx::query_scalar("SELECT name FROM job WHERE name = 'legacy-job'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(kept, "legacy-job", "升级不能丢旧数据");
    // 再跑一次 open（幂等）：版本行不重复。
    pool.close().await;
    let pool = crate::db::open(&path_s).await.expect("再次 open");
    let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM schema_migration")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        rows,
        crate::db::SCHEMA_VERSION,
        "重复启动不能产生重复版本行"
    );
    pool.close().await;

    // 迁移失败阻塞启动：v2 旧库 + 同名对象挡住 v3 的 CREATE INDEX。
    let path2 = dir.join(format!("migration-v3-broken-{}-{n}.db", std::process::id()));
    remove_db_files(&path2);
    let path2_s = path2.to_str().unwrap().to_string();
    let pool = crate::db::open(&path2_s).await.unwrap();
    sqlx::raw_sql(
        "DROP INDEX idx_job_updated_id; DELETE FROM schema_migration WHERE version >= 3; \
         CREATE VIEW idx_job_updated_id AS SELECT 1 AS x;",
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;
    let err = crate::db::open(&path2_s)
        .await
        .expect_err("v3 建索引失败必须阻止启动");
    let msg = format!("{err:#}");
    assert!(
        msg.contains("版本 3") || msg.contains("idx_job_updated_id"),
        "错误应指向 v3 迁移/索引：{msg}"
    );
    remove_db_files(&path);
    remove_db_files(&path2);
}

async fn add_user(st: &AppState, username: &str, password: &str, role: &str) -> i64 {
    let now = crate::db::now();
    sqlx::query(
        "INSERT INTO app_user (username, password_hash, role, enabled, created_at, updated_at) \
         VALUES (?,?,?,?,?,?)",
    )
    .bind(username)
    .bind(crate::auth::hash_password(password))
    .bind(role)
    .bind(1i64)
    .bind(&now)
    .bind(&now)
    .execute(&st.db)
    .await
    .unwrap()
    .last_insert_rowid()
}

#[tokio::test]
async fn cursor_mode_auth_guard_precedes_handler_validation() {
    use axum::middleware::from_fn_with_state;
    let (st, path) = new_state("auth-cursor", true).await;
    let editor = add_user(&st, "editor1", "Tiger-Rain-2026!", "editor").await;
    let viewer = add_user(&st, "viewer1", "Tiger-Rain-2026!", "viewer").await;
    let t_editor = crate::auth::create_session(&st.db, editor, 24, "test", "127.0.0.1")
        .await
        .unwrap();
    let t_viewer = crate::auth::create_session(&st.db, viewer, 24, "test", "127.0.0.1")
        .await
        .unwrap();
    let app = crate::api::routes()
        .layer(from_fn_with_state(st.clone(), crate::api::auth::guard))
        .with_state(st.clone());

    // 未登录/无权限优先于 query 校验（这些 URI 若进 handler 会是 400 invalid_*）。
    for uri in [
        "/api/jobs?pagination=cursor&bogus=1",
        "/api/jobs/groups?pagination=cursor&bogus=1",
        "/api/runs?pagination=cursor&limit=0",
        "/api/runs/all?pagination=cursor&from=bad&to=bad&kind=all",
    ] {
        let (s, _) = get_json_auth(&app, uri, None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "未登录应 401: {uri}");
        let (s, _) = get_json_auth(&app, uri, Some(&t_viewer)).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "viewer 应 403: {uri}");
    }
    // admin/editor 可进入 cursor 模式（editor 足够；旧权限矩阵不变）。
    let (s, jobs) =
        get_json_auth(&app, "/api/jobs?pagination=cursor&limit=5", Some(&t_editor)).await;
    assert_eq!(s, StatusCode::OK, "{jobs}");
    assert_eq!(jobs["items"], json!([]));
    assert_eq!(jobs["total"], 0);
    let (s, groups) = get_json_auth(
        &app,
        "/api/jobs/groups?pagination=cursor&limit=5",
        Some(&t_editor),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{groups}");
    assert_eq!(groups["items"], json!([]));
    assert_eq!(groups["total"], 0);
    assert!(groups["counts"].is_object());
    assert!(groups["stats"].is_object());
    let (s, runs) =
        get_json_auth(&app, "/api/runs?pagination=cursor&limit=5", Some(&t_editor)).await;
    assert_eq!(s, StatusCode::OK, "{runs}");
    assert_eq!(runs["items"], json!([]));
    // editor 通过鉴权后才看到严格参数校验的 400 code。
    let (s, body) =
        get_json_auth(&app, "/api/jobs?pagination=cursor&bogus=1", Some(&t_editor)).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "unknown_parameter");
    let (s, body) = get_json_auth(
        &app,
        "/api/jobs/groups?pagination=cursor&bogus=1",
        Some(&t_editor),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "unknown_parameter");
    let (s, body) = get_json_auth(
        &app,
        "/api/runs/all?pagination=cursor&from=bad&to=bad",
        Some(&t_editor),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "invalid_from");
    // legacy 请求也仍由同一 guard 保护。
    let (s, _) = get_json_auth(&app, "/api/jobs", None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, legacy) = get_json_auth(&app, "/api/jobs", Some(&t_editor)).await;
    assert_eq!(s, StatusCode::OK);
    assert!(legacy.is_array());

    cleanup(st, path).await;
}

/* ===================== R4-JOBS-BACKEND: /api/jobs/groups ===================== */

async fn set_parent(db: &SqlitePool, kid: i64, parent: i64) {
    sqlx::query("UPDATE job SET parent_id = ? WHERE id = ?")
        .bind(parent)
        .bind(kid)
        .execute(db)
        .await
        .expect("set parent_id 失败");
}

struct GroupFixture {
    a: i64,
    b: i64,
    c: i64,
    d: i64,
    a1: i64,
    a2: i64,
    a3: i64,
    b1: i64,
    b2: i64,
    c1: i64,
    d1: i64,
    l1: i64,
    l2: i64,
    l3: i64,
    l4: i64,
}

/// 4 组（组 A/C 带父任务自身 tables，用于证明组排序只看 kids）+ 7 个 kids + 4 个 loose。
/// 叶子任务=11：enabled=8，failed=3（a2,b1,l2），running=2（a3,l3）；父任务自身 run 不计入 stats。
async fn seed_group_fixture(st: &AppState) -> GroupFixture {
    seed_conns(&st.db, true).await;
    let t = "2026-01-01T00:00:00+08:00";
    let a = insert_job(&st.db, "Alpha Group", 1, "dwd_a", true, t, t).await;
    let b = insert_job(&st.db, "beta group", 2, "dwd_b", true, t, t).await;
    let c = insert_job(&st.db, "Same Group", 3, "dwd_c", true, t, t).await;
    let d = insert_job(&st.db, "same group", 3, "dwd_c", true, t, t).await;
    // 父任务自身 tables：不应影响 group sort_tables（旧 n(g) 只看 kids）。
    for k in 0..3 {
        insert_job_table(
            &st.db,
            c,
            "PARENT",
            &format!("parent-c-{k}"),
            &format!("tgt-parent-c-{k}"),
            "full",
        )
        .await;
    }
    let a1 = insert_job(&st.db, "kid-a1", 1, "dwd_a", true, t, t).await;
    let a2 = insert_job(&st.db, "kid-a2", 2, "dwd_a", false, t, t).await;
    let a3 = insert_job(&st.db, "kid-a3", 1, "dwd_a", true, t, t).await;
    let b1 = insert_job(&st.db, "kid-b1", 2, "dwd_b", true, t, t).await;
    let b2 = insert_job(&st.db, "kid-b2", 2, "dwd_b", false, t, t).await;
    let c1 = insert_job(&st.db, "kid-c1", 3, "dwd_c", true, t, t).await;
    let d1 = insert_job(&st.db, "kid-d1", 3, "dwd_c", true, t, t).await;
    for kid in [a1, a2, a3] {
        set_parent(&st.db, kid, a).await;
    }
    for kid in [b1, b2] {
        set_parent(&st.db, kid, b).await;
    }
    set_parent(&st.db, c1, c).await;
    set_parent(&st.db, d1, d).await;
    // 表数：a1=1(full) a2=1(slice) a3=2(full) b1=1(full) b2=2(full) c1=1 d1=1
    insert_job_table(&st.db, a1, "S", "src-a1-0", "tgt-a1-0", "full").await;
    insert_job_table(&st.db, a2, "S", "src-a2-0", "tgt-a2-0", "slice").await;
    insert_job_table(&st.db, a3, "S", "src-a3-0", "tgt-a3-0", "full").await;
    insert_job_table(&st.db, a3, "S", "src-a3-1", "tgt-a3-1", "full").await;
    insert_job_table(&st.db, b1, "S", "src-b1-0", "tgt-b1-0", "full").await;
    insert_job_table(&st.db, b2, "S", "src-b2-0", "tgt-b2-0", "full").await;
    insert_job_table(&st.db, b2, "S", "src-b2-1", "tgt-b2-1", "full").await;
    insert_job_table(&st.db, c1, "S", "src-c1-0", "tgt-c1-0", "full").await;
    insert_job_table(&st.db, d1, "S", "src-d1-0", "tgt-d1-0", "full").await;
    let l1 = insert_job(&st.db, "loose-one", 1, "dwd_a", true, t, t).await;
    let l2 = insert_job(&st.db, "Loose Two", 2, "dwd_b", false, t, t).await;
    let l3 = insert_job(&st.db, "loose-three", 3, "dwd_c", true, t, t).await;
    let l4 = insert_job(&st.db, "Aardvark", 1, "dwd_a", true, t, t).await;
    insert_job_table(&st.db, l1, "S", "src-l1-0", "tgt-l1-0", "full").await;
    insert_job_table(&st.db, l1, "S", "src-l1-1", "tgt-l1-1", "full").await;
    insert_job_table(&st.db, l2, "S", "src-l2-0", "tgt-l2-0", "slice").await;

    // 父容器自身 run：不得进入 stats（stats 只看叶子任务），也不影响组容器筛选。
    insert_run(
        &st.db,
        a,
        "FAILED",
        "2026-01-01T01:00:00+08:00",
        Some("parent fail"),
    )
    .await;
    insert_run(
        &st.db,
        b,
        "RUNNING",
        "2026-01-01T01:00:00+08:00",
        Some("parent running"),
    )
    .await;
    // 每个叶子任务最近一次 run 决定 failed/running。
    let rt = "2026-01-01T02:00:00+08:00";
    insert_run(&st.db, a1, "FAILED", rt, Some("old fail")).await;
    insert_run(&st.db, a1, "SUCCEEDED", rt, Some("latest ok")).await;
    insert_run(&st.db, a2, "FAILED", rt, Some("fail")).await;
    insert_run(&st.db, a3, "RUNNING", rt, Some("running")).await;
    insert_run(&st.db, b1, "SUCCEEDED", rt, Some("old ok")).await;
    insert_run(&st.db, b1, "FAILED", rt, Some("latest fail")).await;
    insert_run(&st.db, b2, "SUCCEEDED", rt, Some("ok")).await;
    insert_run(&st.db, c1, "SUCCEEDED", rt, Some("ok")).await;
    insert_run(&st.db, d1, "SUCCEEDED", rt, Some("ok")).await;
    insert_run(&st.db, l1, "SUCCEEDED", rt, Some("ok")).await;
    insert_run(&st.db, l2, "FAILED", rt, Some("fail")).await;
    insert_run(&st.db, l3, "RUNNING", rt, Some("running")).await;
    insert_run(&st.db, l4, "SUCCEEDED", rt, Some("ok")).await;

    GroupFixture {
        a,
        b,
        c,
        d,
        a1,
        a2,
        a3,
        b1,
        b2,
        c1,
        d1,
        l1,
        l2,
        l3,
        l4,
    }
}

fn key_list(pairs: &[(&str, i64)]) -> Vec<(String, i64)> {
    pairs.iter().map(|(k, id)| (k.to_string(), *id)).collect()
}

fn group_entry_keys(items: &[Value]) -> Vec<(String, i64)> {
    items
        .iter()
        .map(|v| {
            (
                v["kind"].as_str().expect("item.kind").to_string(),
                v["job"]["id"].as_i64().expect("item.job.id"),
            )
        })
        .collect()
}

fn group_kid_ids(item: &Value) -> Vec<i64> {
    item["kids"]
        .as_array()
        .unwrap_or_else(|| panic!("group kids 不是数组: {item}"))
        .iter()
        .map(|k| k["id"].as_i64().expect("kid.id"))
        .collect()
}

fn group_item(items: &[Value], id: i64) -> &Value {
    items
        .iter()
        .find(|it| it["kind"] == "group" && it["job"]["id"] == id)
        .unwrap_or_else(|| panic!("未找到 group {id}"))
}

/// 沿 next_cursor 翻完所有页，并逐页校验 groups envelope 不变量。
async fn walk_groups(app: &Router, base: &str, limit: usize) -> Vec<Value> {
    let sep = if base.contains('?') { '&' } else { '?' };
    let mut out: Vec<Value> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut seen_total: Option<i64> = None;
    let mut seen_matched: Option<i64> = None;
    let mut seen_stats: Option<Value> = None;
    let mut pages = 0usize;
    loop {
        pages += 1;
        assert!(pages <= 100, "groups 分页循环过多：{base}");
        let mut uri = format!("{base}{sep}pagination=cursor&limit={limit}");
        if let Some(c) = &cursor {
            uri.push_str(&format!("&cursor={}", enc(c)));
        }
        let (s, body) = get_json(app, &uri).await;
        assert_eq!(s, StatusCode::OK, "GET {uri} 失败：{body}");
        assert_eq!(body["limit"], limit, "limit 回显：{body}");
        let items = body["items"]
            .as_array()
            .unwrap_or_else(|| panic!("items 非数组：{body}"));
        assert!(items.len() <= limit, "单页超过 limit：{uri}");
        let total = body["total"]
            .as_i64()
            .unwrap_or_else(|| panic!("total 必须是非负整数：{body}"));
        let groups = body["counts"]["groups"].as_i64().expect("counts.groups");
        let loose = body["counts"]["loose"].as_i64().expect("counts.loose");
        let entries = body["counts"]["entries"].as_i64().expect("counts.entries");
        assert_eq!(entries, total, "entries == total：{body}");
        assert_eq!(total, groups + loose, "total == groups + loose：{body}");
        let matched = body["matched_tasks"].as_i64().expect("matched_tasks");
        let stats = body["stats"].clone();
        for k in ["tasks", "enabled", "failed", "running"] {
            assert!(stats[k].is_i64(), "stats.{k} 必须是整数：{stats}");
        }
        if let Some(prev) = seen_total {
            assert_eq!(prev, total, "total 各页应一致：{uri}");
            assert_eq!(
                seen_matched,
                Some(matched),
                "matched_tasks 各页应一致：{uri}"
            );
            assert_eq!(seen_stats.as_ref(), Some(&stats), "stats 各页应一致：{uri}");
        } else {
            seen_total = Some(total);
            seen_matched = Some(matched);
            seen_stats = Some(stats);
        }
        for it in items {
            let kind = it["kind"].as_str().expect("item.kind");
            assert!(matches!(kind, "group" | "job"), "未知 item.kind：{it}");
            assert!(it["job"].is_object(), "item.job 应为 JobOut：{it}");
            assert!(it["job"]["id"].is_i64());
            if kind == "group" {
                let kids = it["kids"]
                    .as_array()
                    .unwrap_or_else(|| panic!("group.kids 非数组：{it}"));
                for kid in kids {
                    assert_eq!(
                        kid["parent_id"], it["job"]["id"],
                        "kid.parent_id 应指向组：{kid}"
                    );
                }
                let ids = group_kid_ids(it);
                let mut sorted = ids.clone();
                sorted.sort_by(|a, b| b.cmp(a));
                assert_eq!(ids, sorted, "kids 应按 id DESC：{it}");
            } else {
                assert!(it.get("kids").is_none(), "kind=job 不应有 kids：{it}");
            }
        }
        let has_more = body["has_more"].as_bool().expect("has_more 应为布尔");
        let nc = &body["next_cursor"];
        if has_more {
            let c = nc
                .as_str()
                .unwrap_or_else(|| panic!("has_more=true 需 next_cursor：{body}"));
            assert!(!c.is_empty());
            cursor = Some(c.to_string());
        } else {
            assert!(
                nc.is_null(),
                "has_more=false 时 next_cursor 必须 null：{body}"
            );
            cursor = None;
        }
        out.extend(items.iter().cloned());
        if !has_more {
            break;
        }
    }
    assert_eq!(
        out.len() as i64,
        seen_total.unwrap_or(0),
        "实际条目数应等于 total：{base}"
    );
    out
}

/// 对某筛选/排序 query 翻完所有页并断言 entries/total/matched_tasks/counts/stats。
#[allow(clippy::too_many_arguments)]
async fn check_groups(
    app: &Router,
    query: &str,
    limit: usize,
    want: &[(&str, i64)],
    matched: i64,
    groups: i64,
    loose: i64,
    stats: (i64, i64, i64, i64),
) -> Vec<Value> {
    let base = if query.is_empty() {
        "/api/jobs/groups".to_string()
    } else {
        format!("/api/jobs/groups?{query}")
    };
    let sep = if query.is_empty() { '?' } else { '&' };
    let (s, first) = get_json(app, &format!("{base}{sep}pagination=cursor&limit={limit}")).await;
    assert_eq!(s, StatusCode::OK, "query={query} body={first}");
    assert_eq!(first["total"], groups + loose, "query={query}");
    assert_eq!(first["matched_tasks"], matched, "query={query}");
    assert_eq!(
        first["counts"],
        json!({"groups": groups, "loose": loose, "entries": groups + loose}),
        "query={query}"
    );
    assert_eq!(
        first["stats"],
        json!({"tasks": stats.0, "enabled": stats.1, "failed": stats.2, "running": stats.3}),
        "query={query}"
    );
    let all = walk_groups(app, &base, limit).await;
    assert_eq!(group_entry_keys(&all), key_list(want), "query={query}");
    all
}

#[tokio::test]
async fn jobs_groups_cursor_default_pages_kids_and_counts() {
    let (st, path) = new_state("jobs-groups-default", false).await;
    let f = seed_group_fixture(&st).await;
    let app = api_router(&st);
    let stats = (11, 8, 3, 2);
    let default_keys = [
        ("group", f.d),
        ("group", f.c),
        ("group", f.b),
        ("group", f.a),
        ("job", f.l4),
        ("job", f.l3),
        ("job", f.l2),
        ("job", f.l1),
    ];

    let (s, p1) = get_json(&app, "/api/jobs/groups?pagination=cursor&limit=2").await;
    assert_eq!(s, StatusCode::OK, "{p1}");
    assert_eq!(p1["limit"], 2);
    assert_eq!(p1["total"], 8);
    assert_eq!(p1["matched_tasks"], 11);
    assert_eq!(p1["counts"], json!({"groups": 4, "loose": 4, "entries": 8}));
    assert_eq!(
        p1["stats"],
        json!({"tasks": 11, "enabled": 8, "failed": 3, "running": 2})
    );
    assert_eq!(p1["has_more"], true);
    assert!(p1["next_cursor"].is_string());
    let items = p1["items"].as_array().unwrap();
    assert_eq!(
        group_entry_keys(items),
        key_list(&[("group", f.d), ("group", f.c)])
    );
    // 组容器 JobOut 保留自身全部 tables；kids 只含可见子任务、按 id DESC。
    assert_eq!(group_kid_ids(&items[0]), vec![f.d1]);
    assert_eq!(group_kid_ids(&items[1]), vec![f.c1]);
    assert_eq!(items[1]["job"]["tables"].as_array().unwrap().len(), 3);
    assert_eq!(items[1]["kids"][0]["tables"][0]["target_table"], "tgt-c1-0");
    assert_eq!(items[1]["job"]["parent_id"], Value::Null);

    // 默认序：groups 父 id DESC → loose id DESC；limit=1/2/3/4/8 全翻完均无重无漏。
    for limit in [1usize, 2, 3, 8] {
        let all = check_groups(&app, "", limit, &default_keys, 11, 4, 4, stats).await;
        assert_eq!(all.len(), 8, "limit={limit}");
    }
    let all2 = walk_groups(&app, "/api/jobs/groups", 2).await;
    assert_eq!(
        group_kid_ids(group_item(&all2, f.a)),
        vec![f.a3, f.a2, f.a1]
    );
    assert_eq!(group_kid_ids(group_item(&all2, f.b)), vec![f.b2, f.b1]);
    assert_eq!(group_kid_ids(group_item(&all2, f.c)), vec![f.c1]);
    assert_eq!(group_kid_ids(group_item(&all2, f.d)), vec![f.d1]);
    // 叶子 loose：无 kids 键，完整 JobOut。
    let loose_item = all2
        .iter()
        .find(|it| it["kind"] == "job" && it["job"]["id"] == f.l1)
        .expect("loose l1");
    assert!(loose_item.get("kids").is_none());
    assert_eq!(loose_item["job"]["name"], "loose-one");
    assert_eq!(loose_item["job"]["tables"].as_array().unwrap().len(), 2);
    assert_eq!(loose_item["job"]["parent_id"], Value::Null);

    // limit=4 恰好：第一页=4 个 group，第二页=4 个 loose；组跨页不拆散。
    let (s, gp) = get_json(&app, "/api/jobs/groups?pagination=cursor&limit=4").await;
    assert_eq!(s, StatusCode::OK, "{gp}");
    assert_eq!(
        group_entry_keys(gp["items"].as_array().unwrap()),
        key_list(&default_keys[..4])
    );
    assert_eq!(gp["has_more"], true);
    let c = gp["next_cursor"].as_str().unwrap().to_string();
    let (s, lp) = get_json(
        &app,
        &format!(
            "/api/jobs/groups?pagination=cursor&limit=4&cursor={}",
            enc(&c)
        ),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{lp}");
    assert_eq!(
        group_entry_keys(lp["items"].as_array().unwrap()),
        key_list(&default_keys[4..])
    );
    assert_eq!(lp["has_more"], false);
    assert_eq!(lp["next_cursor"], Value::Null);

    // 恰好一页（entries==limit）→ has_more=false、next_cursor=null。
    let (s, exact) = get_json(&app, "/api/jobs/groups?pagination=cursor&limit=8").await;
    assert_eq!(s, StatusCode::OK, "{exact}");
    assert_eq!(exact["has_more"], false);
    assert_eq!(exact["next_cursor"], Value::Null);
    assert_eq!(exact["items"].as_array().unwrap().len(), 8);
    assert_eq!(exact["total"], 8);

    cleanup(st, path).await;
}

#[tokio::test]
async fn jobs_groups_cursor_filters_keyword_and_empty() {
    let (st, path) = new_state("jobs-groups-filters", false).await;
    let f = seed_group_fixture(&st).await;
    let app = api_router(&st);
    let stats = (11, 8, 3, 2);
    let kw = |s: &str| format!("keyword={}", enc(s));

    // 默认（无筛选）group 顺序 d,c,b,a + loose l4,l3,l2,l1。
    check_groups(
        &app,
        "",
        3,
        &[
            ("group", f.d),
            ("group", f.c),
            ("group", f.b),
            ("group", f.a),
            ("job", f.l4),
            ("job", f.l3),
            ("job", f.l2),
            ("job", f.l1),
        ],
        11,
        4,
        4,
        stats,
    )
    .await;

    // status：只筛 kids/loose，不筛组容器；组仅在有可见 kid 时出现。
    let enabled = check_groups(
        &app,
        "status=enabled",
        2,
        &[
            ("group", f.d),
            ("group", f.c),
            ("group", f.b),
            ("group", f.a),
            ("job", f.l4),
            ("job", f.l3),
            ("job", f.l1),
        ],
        8,
        4,
        3,
        stats,
    )
    .await;
    assert_eq!(group_kid_ids(group_item(&enabled, f.a)), vec![f.a3, f.a1]);
    assert_eq!(group_kid_ids(group_item(&enabled, f.b)), vec![f.b1]);
    assert_eq!(group_kid_ids(group_item(&enabled, f.c)), vec![f.c1]);
    assert_eq!(group_kid_ids(group_item(&enabled, f.d)), vec![f.d1]);

    let failed = check_groups(
        &app,
        "status=failed",
        1,
        &[("group", f.b), ("group", f.a), ("job", f.l2)],
        3,
        2,
        1,
        stats,
    )
    .await;
    assert_eq!(group_kid_ids(group_item(&failed, f.b)), vec![f.b1]);
    assert_eq!(group_kid_ids(group_item(&failed, f.a)), vec![f.a2]);

    check_groups(
        &app,
        "status=running",
        2,
        &[("group", f.a), ("job", f.l3)],
        2,
        1,
        1,
        stats,
    )
    .await;
    let disabled = check_groups(
        &app,
        "status=disabled",
        2,
        &[("group", f.b), ("group", f.a), ("job", f.l2)],
        3,
        2,
        1,
        stats,
    )
    .await;
    assert_eq!(group_kid_ids(group_item(&disabled, f.b)), vec![f.b2]);
    assert_eq!(group_kid_ids(group_item(&disabled, f.a)), vec![f.a2]);

    // source_id：组 A 的父任务 source=1，但 kid a2 source=2 → 筛 source=2 时 A 仍出现（容器本身不被筛）。
    let src2 = check_groups(
        &app,
        "source_id=2",
        2,
        &[("group", f.b), ("group", f.a), ("job", f.l2)],
        4,
        2,
        1,
        stats,
    )
    .await;
    assert_eq!(group_kid_ids(group_item(&src2, f.a)), vec![f.a2]);
    assert_eq!(group_kid_ids(group_item(&src2, f.b)), vec![f.b2, f.b1]);

    // mode：按 kids / loose 的 tables 是否含 load_mode=slice 判定；无表=full。
    check_groups(
        &app,
        "mode=slice",
        2,
        &[("group", f.a), ("job", f.l2)],
        2,
        1,
        1,
        stats,
    )
    .await;
    let full = check_groups(
        &app,
        "mode=full",
        2,
        &[
            ("group", f.d),
            ("group", f.c),
            ("group", f.b),
            ("group", f.a),
            ("job", f.l4),
            ("job", f.l3),
            ("job", f.l1),
        ],
        9,
        4,
        3,
        stats,
    )
    .await;
    assert_eq!(group_kid_ids(group_item(&full, f.a)), vec![f.a3, f.a1]);
    assert_eq!(group_kid_ids(group_item(&full, f.b)), vec![f.b2, f.b1]);

    // 组合：source=2 + enabled → 只有 b 组，kid b1。
    let combo = check_groups(
        &app,
        "source_id=2&status=enabled",
        2,
        &[("group", f.b)],
        1,
        1,
        0,
        stats,
    )
    .await;
    assert_eq!(group_kid_ids(group_item(&combo, f.b)), vec![f.b1]);

    // keyword 命中父任务名：保留该组全部 nonQ 通过的 kids（不管 kid 名称）。
    let alpha = check_groups(&app, &kw("Alpha"), 2, &[("group", f.a)], 3, 1, 0, stats).await;
    assert_eq!(
        group_kid_ids(group_item(&alpha, f.a)),
        vec![f.a3, f.a2, f.a1]
    );
    // 父名命中 + status=disabled：只保留 nonQ 通过的 kid a2。
    let alpha_disabled = check_groups(
        &app,
        &format!("{}&status=disabled", kw("Alpha")),
        2,
        &[("group", f.a)],
        1,
        1,
        0,
        stats,
    )
    .await;
    assert_eq!(group_kid_ids(group_item(&alpha_disabled, f.a)), vec![f.a2]);
    // keyword 命中父任务 #id → groupQHit；#3 只命中 group C 的 #3（无 loose/kid 的 #id 含 #3）。
    let hash3 = check_groups(&app, &kw("#3"), 2, &[("group", f.c)], 1, 1, 0, stats).await;
    assert_eq!(group_kid_ids(group_item(&hash3, f.c)), vec![f.c1]);

    // keyword 只命中某个 kid：组保留但只含命中的 kid。
    let kid_b1 = check_groups(&app, &kw("kid-b1"), 2, &[("group", f.b)], 1, 1, 0, stats).await;
    assert_eq!(group_kid_ids(group_item(&kid_b1, f.b)), vec![f.b1]);

    // keyword 按 kid/loose 的 jobSearchText 字段（如 target_db=dwd_b）：b1/b2 + loose L2。
    let dwd_b = check_groups(
        &app,
        &kw("dwd_b"),
        2,
        &[("group", f.b), ("job", f.l2)],
        3,
        1,
        1,
        stats,
    )
    .await;
    assert_eq!(group_kid_ids(group_item(&dwd_b, f.b)), vec![f.b2, f.b1]);

    // keyword 只命中 loose：groups 全隐藏，只返回 loose。
    check_groups(
        &app,
        &kw("loose"),
        2,
        &[("job", f.l3), ("job", f.l2), ("job", f.l1)],
        3,
        0,
        3,
        stats,
    )
    .await;
    check_groups(&app, &kw("Aardvark"), 2, &[("job", f.l4)], 1, 0, 1, stats).await;

    // % / _ 是字面量；空结果 envelope 完整（stats 仍是全库统计）。
    for raw in ["Alpha_Group", "%", "no-such-group-or-kid"] {
        let q = kw(raw);
        let empty = check_groups(&app, &q, 2, &[], 0, 0, 0, stats).await;
        assert!(empty.is_empty());
    }
    let (s, empty) = get_json(
        &app,
        &format!(
            "/api/jobs/groups?pagination=cursor&limit=50&{}",
            kw("zzz-not-found")
        ),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{empty}");
    assert_eq!(empty["items"], json!([]));
    assert_eq!(empty["limit"], 50);
    assert_eq!(empty["has_more"], false);
    assert_eq!(empty["next_cursor"], Value::Null);
    assert_eq!(empty["total"], 0);
    assert_eq!(empty["matched_tasks"], 0);
    assert_eq!(
        empty["counts"],
        json!({"groups": 0, "loose": 0, "entries": 0})
    );
    assert_eq!(
        empty["stats"],
        json!({"tasks": 11, "enabled": 8, "failed": 3, "running": 2})
    );

    cleanup(st, path).await;
}

#[tokio::test]
async fn jobs_groups_cursor_name_and_tables_sort_orders() {
    let (st, path) = new_state("jobs-groups-sorts", false).await;
    let f = seed_group_fixture(&st).await;
    let app = api_router(&st);
    let stats = (11, 8, 3, 2);

    // sort=name：groups 在前，随后 loose；组内/loose 内 name COLLATE NOCASE ASC，同 NOCASE 同名 id ASC。
    // 组：Alpha Group(a) < beta group(b) < Same Group(c) < same group(d)（c/d NOCASE 相等 → id 小者 c 在前）。
    // loose：Aardvark(l4) < "Loose Two"(l2) < loose-one(l1) < loose-three(l3)
    // （SQLite NOCASE/二进制比较中空格 0x20 < '-' 0x2D；这正是与旧拼音序不同的例子）；
    // 即使 Aardvark 名称在组名之前，loose 仍排在所有 groups 之后。
    let name_keys = [
        ("group", f.a),
        ("group", f.b),
        ("group", f.c),
        ("group", f.d),
        ("job", f.l4),
        ("job", f.l2),
        ("job", f.l1),
        ("job", f.l3),
    ];
    check_groups(&app, "sort=name", 3, &name_keys, 11, 4, 4, stats).await;
    check_groups(&app, "sort=name", 1, &name_keys, 11, 4, 4, stats).await;

    // name + disabled：可见组 a[a2]、b[b2]；loose 只有 l2；空组 c/d 隐藏。
    check_groups(
        &app,
        "sort=name&status=disabled",
        2,
        &[("group", f.a), ("group", f.b), ("job", f.l2)],
        3,
        2,
        1,
        stats,
    )
    .await;

    // sort=tables（全量）：组排序值=可见 kids 表数之和：a=4, b=3, c=1, d=1；
    // c 父任务自身有 3 张表但**不计入**（否则 c 会变成 4 并靠前）；c/d 同为 1，name NOCASE 相等 → id DESC，d 先。
    // loose：l1=2, l2=1, l3=0, l4=0；0 表 tie：Aardvark(l4) < loose-three(l3)。
    let tables_keys = [
        ("group", f.a),
        ("group", f.b),
        ("group", f.d),
        ("group", f.c),
        ("job", f.l1),
        ("job", f.l2),
        ("job", f.l4),
        ("job", f.l3),
    ];
    check_groups(&app, "sort=tables", 2, &tables_keys, 11, 4, 4, stats).await;
    check_groups(&app, "sort=tables", 1, &tables_keys, 11, 4, 4, stats).await;

    // tables + enabled：组排序值随可见 kids 变化：a=3(a1+a3), b=1(b1), c=1, d=1；
    // 1 表 tie 按 name：b("beta group") < Same/same（NOCASE 相等 → id DESC，d 在 c 前）→ a,b,d,c。
    // loose enabled：l1=2, l4=0, l3=0 → l1, l4(Aardvark), l3。
    check_groups(
        &app,
        "sort=tables&status=enabled",
        2,
        &[
            ("group", f.a),
            ("group", f.b),
            ("group", f.d),
            ("group", f.c),
            ("job", f.l1),
            ("job", f.l4),
            ("job", f.l3),
        ],
        8,
        4,
        3,
        stats,
    )
    .await;

    // tables + source=1：只有 a 组（kid a1=1 + a3=2 → 3；b/c/d 无 source=1 kid 隐藏），
    // loose l1=2、l4=0（l3 是 source3 被滤掉）；排序 a, l1, l4。
    let src1 = check_groups(
        &app,
        "sort=tables&source_id=1",
        2,
        &[("group", f.a), ("job", f.l1), ("job", f.l4)],
        4,
        1,
        2,
        stats,
    )
    .await;
    assert_eq!(group_kid_ids(group_item(&src1, f.a)), vec![f.a3, f.a1]);

    cleanup(st, path).await;
}

#[tokio::test]
async fn jobs_groups_cursor_errors_legacy_and_post_compat() {
    let (st, path) = new_state("jobs-groups-errors", false).await;
    let f = seed_group_fixture(&st).await;
    let app = api_router(&st);

    // 必须显式 pagination=cursor；GET 没有 legacy 模式。
    for uri in [
        "/api/jobs/groups",
        "/api/jobs/groups?limit=2",
        "/api/jobs/groups?pagination=foo",
        "/api/jobs/groups?pagination=",
    ] {
        expect_error(
            &app,
            uri,
            StatusCode::BAD_REQUEST,
            "invalid_pagination_mode",
            Some("pagination"),
        )
        .await;
    }

    let (s, p1) = get_json(&app, "/api/jobs/groups?pagination=cursor&limit=2").await;
    assert_eq!(s, StatusCode::OK, "{p1}");
    let c = p1["next_cursor"].as_str().unwrap().to_string();
    assert_eq!(
        group_entry_keys(p1["items"].as_array().unwrap()),
        key_list(&[("group", f.d), ("group", f.c)])
    );
    // limit 不参与指纹：同一 cursor 可改 limit 继续（2→3：下一页 b,a,l4）。
    let (s, p2) = get_json(
        &app,
        &format!(
            "/api/jobs/groups?pagination=cursor&limit=3&cursor={}",
            enc(&c)
        ),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{p2}");
    assert_eq!(
        group_entry_keys(p2["items"].as_array().unwrap()),
        key_list(&[("group", f.b), ("group", f.a), ("job", f.l4)])
    );
    assert_eq!(p2["total"], 8);

    // 任一影响结果/顺序的条件变化 → cursor_filter_mismatch（不沿用旧位置）。
    for uri in [
        format!(
            "/api/jobs/groups?pagination=cursor&keyword=Alpha&cursor={}",
            enc(&c)
        ),
        format!(
            "/api/jobs/groups?pagination=cursor&status=enabled&cursor={}",
            enc(&c)
        ),
        format!(
            "/api/jobs/groups?pagination=cursor&source_id=2&cursor={}",
            enc(&c)
        ),
        format!(
            "/api/jobs/groups?pagination=cursor&mode=slice&cursor={}",
            enc(&c)
        ),
        format!(
            "/api/jobs/groups?pagination=cursor&sort=name&cursor={}",
            enc(&c)
        ),
        format!(
            "/api/jobs/groups?pagination=cursor&sort=tables&cursor={}",
            enc(&c)
        ),
    ] {
        expect_error(
            &app,
            &uri,
            StatusCode::BAD_REQUEST,
            "cursor_filter_mismatch",
            Some("cursor"),
        )
        .await;
    }
    // 跨端点复用 cursor 同样拒绝（jobs cursor 是 endpoint=jobs/updated_at；groups cursor 是 endpoint=jobs-groups）。
    let (_, jp) = get_json(&app, "/api/jobs?pagination=cursor&limit=1").await;
    let jc = jp["next_cursor"].as_str().expect("jobs cursor").to_string();
    expect_error(
        &app,
        &format!("/api/jobs/groups?pagination=cursor&cursor={}", enc(&jc)),
        StatusCode::BAD_REQUEST,
        "cursor_filter_mismatch",
        Some("cursor"),
    )
    .await;
    expect_error(
        &app,
        &format!("/api/jobs?pagination=cursor&cursor={}", enc(&c)),
        StatusCode::BAD_REQUEST,
        "cursor_filter_mismatch",
        Some("cursor"),
    )
    .await;

    // 坏 cursor：坏 base64 / 坏 JSON / 错版本 / 错 endpoint / 错 sort/order / 错 key 形状。
    let fp_default = pagination::jobs_groups_fingerprint("", "all", None, "all", "default", "desc");
    let mk = |v: u8, endpoint: &str, sort: &str, order: &str, fp: &str, key: Vec<Scalar>| {
        pagination::encode_cursor(&CursorToken {
            v,
            endpoint: endpoint.into(),
            sort: sort.into(),
            order: order.into(),
            fp: fp.into(),
            key,
        })
    };
    let bad_json = base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        b"{not json",
    );
    let bad: Vec<String> = vec![
        "not base64!!".to_string(),
        bad_json,
        mk(
            2,
            "jobs-groups",
            "default",
            "desc",
            &fp_default,
            vec![Scalar::Int(0), Scalar::Int(4)],
        ),
        mk(
            1,
            "unknown",
            "default",
            "desc",
            &fp_default,
            vec![Scalar::Int(0), Scalar::Int(4)],
        ),
        mk(
            1,
            "jobs-groups",
            "updated_at",
            "desc",
            &fp_default,
            vec![Scalar::Int(0), Scalar::Int(4)],
        ),
        mk(
            1,
            "jobs-groups",
            "name",
            "desc",
            &fp_default,
            vec![Scalar::Int(0), Scalar::Str("x".into()), Scalar::Int(4)],
        ),
        mk(
            1,
            "jobs-groups",
            "default",
            "asc",
            &fp_default,
            vec![Scalar::Int(0), Scalar::Int(4)],
        ),
        mk(1, "jobs-groups", "default", "desc", &fp_default, vec![]),
        mk(
            1,
            "jobs-groups",
            "default",
            "desc",
            &fp_default,
            vec![
                Scalar::Int(0),
                Scalar::Int(1),
                Scalar::Int(2),
                Scalar::Int(3),
                Scalar::Int(4),
                Scalar::Int(5),
                Scalar::Int(6),
                Scalar::Int(7),
                Scalar::Int(8),
            ],
        ),
        mk(
            1,
            "jobs-groups",
            "default",
            "desc",
            &fp_default,
            vec![Scalar::Int(0)],
        ),
        mk(
            1,
            "jobs-groups",
            "default",
            "desc",
            &fp_default,
            vec![Scalar::Str("0".into()), Scalar::Int(4)],
        ),
        mk(
            1,
            "jobs-groups",
            "default",
            "desc",
            &fp_default,
            vec![Scalar::Int(2), Scalar::Int(4)],
        ),
        mk(
            1,
            "jobs-groups",
            "default",
            "desc",
            &fp_default,
            vec![Scalar::Int(0), Scalar::Str("x".into())],
        ),
    ];
    for token in bad {
        let uri = format!("/api/jobs/groups?pagination=cursor&cursor={}", enc(&token));
        expect_error(
            &app,
            &uri,
            StatusCode::BAD_REQUEST,
            "invalid_cursor",
            Some("cursor"),
        )
        .await;
    }
    // 排序与当前请求一致（sort=name / sort=tables）时，合法结构但 key 形状/类型非法 → invalid_cursor。
    let fp_name = pagination::jobs_groups_fingerprint("", "all", None, "all", "name", "asc");
    let fp_tables = pagination::jobs_groups_fingerprint("", "all", None, "all", "tables", "desc");
    let bad_key_cases = [
        (
            "sort=name",
            mk(
                1,
                "jobs-groups",
                "name",
                "asc",
                &fp_name,
                vec![Scalar::Int(0), Scalar::Int(4), Scalar::Int(1)],
            ),
        ),
        (
            "sort=name",
            mk(
                1,
                "jobs-groups",
                "name",
                "asc",
                &fp_name,
                vec![Scalar::Int(2), Scalar::Str("x".into()), Scalar::Int(1)],
            ),
        ),
        (
            "sort=tables",
            mk(
                1,
                "jobs-groups",
                "tables",
                "desc",
                &fp_tables,
                vec![
                    Scalar::Int(0),
                    Scalar::Int(-1),
                    Scalar::Str("x".into()),
                    Scalar::Int(1),
                ],
            ),
        ),
        (
            "sort=tables",
            mk(
                1,
                "jobs-groups",
                "tables",
                "desc",
                &fp_tables,
                vec![Scalar::Int(0), Scalar::Int(1), Scalar::Int(2)],
            ),
        ),
    ];
    for (sort_q, token) in bad_key_cases {
        let uri = format!(
            "/api/jobs/groups?pagination=cursor&{sort_q}&cursor={}",
            enc(&token)
        );
        expect_error(
            &app,
            &uri,
            StatusCode::BAD_REQUEST,
            "invalid_cursor",
            Some("cursor"),
        )
        .await;
    }

    // 参数白名单/错误码沿用 pagination 约定；order 不存在（严格未知参数）。
    for (q, code, field) in [
        ("limit=0", "invalid_limit", "limit"),
        ("limit=201", "invalid_limit", "limit"),
        ("limit=abc", "invalid_limit", "limit"),
        ("limit=", "invalid_limit", "limit"),
        ("status=bogus", "invalid_status", "status"),
        ("sort=bogus", "invalid_sort", "sort"),
        ("source_id=0", "invalid_source_id", "source_id"),
        ("source_id=-1", "invalid_source_id", "source_id"),
        ("source_id=abc", "invalid_source_id", "source_id"),
        ("mode=bogus", "invalid_mode", "mode"),
        ("order=desc", "unknown_parameter", "order"),
        ("page=1", "unknown_parameter", "page"),
        ("size=10", "unknown_parameter", "size"),
        ("q=Alpha", "unknown_parameter", "q"),
        ("limit=5&limit=6", "duplicate_parameter", "limit"),
    ] {
        let uri = format!("/api/jobs/groups?pagination=cursor&{q}");
        expect_error(&app, &uri, StatusCode::BAD_REQUEST, code, Some(field)).await;
    }
    let long_kw = "测".repeat(201);
    expect_error(
        &app,
        &format!(
            "/api/jobs/groups?pagination=cursor&keyword={}",
            enc(&long_kw)
        ),
        StatusCode::BAD_REQUEST,
        "invalid_keyword",
        Some("keyword"),
    )
    .await;
    // 空 keyword / status / sort / mode / source_id=all 等价于默认（不是错误）。
    let (s, _) = get_json(
        &app,
        "/api/jobs/groups?pagination=cursor&keyword=&status=&sort=&mode=&source_id=all",
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    // limit 允许 8/12/24（旧 URL size）与 1..200 任意值；200 合法、201 非法（上面已测）。
    for lim in ["8", "12", "24", "25", "50", "100", "200"] {
        let (s, body) = get_json(
            &app,
            &format!("/api/jobs/groups?pagination=cursor&limit={lim}"),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "limit={lim} body={body}");
        assert_eq!(body["limit"], lim.parse::<i64>().unwrap());
    }

    // 旧 `/api/jobs` 裸数组不变；旧扁平 cursor `/api/jobs?pagination=cursor` 也不变。
    let (s, legacy) = get_json(&app, "/api/jobs").await;
    assert_eq!(s, StatusCode::OK);
    let jobs = legacy.as_array().expect("legacy /api/jobs 仍为裸数组");
    assert_eq!(jobs.len(), 15);
    assert_eq!(jobs[0]["id"], f.l4, "legacy 仍 id DESC");
    assert_eq!(jobs[14]["id"], f.a);
    let (s, flat) = get_json(&app, "/api/jobs?pagination=cursor&limit=5").await;
    assert_eq!(s, StatusCode::OK, "{flat}");
    assert_eq!(flat["total"], 15);
    assert_eq!(flat["items"].as_array().unwrap().len(), 5);
    assert!(
        flat["items"][0].get("kind").is_none(),
        "旧扁平 cursor 接口不变"
    );

    // 同 path 的 POST 创建组仍可用（policy 中仍为 Admin；此处 AUTH=off）。
    let (s, created) = post_json(
        &app,
        "/api/jobs/groups",
        &format!(r#"{{"name":"post-group","ids":[{},{}]}}"#, f.l4, f.l3),
    )
    .await;
    assert_eq!(
        s,
        StatusCode::OK,
        "POST /api/jobs/groups 应仍可用：{created}"
    );
    assert_eq!(created["name"], "post-group");
    let new_group_id = created["id"].as_i64().unwrap();
    assert_eq!(created["parent_id"], Value::Null);
    let (s, after) = get_json(&app, "/api/jobs/groups?pagination=cursor&limit=1").await;
    assert_eq!(s, StatusCode::OK, "{after}");
    assert_eq!(after["items"][0]["kind"], "group");
    assert_eq!(after["items"][0]["job"]["id"], new_group_id);
    assert_eq!(
        group_kid_ids(&after["items"][0]),
        vec![f.l4, f.l3],
        "新建组的 kids 按 id DESC"
    );

    cleanup(st, path).await;
}

/* ===================== DORIS：view SQL 按连接 database 过滤 MvDatabaseName ===================== */

fn view_query_for_scope_test() -> ViewQuery {
    ViewQuery {
        from: "2026-03-15".into(),
        to_exclusive: "2026-03-16".into(),
        status: RunStatusFilter::All,
        keyword_lower: None,
        cursor: None,
        limit: 51,
    }
}

#[test]
fn mv_database_filter_only_applies_for_nonempty_database_and_escapes_literal() {
    // 连接 database 为空/None/纯空白 → 保留旧全局行为（不加 MvDatabaseName 过滤）。
    assert_eq!(runs::mv_database_filter(None), "");
    assert_eq!(runs::mv_database_filter(Some("")), "");
    assert_eq!(runs::mv_database_filter(Some("   ")), "");
    // 非空 → 精确等值过滤；字符串字面量转义：单引号翻倍、反斜杠转义（防注入/非法 SQL）。
    assert_eq!(
        runs::mv_database_filter(Some("qa_r4_db")),
        " AND MvDatabaseName = 'qa_r4_db'"
    );
    assert_eq!(
        runs::mv_database_filter(Some("  qa_r4_db  ")),
        " AND MvDatabaseName = 'qa_r4_db'",
        "连接 database 前后空白应忽略后再判定/使用"
    );
    assert_eq!(
        runs::mv_database_filter(Some(r"qa' OR 1=1 --\x")),
        r" AND MvDatabaseName = 'qa'' OR 1=1 --\\x'"
    );
    assert_eq!(
        runs::mv_database_filter(Some("a\nb\r\0c")),
        r" AND MvDatabaseName = 'a\nb\r\0c'"
    );
}

#[test]
fn cursor_view_sql_scopes_mv_database_without_changing_fingerprint_or_old_behavior() {
    let req = view_query_for_scope_test();
    let unscoped = runs::build_view_sql(&req, 51, None);
    assert!(
        !unscoped.contains("MvDatabaseName"),
        "None 时保持旧全局: {unscoped}"
    );
    let empty = runs::build_view_sql(&req, 51, Some(""));
    assert!(
        !empty.contains("MvDatabaseName"),
        "空 database 保持旧全局: {empty}"
    );
    let blank = runs::build_view_sql(&req, 51, Some("  "));
    assert!(
        !blank.contains("MvDatabaseName"),
        "空白 database 保持旧全局: {blank}"
    );

    let scoped = runs::build_view_sql(&req, 51, Some("qa_r4_db"));
    assert!(
        scoped.contains("AND MvDatabaseName = 'qa_r4_db'"),
        "cursor view SQL 必须按连接 database 过滤: {scoped}"
    );
    assert!(scoped.contains("FROM tasks('type'='mv')"));
    assert!(scoped.contains("CreateTime >= '2026-03-15 00:00:00'"));
    assert!(scoped.contains("CreateTime < '2026-03-16 00:00:00'"));
    let db_pos = scoped.find("MvDatabaseName").unwrap();
    let order_pos = scoped.find("ORDER BY").unwrap();
    assert!(
        db_pos < order_pos,
        "过滤必须在 ORDER BY/LIMIT 之前: {scoped}"
    );

    // database 也走 mysql_literal 转义。
    let escaped = runs::build_view_sql(&req, 51, Some(r"q'x\y"));
    assert!(
        escaped.contains(r"AND MvDatabaseName = 'q''x\\y'"),
        "database literal 必须转义: {escaped}"
    );

    // 与 status/keyword/cursor 过滤共存；cursor token/fingerprint 格式不变。
    let mut filtered = view_query_for_scope_test();
    filtered.status = RunStatusFilter::Fail;
    filtered.keyword_lower = Some("boom".into());
    filtered.cursor = Some(AllSortKey {
        started_at_key: "2026-03-15 12:00:00".into(),
        rank: 1,
        id: 7,
        name: "mv'x".into(),
        raw_task_id: "7".into(),
    });
    let both = runs::build_view_sql(&filtered, 51, Some("qa_r4_db"));
    assert!(both.contains("AND MvDatabaseName = 'qa_r4_db'"), "{both}");
    assert!(both.contains("AND Status IN ('FAILED')"), "{both}");
    assert!(
        both.contains("instr(lower(COALESCE(MvName,'')), 'boom') > 0"),
        "{both}"
    );
    // 过滤/排序改变时 fp 仍只由既有字段决定；database 不进入 fp（避免破坏 TS 金向量/旧 cursor）。
    let fp_a = pagination::runs_all_fingerprint(
        "2026-03-15",
        "2026-03-16",
        "all",
        "fail",
        "boom",
        "started_at",
        "desc",
    );
    assert_eq!(fp_a.len(), 16);
    assert_ne!(
        fp_a,
        pagination::runs_all_fingerprint(
            "2026-03-15",
            "2026-03-16",
            "all",
            "ok",
            "boom",
            "started_at",
            "desc"
        ),
        "fp 仍随过滤条件变化（database 不参与 fp）"
    );
}

#[test]
fn legacy_and_detail_view_sql_scope_mv_database_and_keep_legacy_shape() {
    // legacy view 查询：保留旧字段/旧闭区间（<= 'to 23:59:59'）与 since 覆盖下界语义。
    let unscoped = runs::legacy_view_inner_sql("2026-03-10", "2026-03-16", None);
    assert!(!unscoped.contains("MvDatabaseName"));
    assert!(unscoped.contains("CreateTime >= '2026-03-10 00:00:00'"));
    assert!(unscoped.contains("CreateTime <= '2026-03-16 23:59:59'"));
    assert!(unscoped.starts_with(
        "SELECT MvName, Status, DurationMs, CreateTime, FinishTime, ErrorMsg, TaskId FROM tasks('type'='mv')"
    ));
    let empty = runs::legacy_view_inner_sql("2026-03-10", "2026-03-16", Some(""));
    assert_eq!(
        empty, unscoped,
        "空 database 的 legacy view SQL 必须与旧行为逐字节一致"
    );
    let scoped = runs::legacy_view_inner_sql("2026-03-10", "2026-03-16", Some("qa_r4_db"));
    assert!(scoped.contains("CreateTime <= '2026-03-16 23:59:59' AND MvDatabaseName = 'qa_r4_db'"));
    assert!(scoped.contains("AND MvDatabaseName = 'qa_r4_db'"));
    let escaped = runs::legacy_view_inner_sql("2026-03-10", "2026-03-16", Some(r"q'x\y"));
    assert!(escaped.contains(r"AND MvDatabaseName = 'q''x\\y'"));

    // /api/runs/all/view/{id} 详情：保留旧投影；database 过滤在 LIMIT 之前。
    let detail_unscoped = runs::view_detail_sql(42, None);
    assert_eq!(
        detail_unscoped,
        "SELECT MvName, Status, DurationMs, CreateTime, FinishTime, ErrorMsg, TaskId \
         FROM tasks('type'='mv') WHERE TaskId = 42 LIMIT 1"
    );
    let detail_scoped = runs::view_detail_sql(42, Some("qa_r4_db"));
    assert!(
        detail_scoped.contains("WHERE TaskId = 42 AND MvDatabaseName = 'qa_r4_db' LIMIT 1"),
        "{detail_scoped}"
    );
    let detail_escaped = runs::view_detail_sql(42, Some(r"q'x\y"));
    assert!(detail_escaped.contains(r"AND MvDatabaseName = 'q''x\\y' LIMIT 1"));
    let detail_empty = runs::view_detail_sql(42, Some(""));
    assert_eq!(detail_empty, detail_unscoped);
}
