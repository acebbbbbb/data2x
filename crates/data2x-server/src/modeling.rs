//! dbt 建模台：ODS → DWD 的最小闭环。
//!
//! 分工是定死的：DATA2X 管连接、同步、调度，把 HANA/MySQL 的表搬进 Doris 的 ODS 层；
//! dbt 管 ODS → DWD 的建模（视图 / 增量表）。这个模块只做三件事：
//!
//! 1. 从同步任务生成 `models/sources.yml`（声明 ODS 表从哪来）；
//! 2. 增删改 `models/*.sql`；
//! 3. 跑 `dbt run`，把日志落在 `logs/build-<id>.log`。
//!
//! 不做的：解析 DAG、画血缘（那是 dbt docs 的事）、装 dbt（venv 是离线装好的）。
//!
//! 目录：默认 `<work_dir 的父目录>/dbt`（即 `data/dbt`），`DATA2X_DBT_DIR` 可覆盖。
//! dbt：默认 `<同上>/.dbtvenv/Scripts/dbt.exe`，`DATA2X_DBT_BIN` 可覆盖。

use crate::error::{ApiError, ApiResult};
use crate::meta::ConnCfg;
use crate::state::AppState;
use anyhow::Context;
use serde::Serialize;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// dbt 项目骨架。`profile` 必须和 profiles.yml 里的顶层键一致。
const PROJECT_YML: &str = "\
# 由 DATA2X 建模台自动生成；手改会被下一次「初始化」覆盖。
name: 'data2x_model'
version: '1.0.0'
config-version: 2
profile: 'data2x_model'

model-paths: [\"models\"]
target-path: \"target\"
log-path: \"logs\"
clean-targets: [\"target\", \"dbt_packages\"]

models:
  data2x_model:
    +materialized: view
";

/// 项目里会写出 Doris 的口令，别让它进任何仓库。
const GITIGNORE_TXT: &str = "\
target/
logs/
dbt_packages/
profiles.yml
";

/// 新建模型时的默认内容：保证「刚建出来就能构建」，不引用可能还没声明的 source。
const MODEL_TEMPLATE: &str = "\
-- 模型：{name}
-- 写好 SQL 后点「构建」= dbt run --select {name}
-- 引用 ODS 表：select * from {{ source('ods', 'VBAK') }}

select 1 as id
";

/// dbt 项目目录。
pub fn base_dir(st: &AppState) -> PathBuf {
    if let Ok(p) = std::env::var("DATA2X_DBT_DIR") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    // work_dir 默认是 data/runs，它的父目录就是 data
    let w = Path::new(&st.cfg.work_dir);
    match w.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.join("dbt"),
        _ => PathBuf::from("data/dbt"),
    }
}

/// dbt 可执行文件（在离线 venv 里）。
pub fn dbt_bin(st: &AppState) -> PathBuf {
    if let Ok(p) = std::env::var("DATA2X_DBT_BIN") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    let venv_root = match base_dir(st).parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("data"),
    };
    // 2026-12-15 起运行时目录带点号前缀（扫描器/打包默认忽略，见 .logic-map 规范）；
    // 已部署环境可能还是旧的 `dbtvenv`，保留回退，升级时不需要先搬目录。
    let venv = if venv_root.join(".dbtvenv").exists() {
        venv_root.join(".dbtvenv")
    } else {
        venv_root.join("dbtvenv")
    };
    #[cfg(windows)]
    let sub = "Scripts/dbt.exe";
    #[cfg(not(windows))]
    let sub = "bin/dbt";
    venv.join(sub)
}

/// 建目录 + 写 `dbt_project.yml`（已存在就不动，保住用户手改的内容）。
pub fn ensure_project(st: &AppState) -> anyhow::Result<PathBuf> {
    let dir = base_dir(st);
    std::fs::create_dir_all(dir.join("models"))
        .with_context(|| format!("建不了目录 {}", dir.join("models").display()))?;
    std::fs::create_dir_all(dir.join("logs"))
        .with_context(|| format!("建不了目录 {}", dir.join("logs").display()))?;
    let proj = dir.join("dbt_project.yml");
    if !proj.exists() {
        std::fs::write(&proj, PROJECT_YML).with_context(|| format!("写不了 {}", proj.display()))?;
    }
    let gi = dir.join(".gitignore");
    if !gi.exists() {
        std::fs::write(&gi, GITIGNORE_TXT).with_context(|| format!("写不了 {}", gi.display()))?;
    }
    Ok(dir)
}

/// YAML 单引号标量：内部单引号翻倍，换行压平。
fn yq(s: &str) -> String {
    let flat = s.replace(['\r', '\n'], " ");
    format!("'{}'", flat.replace('\'', "''"))
}

/// 写 `profiles.yml`。dbt 只认明文口令，所以这个文件是明文——已在 .gitignore 里。
pub fn write_profiles(dir: &Path, conn: &ConnCfg, schema: &str) -> anyhow::Result<PathBuf> {
    let host = conn.host.trim();
    let user = conn.username.trim();
    let pwd = conn.password.replace('\\', "\\\\").replace('"', "\\\"");
    let yaml = format!(
        "\
# 由 DATA2X 建模台自动生成，含明文口令，勿外传。
data2x_model:
  target: dev
  outputs:
    dev:
      type: doris
      host: {}
      port: {}
      username: {}
      password: \"{}\"
      schema: {}
      charset: utf8
",
        yq(host),
        conn.port,
        yq(user),
        pwd,
        yq(schema)
    );
    let p = dir.join("profiles.yml");
    std::fs::write(&p, yaml).with_context(|| format!("写不了 {}", p.display()))?;
    Ok(p)
}

/// 一个 dbt source 的声明：同一个 Doris 库（= dbt 里的 schema）下的若干张表。
///
/// 为什么要分组而不是只有一个 `ods`：Doris 的一个 FE 上可以有多个库（`warehouses` 放 SAP、
/// `CRMDATA` 放 CRM），dbt 里一个 source 只能指向**一个** database+schema。要在一个模型里
/// 同时用两个库的表，就必须声明两个 source，然后 `{{ source('ods','VBAK') }} join
/// {{ source('crm','sale_order_head') }}`——dbt 会各自渲染成 `库.表`，Doris 原生支持跨库 join。
pub struct Source {
    /// 模型里引用用的名字：`{{ source('<name>', '<表>') }}`
    pub name: String,
    pub desc: String,
    pub database: String,
    pub schema: String,
    pub tables: Vec<String>,
}

/// 根据库名给一个稳定、好认的 source 名。
/// `warehouses` → `ods`（SAP 侧沿用老名字，已有模型不用改）；其它库 → 库名小写。
pub fn source_name_of(db: &str) -> String {
    if db.eq_ignore_ascii_case("warehouses")
        || db.eq_ignore_ascii_case(crate::meta::DEFAULT_DORIS_DB)
    {
        "ods".to_string()
    } else {
        let mut s: String = db
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() {
                    c.to_ascii_lowercase()
                } else {
                    '_'
                }
            })
            .collect();
        while s.starts_with('_') {
            s.remove(0);
        }
        if s.is_empty() {
            "ods".to_string()
        } else {
            s
        }
    }
}

/// 生成 `models/sources.yml`，可以一次写多个 source。
pub fn render_sources_multi(srcs: &[Source]) -> String {
    let mut s = String::from("version: 2\n\nsources:\n");
    let mut any = false;
    for src in srcs {
        let mut tables: Vec<&String> = Vec::new();
        for t in &src.tables {
            let t = t.trim();
            if !t.is_empty() && !tables.iter().any(|x| x.as_str() == t) {
                tables.push(src.tables.iter().find(|x| x.trim() == t).unwrap());
            }
        }
        if tables.is_empty() {
            continue;
        }
        any = true;
        s.push_str(&format!("  - name: {}\n", yq(&src.name)));
        s.push_str(&format!("    description: {}\n", yq(&src.desc)));
        s.push_str(&format!("    database: {}\n", yq(&src.database)));
        s.push_str(&format!("    schema: {}\n", yq(&src.schema)));
        s.push_str("    tables:\n");
        for t in tables {
            s.push_str(&format!("      - name: {}\n", yq(t.trim())));
        }
    }
    if !any {
        s.push_str("  []\n");
    }
    s
}

// ---------------------------------------------------------------- 模型文件

#[derive(Debug, Clone, Serialize)]
pub struct ModelInfo {
    pub name: String,
    pub bytes: u64,
    /// 从 SQL 里 `materialized=` 抓的，抓不到就是空
    pub materialized: String,
    pub modified: String,
}

pub fn model_name_ok(n: &str) -> bool {
    !n.is_empty()
        && n.len() <= 64
        && !n.starts_with('_')
        && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn model_path(dir: &Path, name: &str) -> ApiResult<PathBuf> {
    if !model_name_ok(name) {
        return Err(ApiError::bad_request(format!(
            "模型名只能用字母、数字、下划线（且不以 _ 开头）：{name}"
        )));
    }
    Ok(dir.join("models").join(format!("{name}.sql")))
}

/// 从 SQL 文本里抓 `materialized='xxx'` / `materialized="xxx"`。
fn grab_materialized(sql: &str) -> String {
    for key in ["materialized=", "materialized ="] {
        if let Some(i) = sql.find(key) {
            let rest = &sql[i + key.len()..];
            let rest = rest.trim_start();
            let mut it = rest.chars();
            if let Some(q) = it.next() {
                if q == '\'' || q == '"' {
                    let body: String = it.take_while(|c| *c != q).collect();
                    return body;
                }
            }
        }
    }
    String::new()
}

pub fn list_models(dir: &Path) -> anyhow::Result<Vec<ModelInfo>> {
    let md = dir.join("models");
    let mut out = Vec::new();
    for e in std::fs::read_dir(&md).with_context(|| format!("读不了 {}", md.display()))? {
        let e = e?;
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("sql") {
            continue;
        }
        let Some(stem) = p.file_stem().and_then(|x| x.to_str()) else {
            continue;
        };
        let meta = e.metadata()?;
        let sql = std::fs::read_to_string(&p).unwrap_or_default();
        let modified = meta
            .modified()
            .ok()
            .map(|t| {
                let dt: chrono::DateTime<chrono::Local> = t.into();
                dt.format("%Y-%m-%dT%H:%M:%S").to_string()
            })
            .unwrap_or_default();
        out.push(ModelInfo {
            name: stem.to_string(),
            bytes: meta.len(),
            materialized: grab_materialized(&sql),
            modified,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

pub fn read_model(dir: &Path, name: &str) -> ApiResult<String> {
    let p = model_path(dir, name)?;
    std::fs::read_to_string(&p).map_err(|_| ApiError::not_found(format!("模型 {name} 不存在")))
}

pub fn write_model(dir: &Path, name: &str, sql: &str) -> ApiResult<PathBuf> {
    let p = model_path(dir, name)?;
    if sql.len() > 512 * 1024 {
        return Err(ApiError::bad_request(
            "模型 SQL 超过 512 KB，dbt 也不会更快",
        ));
    }
    std::fs::create_dir_all(dir.join("models")).map_err(ApiError::internal)?;
    std::fs::write(&p, sql).map_err(ApiError::internal)?;
    Ok(p)
}

/// 从 ODS 表的列生成模型骨架：实施只需要删掉不要的字段，不用手敲列清单。
/// 列太多（> 40）时给 `select *`，一列一行反而看不懂。
/// `source` 是 dbt source 名（SAP 库是 `ods`，其它库按库名，见 [`source_name_of`]）。
pub fn render_model_src(
    name: &str,
    table: &str,
    source: &str,
    cols: &[crate::meta::ColumnInfo],
) -> String {
    let mut s = String::new();
    s.push_str(&format!("-- 模型：{name}\n"));
    s.push_str(&format!(
        "-- 从 ODS 表 {table} 生成，删掉不要的字段后点「构建」\n"
    ));
    s.push_str("{{ config(materialized='view') }}\n\n");
    if cols.len() > 40 {
        s.push_str(&format!(
            "select *\nfrom {{{{ source('{}', '{}') }}}}\n",
            source, table
        ));
        return s;
    }
    s.push_str("select\n");
    let w = cols.iter().map(|c| c.name.len()).max().unwrap_or(0);
    for (i, c) in cols.iter().enumerate() {
        let comma = if i + 1 == cols.len() { "" } else { "," };
        s.push_str(&format!(
            "  {:<w$}{comma}\n",
            format!("`{}`", c.name),
            w = w + 2
        ));
    }
    s.push_str(&format!(
        "from {{{{ source('{}', '{}') }}}}\n",
        source, table
    ));
    s
}

pub fn create_model(dir: &Path, name: &str, sql: Option<&str>) -> ApiResult<PathBuf> {
    let p = model_path(dir, name)?;
    if p.exists() {
        return Err(ApiError::bad_request(format!("模型 {name} 已经存在")));
    }
    let body = match sql {
        Some(s) if !s.trim().is_empty() => s.to_string(),
        _ => MODEL_TEMPLATE.replace("{name}", name),
    };
    write_model(dir, name, &body)
}

pub fn delete_model(dir: &Path, name: &str) -> ApiResult<()> {
    let p = model_path(dir, name)?;
    if !p.exists() {
        return Err(ApiError::not_found(format!("模型 {name} 不存在")));
    }
    std::fs::remove_file(&p).map_err(ApiError::internal)?;
    Ok(())
}

// ---------------------------------------------------------------- 构建

#[derive(Debug, Clone, Serialize)]
pub struct Build {
    pub id: i64,
    /// run | test | compile | debug
    pub cmd: String,
    pub select: String,
    /// RUNNING | SUCCESS | FAILED
    pub status: String,
    pub started_at: String,
    pub finished_at: Option<String>,
    pub log_path: String,
    /// 日志尾部（读的时候现取，跑着的时候也能看）
    pub log: String,
}

fn registry() -> &'static Mutex<VecDeque<Build>> {
    static R: OnceLock<Mutex<VecDeque<Build>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn lock() -> std::sync::MutexGuard<'static, VecDeque<Build>> {
    registry().lock().unwrap_or_else(|e| e.into_inner())
}

fn tail(path: &Path, max: usize) -> String {
    let bytes = std::fs::read(path).unwrap_or_default();
    let text = String::from_utf8_lossy(&bytes).to_string();
    let n = text.chars().count();
    if n <= max {
        text
    } else {
        text.chars().skip(n - max).collect()
    }
}

fn with_log(mut b: Build) -> Build {
    b.log = tail(Path::new(&b.log_path), 6000);
    b
}

pub fn builds() -> Vec<Build> {
    lock().iter().cloned().map(with_log).collect()
}

pub fn get_build(id: i64) -> Option<Build> {
    lock().iter().find(|b| b.id == id).cloned().map(with_log)
}

pub fn running_build() -> Option<Build> {
    lock()
        .iter()
        .find(|b| b.status == "RUNNING")
        .cloned()
        .map(with_log)
}

pub fn build_ok(cmd: &str) -> bool {
    matches!(cmd, "run" | "test" | "compile" | "debug")
}

/// `--select` 只允许 dbt 选择器会用到的字符，避免手滑把整条命令搞坏。
fn select_ok(s: &str) -> bool {
    s.chars()
        .all(|c| c.is_ascii_alphanumeric() || " _-+*:@.^/".contains(c))
}

fn run_dbt(
    dir: &Path,
    bin: &Path,
    cmd: &str,
    select: &str,
    log_path: &Path,
) -> anyhow::Result<bool> {
    let mut args: Vec<String> = vec![
        cmd.to_string(),
        "--no-use-colors".into(),
        "--profiles-dir".into(),
        dir.display().to_string(),
        "--project-dir".into(),
        dir.display().to_string(),
    ];
    if !select.is_empty() {
        args.push("--select".into());
        args.push(select.to_string());
    }
    let out = std::fs::File::create(log_path)
        .with_context(|| format!("写不了日志 {}", log_path.display()))?;
    let err = out.try_clone()?;
    let mut c = std::process::Command::new(bin);
    c.args(&args)
        .env("DBT_PROFILES_DIR", dir)
        // 中文 Windows 上 Python 默认用 GBK 读文件，dbt 解析模型/yml 时会
        // UnicodeDecodeError: 'gbk' codec can't decode byte 0xb1。UTF-8 模式一次性解决。
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("LANG", "en_US.UTF-8")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::from(out))
        .stderr(std::process::Stdio::from(err));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：别弹黑框
    }
    let mut child = c
        .spawn()
        .with_context(|| format!("启动 {} 失败", bin.display()))?;
    let t0 = std::time::Instant::now();
    loop {
        if let Some(st) = child.try_wait()? {
            return Ok(st.success());
        }
        if t0.elapsed() > std::time::Duration::from_secs(1800) {
            let _ = child.kill();
            let _ = child.wait();
            anyhow::bail!("dbt 跑了 30 分钟还没结束，已终止");
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
    }
}

/// 起一次构建。同一时刻只允许一个：dbt 会在项目目录里写 target/ 和日志，并发跑会互相踩。
pub fn start_build(st: &AppState, cmd: &str, select: &str) -> ApiResult<Build> {
    if !build_ok(cmd) {
        return Err(ApiError::bad_request(format!(
            "不支持的构建命令 {cmd}（只允许 run / test / compile / debug）"
        )));
    }
    if !select_ok(select) {
        return Err(ApiError::bad_request(format!(
            "--select 里有非法字符：{select}"
        )));
    }
    let dir =
        ensure_project(st).map_err(|e| ApiError::internal(format!("dbt 项目目录不可用：{e:#}")))?;
    let bin = dbt_bin(st);
    if !bin.exists() {
        return Err(ApiError::bad_request(format!(
            "找不到 dbt：{}。装好离线 venv，或用 DATA2X_DBT_BIN 指一个",
            bin.display()
        )));
    }
    let mut g = lock();
    if let Some(b) = g.iter().find(|b| b.status == "RUNNING") {
        return Err(ApiError::new(
            axum::http::StatusCode::CONFLICT,
            format!(
                "上一次构建 #{} 还在跑（{} {}），等它结束再点",
                b.id, b.cmd, b.select
            ),
        ));
    }
    let id = g.iter().map(|b| b.id).max().unwrap_or(0) + 1;
    let log_path = dir.join("logs").join(format!("build-{id}.log"));
    // 进程重启后构建编号从 1 重新开始，日志文件会同名；先清空，
    // 否则新构建刚提交就会显示上一次（甚至几天前）的旧日志。
    if let Err(e) = std::fs::write(&log_path, b"") {
        tracing::warn!("清空构建日志 {} 失败：{e}", log_path.display());
    }
    let b = Build {
        id,
        cmd: cmd.to_string(),
        select: select.to_string(),
        status: "RUNNING".into(),
        started_at: crate::db::now(),
        finished_at: None,
        log_path: log_path.display().to_string(),
        log: String::new(),
    };
    g.push_front(b.clone());
    while g.len() > 50 {
        g.pop_back();
    }
    drop(g);

    let (cmd_s, select_s) = (cmd.to_string(), select.to_string());
    std::thread::spawn(move || {
        let res = run_dbt(&dir, &bin, &cmd_s, &select_s, &log_path);
        let (status, note) = match res {
            Ok(true) => ("SUCCESS", String::new()),
            Ok(false) => ("FAILED", String::new()),
            Err(e) => ("FAILED", format!("{e:#}")),
        };
        if !note.is_empty() {
            use std::io::Write;
            if let Ok(mut f) = std::fs::OpenOptions::new().append(true).open(&log_path) {
                let _ = writeln!(f, "\n[data2x] {note}");
            }
        }
        if status == "FAILED" {
            tracing::warn!("dbt {cmd_s} {select_s} 失败，日志 {}", log_path.display());
        }
        let mut g = lock();
        if let Some(x) = g.iter_mut().find(|x| x.id == id) {
            x.status = status.to_string();
            x.finished_at = Some(crate::db::now());
        }
    });
    Ok(with_log(b))
}

/// 「dbt 装好没有、项目在哪」——前端第一次进来先看这个。
#[derive(Debug, Serialize)]
pub struct Status {
    pub ready: bool,
    pub project: String,
    pub dbt: String,
    pub dbt_exists: bool,
    pub project_ready: bool,
    pub profiles: bool,
    pub sources: bool,
    pub models: Vec<ModelInfo>,
    pub running: Option<Build>,
}

pub fn status(st: &AppState) -> Status {
    let dir = base_dir(st);
    let bin = dbt_bin(st);
    let project_ready = dir.join("dbt_project.yml").exists();
    let profiles = dir.join("profiles.yml").exists();
    let sources = dir.join("models").join("sources.yml").exists();
    let models = if project_ready {
        list_models(&dir).unwrap_or_default()
    } else {
        Vec::new()
    };
    Status {
        ready: bin.exists() && project_ready && profiles,
        project: dir.display().to_string(),
        dbt: bin.display().to_string(),
        dbt_exists: bin.exists(),
        project_ready,
        profiles,
        sources,
        models,
        running: running_build(),
    }
}

/// 启动自举：全新部署或换了数据卷之后，建模台不该停在「未就绪」。
///
/// 缺什么补什么，补不齐只告警不报错（建模台不是同步主链路）：
/// - `dbt_project.yml` / `logs/` / `.gitignore`：`ensure_project` 建；
/// - `profiles.yml`：取第一条 Doris 连接写，输出库默认 `d2x_dwd`，
///   可用环境变量 `DATA2X_MODELING_SCHEMA` 覆盖；
/// - `models/sources.yml`：把现有同步任务的全部目标表按库分组写一份。
pub async fn bootstrap(st: &AppState) -> anyhow::Result<()> {
    use sqlx::Row;

    let dir = ensure_project(st)?;

    if !dir.join("profiles.yml").exists() {
        let row = sqlx::query("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
            .fetch_optional(&st.db)
            .await
            .context("查 Doris 连接")?;
        match row {
            Some(r) => {
                let id: i64 = r.get("id");
                let conn = crate::api::connections::load_cfg(&st.db, id)
                    .await
                    .map_err(|e| anyhow::anyhow!("读连接 #{id}：{e:?}"))?;
                let schema = std::env::var("DATA2X_MODELING_SCHEMA")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "d2x_dwd".to_string());
                write_profiles(&dir, &conn, &schema)?;
                tracing::info!("建模台自举：按 Doris 连接 #{id} 写 profiles.yml，输出库 {schema}");
            }
            None => tracing::warn!("建模台自举：还没有 Doris 连接，profiles.yml 先不写"),
        }
    }

    let sp = dir.join("models").join("sources.yml");
    if sp.exists() {
        return Ok(());
    }
    if let Err(e) = write_auto_sources(st, &dir, &sp).await {
        tracing::warn!("建模台自举：自动生成 sources.yml 失败（可在建模台里手动生成）：{e:#}");
    }
    Ok(())
}

/// 按现有同步任务的目标表生成 `models/sources.yml`（按目标库分组）。
async fn write_auto_sources(st: &AppState, dir: &Path, sp: &Path) -> anyhow::Result<()> {
    use sqlx::Row;
    {
        // target_db 在 job 上（一个任务一个目标库），job_table 只有目标表名。
        let rows = sqlx::query(
            "SELECT DISTINCT j.target_db, t.target_table FROM job_table t \
             JOIN job j ON j.id = t.job_id \
             WHERE j.target_db IS NOT NULL AND j.target_db <> '' \
             ORDER BY j.target_db, t.target_table",
        )
        .fetch_all(&st.db)
        .await
        .context("查同步任务的目标表")?;
        let mut by_db: std::collections::BTreeMap<String, Vec<String>> = Default::default();
        for r in rows {
            by_db
                .entry(r.get::<String, _>("target_db"))
                .or_default()
                .push(r.get::<String, _>("target_table"));
        }
        if by_db.is_empty() {
            tracing::info!("建模台自举：还没有同步任务的目标表，sources.yml 先不写");
        } else {
            let mut srcs: Vec<Source> = by_db
                .into_iter()
                .map(|(db, tables)| Source {
                    name: source_name_of(&db),
                    desc: format!("Doris {db} 库里的 ODS 表（DATA2X 自动生成）"),
                    database: db.clone(),
                    schema: db,
                    tables,
                })
                .collect();
            srcs.sort_by(|a, b| a.name.cmp(&b.name));
            let n_tables: usize = srcs.iter().map(|s| s.tables.len()).sum();
            std::fs::create_dir_all(dir.join("models")).context("建 models 目录")?;
            std::fs::write(sp, render_sources_multi(&srcs))
                .with_context(|| format!("写不了 {}", sp.display()))?;
            tracing::info!(
                "建模台自举：按同步任务写了 sources.yml，{} 个 source、{} 张表",
                srcs.len(),
                n_tables
            );
        }
    }
    Ok(())
}
