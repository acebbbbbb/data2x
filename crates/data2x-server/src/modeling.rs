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

/// P1-09：dbt 专用最小权限账号（只读/建模角色），与 Doris 同步主账号完全分开。
pub const ENV_DBT_USER: &str = "DATA2X_DBT_USER";
pub const ENV_DBT_PASSWORD: &str = "DATA2X_DBT_PASSWORD";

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
    crate::paths::dbt_dir(&st.cfg.work_dir)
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
    ensure_project_at(&dir)?;
    Ok(dir)
}

fn ensure_project_at(dir: &Path) -> anyhow::Result<()> {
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
    Ok(())
}

/// YAML 单引号标量：内部单引号翻倍，换行压平。
fn yq(s: &str) -> String {
    let flat = s.replace(['\r', '\n'], " ");
    format!("'{}'", flat.replace('\'', "''"))
}

/// YAML 双引号标量：转义反斜杠/引号/换行，口令按原样还原（含 `\`、`"`、`#`、`:` 等字符）。
fn yaml_dq(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\x{:02x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// 建模自举/建模台仅允许的进程角色（P1-09）：单体 `all` 或纯建模 `modeling`。
pub fn role_allows_modeling(role: &str) -> bool {
    matches!(
        role.trim().to_ascii_lowercase().as_str(),
        "all" | "modeling"
    )
}

/// HTTP 层「初始化建模台」的角色闸门：非 all/modeling 返回 403。
pub fn require_modeling_role(role: &str) -> ApiResult<()> {
    if role_allows_modeling(role) {
        Ok(())
    } else {
        Err(ApiError::new(
            axum::http::StatusCode::FORBIDDEN,
            format!(
                "当前进程角色为 `{role}`：建模台初始化仅允许在 all / modeling 角色进程执行（P1-09）；本进程不会创建或读取 profiles.yml"
            ),
        ))
    }
}

/// dbt 凭据来源（用于日志/状态展示，绝不记录口令）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DbtCredSource {
    /// `DATA2X_DBT_USER` + `DATA2X_DBT_PASSWORD`：推荐的 dbt 专用最小权限账号。
    Env,
    /// 回退：Doris 连接上显式配置的 `data_readonly=1` + `data_ro_username/data_ro_password` 只读账号。
    ConnectionReadOnly,
}

impl DbtCredSource {
    pub fn as_str(self) -> &'static str {
        match self {
            DbtCredSource::Env => "env",
            DbtCredSource::ConnectionReadOnly => "connection.data_ro_*",
        }
    }
}

/// dbt 写入 profiles.yml 的凭据（只可能是专用/只读账号，永远不是同步主账号）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DbtCreds {
    pub username: String,
    pub password: String,
    pub source: DbtCredSource,
}

/// 纯函数：决定 dbt 用哪个账号。优先级：
/// 1. `DATA2X_DBT_USER` + `DATA2X_DBT_PASSWORD`（两者必须同时给出，只给一个 → 报错，不偷偷回退）；
/// 2. 如果连接显式开启 `data_readonly=1` 且 `data_ro_username` / `data_ro_password` 都非空 → 用只读账号；
/// 3. 否则报错。**任何情况下都不回退到同步主账号 `conn.username/conn.password`。**
pub fn dbt_creds(
    env_user: Option<&str>,
    env_password: Option<&str>,
    data_readonly: bool,
    ro_username: Option<&str>,
    ro_password: Option<&str>,
) -> anyhow::Result<DbtCreds> {
    let eu = env_user.map(str::trim).filter(|s| !s.is_empty());
    let ep = env_password.filter(|s| !s.trim().is_empty());
    match (eu, ep) {
        (Some(u), Some(p)) => Ok(DbtCreds {
            username: u.to_string(),
            password: p.to_string(),
            source: DbtCredSource::Env,
        }),
        (Some(_), None) | (None, Some(_)) => anyhow::bail!(
            "环境变量 {ENV_DBT_USER} 与 {ENV_DBT_PASSWORD} 必须同时设置（当前只设置了其中一个）；不会回退到同步主账号"
        ),
        (None, None) => {
            let ru = ro_username.map(str::trim).filter(|s| !s.is_empty());
            let rp = ro_password.filter(|s| !s.trim().is_empty());
            match (data_readonly, ru, rp) {
                (true, Some(u), Some(p)) => Ok(DbtCreds {
                    username: u.to_string(),
                    password: p.to_string(),
                    source: DbtCredSource::ConnectionReadOnly,
                }),
                _ => anyhow::bail!(
                    "缺少 dbt 专用账号：请设置环境变量 {ENV_DBT_USER} 与 {ENV_DBT_PASSWORD}（应为只读/最小权限的 Doris 账号）；\
                     或在 Doris 连接上启用 data_readonly=1 并同时配置 data_ro_username 与 data_ro_password 后重试。\
                     出于 P1-09 约束，拒绝把同步主账号口令写入 profiles.yml"
                ),
            }
        }
    }
}

fn env_dbt_creds() -> (Option<String>, Option<String>) {
    (
        std::env::var(ENV_DBT_USER).ok(),
        std::env::var(ENV_DBT_PASSWORD).ok(),
    )
}

/// 读取连接上的只读账号字段并决定 dbt 凭据（`env_*` 显式传入，方便单测；生产传进程环境变量）。
async fn dbt_creds_for_conn_with_env(
    db: &sqlx::SqlitePool,
    conn_id: i64,
    env_user: Option<&str>,
    env_password: Option<&str>,
) -> anyhow::Result<DbtCreds> {
    use sqlx::Row;
    let row = sqlx::query(
        "SELECT data_readonly, data_ro_username, data_ro_password FROM conn WHERE id = ?",
    )
    .bind(conn_id)
    .fetch_optional(db)
    .await
    .with_context(|| format!("查连接 #{conn_id} 的只读账号字段"))?
    .ok_or_else(|| anyhow::anyhow!("连接 #{conn_id} 不存在"))?;
    let data_readonly: bool = row.try_get::<i64, _>("data_readonly").unwrap_or(0) != 0;
    let ro_username: Option<String> = row.try_get("data_ro_username").ok().flatten();
    let ro_password_enc: Option<String> = row.try_get("data_ro_password").ok().flatten();
    let ro_password: Option<String> = ro_password_enc
        .filter(|s| !s.is_empty())
        .map(|s| crate::crypto::decrypt(&s));
    dbt_creds(
        env_user,
        env_password,
        data_readonly,
        ro_username.as_deref(),
        ro_password.as_deref(),
    )
}

/// 渲染 `profiles.yml` 文本（纯函数）。
///
/// 账号/口令**只**取自 `creds`（dbt 专用或连接只读账号）；`conn.username/conn.password`
/// 是同步主账号，这里完全忽略，确保主账号口令永远不落进 profiles.yml。
pub fn render_profiles(conn: &ConnCfg, schema: &str, creds: &DbtCreds) -> String {
    let host = conn.host.trim();
    let user = creds.username.trim();
    format!(
        "\
# 由 DATA2X 建模台自动生成（P1-09）：只含 dbt 专用账号（来源：{}），不含同步主账号口令；勿外传。
# 文件权限已收紧（POSIX 0600 / Windows 仅当前用户与 SYSTEM）。
data2x_model:
  target: dev
  outputs:
    dev:
      type: doris
      host: {}
      port: {}
      username: {}
      password: {}
      schema: {}
      charset: utf8
",
        creds.source.as_str(),
        yq(host),
        conn.port,
        yq(user),
        yaml_dq(&creds.password),
        yq(schema)
    )
}

/// Windows 没有 POSIX 0600：去掉继承的 ACL，只保留当前用户与 SYSTEM。
#[cfg(windows)]
fn tighten_windows_acl(path: &Path) -> anyhow::Result<()> {
    let user = std::process::Command::new("whoami")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            anyhow::anyhow!("无法获取当前 Windows 用户（whoami），不能收紧 profiles ACL")
        })?;
    let out = std::process::Command::new("icacls")
        .arg(path)
        .arg("/inheritance:r")
        .arg("/grant:r")
        .arg(format!("{user}:F"))
        .arg("SYSTEM:F")
        .output()
        .map_err(|e| anyhow::anyhow!("无法运行 icacls 收紧 profiles ACL：{e}"))?;
    if !out.status.success() {
        anyhow::bail!(
            "icacls 收紧 profiles ACL 失败：{} {}",
            String::from_utf8_lossy(&out.stdout).trim(),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

/// 删除临时文件；短暂重试（句柄刚释放 / 杀软扫描 / 过滤驱动拦截可能只是瞬态），
/// 仍失败则返回带路径与系统原因的 anyhow 错误（不包含文件内容）。
fn remove_tmp_file_retry(tmp: &Path) -> anyhow::Result<()> {
    const ATTEMPTS: u32 = 3;
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 1..=ATTEMPTS {
        match std::fs::remove_file(tmp) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < ATTEMPTS {
                    std::thread::sleep(std::time::Duration::from_millis(25 * u64::from(attempt)));
                }
            }
        }
    }
    let last = last_err.expect("至少应有一次 remove_file 失败记录");
    Err(anyhow::anyhow!(
        "临时文件清理失败（已重试 {ATTEMPTS} 次），请手工删除: {}（{last}）",
        tmp.display()
    ))
}

/// 写入/原子替换失败后的统一收尾：清理临时文件。
///
/// 清理失败不得静默吞掉：记录路径到 warn 日志（不打印文件内容），并把清理失败作为
/// 上下文并入返回给调用方的错误，调用方能明确知道磁盘上可能残留含口令的临时副本。
fn fail_with_tmp_cleanup(tmp: &Path, cause: anyhow::Error) -> anyhow::Error {
    match remove_tmp_file_retry(tmp) {
        Ok(()) => cause,
        Err(cleanup_err) => {
            tracing::warn!(
                path = %tmp.display(),
                error = %cleanup_err,
                "敏感文件写入失败后临时文件清理也失败，磁盘上可能残留含口令的临时副本，请手工删除"
            );
            cause.context(format!("{cleanup_err:#}"))
        }
    }
}

/// 把敏感文件以「临时文件 + 收紧权限 + fsync + 原子 rename」写入：
/// - POSIX：临时文件以 0600 创建（再显式 chmod 0600），目标文件永远不会以宽权限出现；
/// - Windows：先建空临时文件 → `icacls` 去掉继承 ACL、只留当前用户+SYSTEM → 再写内容；
/// - 写/收紧权限/rename 任一步失败都会清理临时文件，不留下半成品或 `profiles.yml` 旧/新混合态。
pub fn write_private_atomic(path: &Path, content: &str) -> anyhow::Result<()> {
    use std::io::Write;
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| anyhow::anyhow!("目标路径没有父目录：{}", path.display()))?;
    std::fs::create_dir_all(dir).with_context(|| format!("建不了目录 {}", dir.display()))?;
    let tmp = dir.join(format!(
        ".profiles.yml.tmp-{}-{:016x}",
        std::process::id(),
        rand::random::<u64>()
    ));
    let mut f = {
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        o.open(&tmp)
            .with_context(|| format!("创建临时文件失败 {}", tmp.display()))?
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // 忽略 umask 差异，创建后立刻显式 0600（内容还没写）。
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))
            .with_context(|| format!("设置临时文件权限失败 {}", tmp.display()))?;
    }
    let written: anyhow::Result<()> = (|| {
        // Windows：内容落盘前先收紧 ACL，避免「有内容但权限还宽」的窗口。
        #[cfg(windows)]
        tighten_windows_acl(&tmp)?;
        f.write_all(content.as_bytes())
            .with_context(|| format!("写临时文件失败 {}", tmp.display()))?;
        f.sync_all()
            .with_context(|| format!("刷盘临时文件失败 {}", tmp.display()))?;
        Ok(())
    })();
    // Windows 上文件句柄未关闭时不能 rename。
    drop(f);
    let replaced = written.and_then(|_| {
        std::fs::rename(&tmp, path).with_context(|| format!("原子替换 {} 失败", path.display()))
    });
    if let Err(e) = replaced {
        // BE-11：清理失败不能 `let _ =` 吞掉——warn 路径并把清理失败并入返回错误。
        return Err(fail_with_tmp_cleanup(&tmp, e));
    }
    #[cfg(unix)]
    {
        // 目录 fsync：让 rename 元数据落盘；不支持时忽略（部分文件系统/容器返回 EINVAL）。
        if let Ok(d) = std::fs::File::open(dir) {
            let _ = d.sync_all();
        }
    }
    Ok(())
}

/// 写 `profiles.yml`。dbt 只认明文口令，所以该文件含 dbt 专用账号明文——
/// 已在 .gitignore 里，且通过 0600 / Windows ACL + 原子 rename 写入（P1-09）。
pub fn write_profiles(
    dir: &Path,
    conn: &ConnCfg,
    schema: &str,
    creds: &DbtCreds,
) -> anyhow::Result<PathBuf> {
    let yaml = render_profiles(conn, schema, creds);
    let p = dir.join("profiles.yml");
    write_private_atomic(&p, &yaml)?;
    Ok(p)
}

/// 旧版（P1-09 之前）profiles.yml 是否把同步主账号口令写了进去（只读该自动生成文件，用于自举时发现并重写）。
fn legacy_profile_has_master_password(dir: &Path, conn: &ConnCfg) -> bool {
    if conn.password.is_empty() {
        return false;
    }
    match std::fs::read_to_string(dir.join("profiles.yml")) {
        Ok(t) => t.contains(&conn.password),
        Err(_) => false,
    }
}

fn modeling_schema(schema_override: Option<&str>) -> String {
    schema_override
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::env::var("DATA2X_MODELING_SCHEMA")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "d2x_dwd".to_string())
}

/// 为某个 Doris 连接写 profiles.yml：**只查 host/port，不读取/不解密同步主账号**；
/// 账号使用 `dbt_creds_for_conn_with_env` 决定的 dbt 专用/只读凭据。
async fn write_profile_for_conn_with_env(
    db: &sqlx::SqlitePool,
    conn_id: i64,
    dir: &Path,
    schema_override: Option<&str>,
    env_user: Option<&str>,
    env_password: Option<&str>,
) -> anyhow::Result<(PathBuf, DbtCreds, String)> {
    use sqlx::Row;
    let creds = dbt_creds_for_conn_with_env(db, conn_id, env_user, env_password).await?;
    let row = sqlx::query("SELECT host, port FROM conn WHERE id = ?")
        .bind(conn_id)
        .fetch_optional(db)
        .await
        .with_context(|| format!("查连接 #{conn_id} 的地址"))?
        .ok_or_else(|| anyhow::anyhow!("连接 #{conn_id} 不存在"))?;
    let host: String = row.try_get("host").context("连接 host 字段")?;
    let port: i64 = row.try_get("port").context("连接 port 字段")?;
    // 仅把地址交给渲染器；凭据字段留空，主账号口令从一开始就不参与。
    let endpoint = ConnCfg {
        kind: "doris".to_string(),
        host,
        port: port.clamp(1, 65535) as u16,
        database: None,
        username: String::new(),
        password: String::new(),
        options: None,
        doris_scheme: None,
        doris_tls_verify: None,
        doris_be_hosts: None,
        doris_ca_pem: None,
    };
    let schema = modeling_schema(schema_override);
    let p = write_profiles(dir, &endpoint, &schema, &creds)?;
    Ok((p, creds, schema))
}

/// 生产入口：读进程环境变量后转调 `write_profile_for_conn_with_env`。
pub(crate) async fn write_profile_for_conn(
    db: &sqlx::SqlitePool,
    conn_id: i64,
    dir: &Path,
    schema_override: Option<&str>,
) -> anyhow::Result<(PathBuf, DbtCreds, String)> {
    let (eu, ep) = env_dbt_creds();
    write_profile_for_conn_with_env(
        db,
        conn_id,
        dir,
        schema_override,
        eu.as_deref(),
        ep.as_deref(),
    )
    .await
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
    /// P1-09：当前进程角色是否允许启用建模台（仅 all / modeling 为 true）。
    pub role_allowed: bool,
    /// 非建模角色时的说明（不暴露任何路径/文件读取结果）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

pub fn status(st: &AppState) -> Status {
    status_in(&st.cfg.role, &base_dir(st), &dbt_bin(st))
}

fn status_in(role: &str, dir: &Path, bin: &Path) -> Status {
    // P1-09：非建模角色不读取任何 profiles/项目文件，直接返回未启用。
    if !role_allows_modeling(role) {
        return Status {
            ready: false,
            project: String::new(),
            dbt: String::new(),
            dbt_exists: false,
            project_ready: false,
            profiles: false,
            sources: false,
            models: Vec::new(),
            running: None,
            role_allowed: false,
            note: Some(format!(
                "当前进程角色为 `{role}`：建模台仅在 all / modeling 角色启用（P1-09）；本进程不创建、不读取 profiles.yml"
            )),
        };
    }
    let project_ready = dir.join("dbt_project.yml").exists();
    let profiles = dir.join("profiles.yml").exists();
    let sources = dir.join("models").join("sources.yml").exists();
    let models = if project_ready {
        list_models(dir).unwrap_or_default()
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
        role_allowed: true,
        note: None,
    }
}

/// 启动自举：全新部署或换了数据卷之后，建模台不该停在「未就绪」。
///
/// 缺什么补什么，补不齐只告警不报错（建模台不是同步主链路）：
/// - `dbt_project.yml` / `logs/` / `.gitignore`：`ensure_project` 建；
/// - `profiles.yml`：取第一条 Doris 连接写，输出库默认 `d2x_dwd`，
///   可用环境变量 `DATA2X_MODELING_SCHEMA` 覆盖；账号只来自 `DATA2X_DBT_USER` /
///   `DATA2X_DBT_PASSWORD`（或连接的 `data_readonly=1` + `data_ro_*`），**绝不写同步主账号**；
/// - `models/sources.yml`：把现有同步任务的全部目标表按库分组写一份。
///
/// P1-09：只有 `all` / `modeling` 角色才会执行自举；其它角色直接跳过（不建目录、不读 profile）。
pub async fn bootstrap(st: &AppState) -> anyhow::Result<()> {
    let dir = base_dir(st);
    bootstrap_in_dir(&st.cfg.role, &st.db, &dir).await
}

/// 读进程环境变量后转调 `bootstrap_in_dir_with_env`。
pub(crate) async fn bootstrap_in_dir(
    role: &str,
    db: &sqlx::SqlitePool,
    dir: &Path,
) -> anyhow::Result<()> {
    let (eu, ep) = env_dbt_creds();
    bootstrap_in_dir_with_env(role, db, dir, eu.as_deref(), ep.as_deref()).await
}

/// 可单测的自举核心（凭据显式传入，不依赖进程环境变量）：
/// - 非 `all`/`modeling` 角色：不创建目录、不查 DB、不读取/创建任何 profile 文件；
/// - 已有 profiles.yml：仅在建模角色下读这一个文件，若检测到旧版写入的主账号口令，
///   用 dbt 专用账号原子重写（重写失败则返回错误让启动日志醒目告警）；
/// - 缺 profiles.yml：按 dbt 专用账号写；缺凭据/写失败 → 返回错误（不留半成品）。
pub(crate) async fn bootstrap_in_dir_with_env(
    role: &str,
    db: &sqlx::SqlitePool,
    dir: &Path,
    env_user: Option<&str>,
    env_password: Option<&str>,
) -> anyhow::Result<()> {
    use sqlx::Row;

    if !role_allows_modeling(role) {
        tracing::info!(
            role = %role,
            "建模台自举跳过：当前进程角色非 all/modeling（P1-09：不创建、不读取 profiles.yml）"
        );
        return Ok(());
    }

    ensure_project_at(dir)?;
    let mut profile_err: Option<anyhow::Error> = None;
    let profile_path = dir.join("profiles.yml");

    if !profile_path.exists() {
        let row = sqlx::query("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
            .fetch_optional(db)
            .await
            .context("查 Doris 连接")?;
        match row {
            Some(r) => {
                let id: i64 = r.get("id");
                match write_profile_for_conn_with_env(db, id, dir, None, env_user, env_password)
                    .await
                {
                    Ok((_, creds, schema)) => {
                        if creds.source == DbtCredSource::ConnectionReadOnly {
                            tracing::warn!(
                                "建模台自举：未设置 {ENV_DBT_USER}/{ENV_DBT_PASSWORD}，回退使用连接 #{id} 的只读账号 `{}`（data_readonly=1 + data_ro_*）；建议配置独立的 dbt 专用账号",
                                creds.username
                            );
                        }
                        tracing::info!(
                            "建模台自举：按 Doris 连接 #{id} 写 profiles.yml，dbt 账号 `{}`（来源 {}），输出库 {schema}",
                            creds.username,
                            creds.source.as_str()
                        );
                    }
                    Err(e) => {
                        tracing::warn!("建模台自举：未写 profiles.yml：{e:#}");
                        profile_err = Some(e);
                    }
                }
            }
            None => tracing::warn!("建模台自举：还没有 Doris 连接，profiles.yml 先不写"),
        }
    } else {
        // 已有 profiles.yml：仅建模角色进程读取这个自动生成的配置文件，检查是否遗留了主账号口令。
        // 注意：只在发现疑似旧格式时才解密主账号口令做比对。
        if let Ok(Some(r)) =
            sqlx::query("SELECT id FROM conn WHERE kind = 'doris' ORDER BY id LIMIT 1")
                .fetch_optional(db)
                .await
        {
            let id: i64 = r.get("id");
            if let Ok(conn) = crate::api::connections::load_cfg(db, id).await {
                if legacy_profile_has_master_password(dir, &conn) {
                    match write_profile_for_conn_with_env(db, id, dir, None, env_user, env_password)
                        .await
                    {
                        Ok((_, creds, schema)) => tracing::warn!(
                            "建模台自举：检测到旧版 profiles.yml 含同步主账号口令，已改用 dbt 专用账号 `{}`（来源 {}）原子重写（输出库 {schema}）；建议轮换原同步主账号口令",
                            creds.username,
                            creds.source.as_str()
                        ),
                        Err(e) => {
                            tracing::warn!(
                                "建模台自举：profiles.yml 仍含同步主账号口令，未能用 dbt 专用账号重写：{e:#}；请设置 {ENV_DBT_USER}/{ENV_DBT_PASSWORD}（或 data_readonly=1 + data_ro_*）后重启，并轮换该主账号口令"
                            );
                            profile_err = Some(e.context(
                                "旧版 profiles.yml 仍含同步主账号口令，未能用 dbt 专用账号重写",
                            ));
                        }
                    }
                }
            }
        }
    }

    let sp = dir.join("models").join("sources.yml");
    if sp.exists() {
        return match profile_err {
            Some(e) => Err(e),
            None => Ok(()),
        };
    }
    if let Err(e) = write_auto_sources(db, dir, &sp).await {
        tracing::warn!("建模台自举：自动生成 sources.yml 失败（可在建模台里手动生成）：{e:#}");
    }
    match profile_err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

/// 按现有同步任务的目标表生成 `models/sources.yml`（按目标库分组）。
async fn write_auto_sources(db: &sqlx::SqlitePool, dir: &Path, sp: &Path) -> anyhow::Result<()> {
    use sqlx::Row;
    {
        // target_db 在 job 上（一个任务一个目标库），job_table 只有目标表名。
        let rows = sqlx::query(
            "SELECT DISTINCT j.target_db, t.target_table FROM job_table t \
             JOIN job j ON j.id = t.job_id \
             WHERE j.target_db IS NOT NULL AND j.target_db <> '' \
             ORDER BY j.target_db, t.target_table",
        )
        .fetch_all(db)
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

#[cfg(test)]
mod tests {
    use super::*;

    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    fn tmp_root(tag: &str) -> PathBuf {
        let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "data2x-modeling-{tag}-{}-{n}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp root");
        dir
    }

    async fn make_db(root: &Path) -> sqlx::SqlitePool {
        let db_path = root.join("modeling-test.db");
        let p = db_path.display().to_string();
        let pool = crate::db::open(&p).await.expect("open sqlite");
        let _ = crate::crypto::init(&p);
        pool
    }

    fn master_conn() -> ConnCfg {
        ConnCfg {
            kind: "doris".into(),
            host: "doris-fe.internal".into(),
            port: 9030,
            database: Some("ods".into()),
            username: "sync_master".into(),
            password: "Master-Super-Secret-XYZ".into(),
            options: None,
            doris_scheme: None,
            doris_tls_verify: None,
            doris_be_hosts: None,
            doris_ca_pem: None,
        }
    }

    /// 插入一条 Doris 连接，主账号口令加密存储（与生产一致）。
    async fn insert_doris(
        pool: &sqlx::SqlitePool,
        name: &str,
        data_readonly: i64,
        ro: Option<(&str, &str)>,
    ) -> i64 {
        let now = crate::db::now();
        let master_enc = crate::crypto::encrypt("Master-Super-Secret-XYZ").expect("encrypt master");
        let (ro_user, ro_pass) = match ro {
            Some((u, p)) => (
                Some(u.to_string()),
                Some(crate::crypto::encrypt(p).expect("encrypt ro")),
            ),
            None => (None, None),
        };
        let res = sqlx::query(
            "INSERT INTO conn (name, kind, host, port, database, username, password, created_at, updated_at, \
             data_readonly, data_ro_username, data_ro_password) VALUES (?, 'doris', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(name)
        .bind("doris-fe.internal")
        .bind(9030i64)
        .bind("ods")
        .bind("sync_master")
        .bind(&master_enc)
        .bind(&now)
        .bind(&now)
        .bind(data_readonly)
        .bind(ro_user)
        .bind(ro_pass)
        .execute(pool)
        .await
        .expect("insert conn");
        res.last_insert_rowid()
    }

    fn tmp_leftovers(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|n| n.starts_with(".profiles.yml.tmp-"))
                    .collect()
            })
            .unwrap_or_default()
    }

    #[cfg(unix)]
    fn assert_private_profile(p: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(p)
            .expect("stat profiles.yml")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "profiles.yml 必须是 0600，实际 {mode:o}");
    }

    #[cfg(windows)]
    fn windows_acl_sids(p: &Path) -> Vec<String> {
        let escaped = p.display().to_string().replace('\'', "''");
        let script = format!(
            "$acl = Get-Acl -LiteralPath '{escaped}'; $acl.Access | ForEach-Object {{ $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }}"
        );
        // 优先 pwsh（PowerShell 7）：部分受限环境下 Windows PowerShell 5.1 无法自动加载
        // Microsoft.PowerShell.Security 模块，Get-Acl 会「退出码 0 + 空 stdout」，不能只看退出码。
        let mut diag = String::new();
        for exe in ["pwsh", "powershell"] {
            let out = match std::process::Command::new(exe)
                .args(["-NoProfile", "-NonInteractive", "-Command", &script])
                .output()
            {
                Ok(o) => o,
                Err(e) => {
                    diag.push_str(&format!("{exe}: spawn error {e}; "));
                    continue;
                }
            };
            let sids: Vec<String> = String::from_utf8_lossy(&out.stdout)
                .lines()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if out.status.success() && !sids.is_empty() {
                return sids;
            }
            diag.push_str(&format!(
                "{exe}: exit={:?} stdout={:?} stderr={:?}; ",
                out.status.code(),
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            ));
        }
        panic!(
            "无法读取 {} 的 ACL SID（pwsh/powershell 均失败）: {diag}",
            p.display()
        );
    }

    #[cfg(windows)]
    fn assert_private_profile(p: &Path) {
        let sids = windows_acl_sids(p);
        assert!(
            !sids.iter().any(|s| s == "S-1-1-0"),
            "Everyone 不应有权限: {sids:?}"
        );
        assert!(
            !sids.iter().any(|s| s == "S-1-5-32-545"),
            "BUILTIN\\Users 不应有权限: {sids:?}"
        );
        assert!(
            !sids.iter().any(|s| s == "S-1-5-11"),
            "Authenticated Users 不应有权限: {sids:?}"
        );
        assert!(
            sids.iter().any(|s| s == "S-1-5-18"),
            "SYSTEM 应保留: {sids:?}"
        );
        assert!(
            sids.iter().any(|s| s.starts_with("S-1-5-21-")),
            "当前用户应保留: {sids:?}"
        );
    }

    #[test]
    fn role_guard_only_all_and_modeling() {
        for ok in ["all", "ALL", " all ", "modeling", "Modeling"] {
            assert!(role_allows_modeling(ok), "{ok:?} 应允许建模");
            assert!(require_modeling_role(ok).is_ok(), "{ok:?} 应允许初始化");
        }
        for bad in [
            "control",
            "executor",
            "notify",
            "dataapi",
            "admin",
            "",
            "all,modeling",
            "modeling2",
        ] {
            assert!(!role_allows_modeling(bad), "{bad:?} 不应允许建模");
            let e = require_modeling_role(bad).expect_err("非建模角色必须被拒绝");
            assert_eq!(e.status, axum::http::StatusCode::FORBIDDEN, "{bad:?}");
            assert!(e.message.contains("P1-09"), "message: {}", e.message);
            assert!(
                e.message.contains("all / modeling"),
                "message: {}",
                e.message
            );
        }
    }

    #[test]
    fn dbt_creds_priority_and_never_falls_back_to_master() {
        // env 成对 → 优先使用，即使连接也有只读凭据。
        let c = dbt_creds(Some(" u "), Some("p w"), true, Some("ro"), Some("rop")).unwrap();
        assert_eq!(c.username, "u");
        assert_eq!(c.password, "p w");
        assert_eq!(c.source, DbtCredSource::Env);
        assert_eq!(c.source.as_str(), "env");

        // 只配一个 env → 报错，不偷偷回退到只读账号。
        let e = dbt_creds(Some("u"), None, true, Some("ro"), Some("rop")).unwrap_err();
        assert!(format!("{e:#}").contains("必须同时设置"), "{e:#}");
        let e = dbt_creds(None, Some("p"), true, Some("ro"), Some("rop")).unwrap_err();
        assert!(format!("{e:#}").contains("必须同时设置"), "{e:#}");

        // 未配置 env：只有 data_readonly=1 且两个只读字段都非空才回退。
        let c = dbt_creds(None, None, true, Some("ro"), Some("rop")).unwrap();
        assert_eq!(c.username, "ro");
        assert_eq!(c.password, "rop");
        assert_eq!(c.source, DbtCredSource::ConnectionReadOnly);

        for (ro_flag, u, p) in [
            (false, Some("ro"), Some("rop")),
            (true, Some("ro"), None),
            (true, None, Some("rop")),
            (true, Some("  "), Some("rop")),
            (true, Some("ro"), Some("   ")),
            (true, None, None),
        ] {
            let e = dbt_creds(None, None, ro_flag, u, p).expect_err("缺有效专用凭据必须报错");
            let msg = format!("{e:#}");
            assert!(msg.contains("DATA2X_DBT_USER"), "{msg}");
            assert!(
                msg.contains("拒绝把同步主账号口令写入 profiles.yml"),
                "{msg}"
            );
        }
    }

    #[test]
    fn render_profiles_contains_only_dbt_creds_not_master() {
        let conn = master_conn();
        let creds = DbtCreds {
            username: "dbt_modeler".into(),
            password: "Dbt-P@ss'\"\\#:word".into(),
            source: DbtCredSource::Env,
        };
        let yaml = render_profiles(&conn, "d2x_dwd", &creds);
        assert!(yaml.contains("type: doris"));
        assert!(yaml.contains("host: 'doris-fe.internal'"));
        assert!(yaml.contains("port: 9030"));
        assert!(yaml.contains("schema: 'd2x_dwd'"));
        assert!(yaml.contains("username: 'dbt_modeler'"));
        assert!(yaml.contains("charset: utf8"));
        assert!(yaml.contains("P1-09"));
        // 同步主账号的用户名/口令绝不出现在 profiles.yml 里，也不出现密文前缀。
        assert!(!yaml.contains("sync_master"), "{yaml}");
        assert!(!yaml.contains("Master-Super-Secret-XYZ"), "{yaml}");
        assert!(!yaml.contains("enc:v1:"), "{yaml}");
        // 口令按 YAML 双引号标量转义：可被 JSON 解析器原样还原（含引号/反斜杠/#/:）。
        let line = yaml
            .lines()
            .find(|l| l.trim_start().starts_with("password:"))
            .expect("password 行");
        let quoted = line.trim_start().trim_start_matches("password:").trim();
        let restored: String = serde_json::from_str(quoted).expect("password 应为合法双引号标量");
        assert_eq!(restored, "Dbt-P@ss'\"\\#:word");
    }

    #[test]
    fn write_profiles_0600_atomic_and_failure_cleans_tmp() {
        let root = tmp_root("profiles");
        let dir = root.join("dbt");
        std::fs::create_dir_all(&dir).unwrap();
        let conn = master_conn();
        let creds = DbtCreds {
            username: "dbt_modeler".into(),
            password: "Dbt-P@ss'\"\\#:word".into(),
            source: DbtCredSource::Env,
        };
        let yaml = render_profiles(&conn, "d2x_dwd", &creds);
        let p = write_profiles(&dir, &conn, "d2x_dwd", &creds).expect("write profiles");
        assert_eq!(p, dir.join("profiles.yml"));
        assert_eq!(std::fs::read_to_string(&p).unwrap(), yaml);
        assert_private_profile(&p);
        assert!(
            tmp_leftovers(&dir).is_empty(),
            "不应残留临时文件: {:?}",
            tmp_leftovers(&dir)
        );

        // 覆盖写：换口令/输出库后内容整体替换，权限仍 0600，无残留。
        let creds2 = DbtCreds {
            username: "dbt_modeler".into(),
            password: "Second-Pass-9".into(),
            source: DbtCredSource::ConnectionReadOnly,
        };
        write_profiles(&dir, &conn, "other_schema", &creds2).unwrap();
        let t2 = std::fs::read_to_string(&p).unwrap();
        assert!(t2.contains("Second-Pass-9"));
        assert!(t2.contains("schema: 'other_schema'"));
        assert!(t2.contains("connection.data_ro_*"));
        assert!(!t2.contains("Dbt-P@ss"));
        assert!(!t2.contains("sync_master") && !t2.contains("Master-Super-Secret-XYZ"));
        assert_private_profile(&p);
        assert!(tmp_leftovers(&dir).is_empty());

        // 写失败（目标 profiles.yml 是目录 → rename 失败）：返回错误、不残留 tmp、旧目标不被破坏。
        let bad_dir = root.join("bad");
        std::fs::create_dir_all(bad_dir.join("profiles.yml")).unwrap();
        let e = write_profiles(&bad_dir, &conn, "d2x_dwd", &creds).unwrap_err();
        assert!(format!("{e:#}").contains("原子替换"), "{e:#}");
        assert!(bad_dir.join("profiles.yml").is_dir());
        assert!(tmp_leftovers(&bad_dir).is_empty(), "失败后不应残留临时文件");
    }

    /// BE-11：清理失败不得被 `let _ =` 吞掉——错误必须带「临时文件清理失败 + 路径」上下文。
    /// 用同名目录让 `remove_file` 确定性失败（Windows/Unix 行为一致），且不涉及文件内容。
    #[test]
    fn tmp_cleanup_failure_is_reported_with_path_not_content() {
        let root = tmp_root("cleanup-dir");
        std::fs::create_dir_all(&root).unwrap();
        let tmp = root.join(".profiles.yml.tmp-is-a-directory");
        std::fs::create_dir_all(&tmp).unwrap();
        let cause = anyhow::anyhow!("原子替换 {} 失败", root.join("profiles.yml").display());
        let err = fail_with_tmp_cleanup(&tmp, cause);
        let msg = format!("{err:#}");
        assert!(msg.contains("原子替换"), "原始错误必须保留: {msg}");
        assert!(
            msg.contains("临时文件清理失败"),
            "清理失败必须并入错误: {msg}"
        );
        assert!(
            msg.contains(".profiles.yml.tmp-is-a-directory"),
            "错误必须带临时文件路径: {msg}"
        );
        assert!(
            tmp.is_dir(),
            "清理失败时临时路径仍在（此处用目录模拟无法删除）"
        );
    }

    /// BE-11：Windows 上未授予 FILE_SHARE_DELETE 的占用句柄会让 `remove_file` 失败；
    /// 写入路径的收尾函数必须把清理失败显式返回，而不是假装已清理。
    #[cfg(windows)]
    #[test]
    fn tmp_cleanup_failure_on_held_handle_is_not_swallowed() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = tmp_root("cleanup-held");
        std::fs::create_dir_all(&root).unwrap();
        let tmp = root.join(".profiles.yml.tmp-held");
        std::fs::write(&tmp, "Dbt-Secret-Content-Marker").unwrap();
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&tmp)
            .expect("以独占共享模式打开临时文件");
        let cause = anyhow::anyhow!("原子替换 {} 失败", root.join("profiles.yml").display());
        let err = fail_with_tmp_cleanup(&tmp, cause);
        let msg = format!("{err:#}");
        assert!(msg.contains("原子替换"), "{msg}");
        assert!(
            msg.contains("临时文件清理失败"),
            "句柄占用导致清理失败必须显式返回: {msg}"
        );
        assert!(msg.contains(".profiles.yml.tmp-held"), "{msg}");
        assert!(
            !msg.contains("Dbt-Secret-Content-Marker"),
            "错误上下文不得打印文件内容: {msg}"
        );
        assert!(
            tmp.exists(),
            "句柄仍被占用时临时文件确实残留（调用方已获知）"
        );
        drop(held);
        remove_tmp_file_retry(&tmp).expect("释放句柄后（或重试）应能删除");
        assert!(!tmp.exists());
    }

    #[tokio::test]
    async fn bootstrap_all_role_requires_dbt_creds_and_writes_nothing_on_failure() {
        let root = tmp_root("boot-nocreds");
        let pool = make_db(&root).await;
        insert_doris(&pool, "doris-main", 0, None).await;
        let dir = root.join("dbt");

        let err = bootstrap_in_dir_with_env("all", &pool, &dir, None, None)
            .await
            .expect_err("未配置 dbt 专用/只读账号时必须报错");
        let msg = format!("{err:#}");
        assert!(msg.contains("DATA2X_DBT_USER"), "{msg}");
        assert!(
            msg.contains("拒绝把同步主账号口令写入 profiles.yml"),
            "{msg}"
        );
        assert!(
            !dir.join("profiles.yml").exists(),
            "失败时不应生成 profiles.yml"
        );
        assert!(dir.join("dbt_project.yml").exists(), "项目骨架仍应建好");
        assert!(tmp_leftovers(&dir).is_empty());

        // 只配一半 env 也拒绝。
        let err = bootstrap_in_dir_with_env("all", &pool, &dir, Some("dbt_modeler"), None)
            .await
            .expect_err("只配一半 env 必须报错");
        assert!(format!("{err:#}").contains("必须同时设置"));
        assert!(!dir.join("profiles.yml").exists());

        // data_readonly=0 时连接上的 ro 字段不生效（安全默认）。
        let root2 = tmp_root("boot-roflag-off");
        let pool2 = make_db(&root2).await;
        insert_doris(
            &pool2,
            "doris-main",
            0,
            Some(("dbt_reader", "Ro-Only-Pass-777")),
        )
        .await;
        let dir2 = root2.join("dbt");
        let err = bootstrap_in_dir_with_env("all", &pool2, &dir2, None, None)
            .await
            .expect_err("data_readonly=0 不得回退到 data_ro_*");
        assert!(format!("{err:#}").contains("DATA2X_DBT_USER"));
        assert!(!dir2.join("profiles.yml").exists());

        // data_readonly=1 但只读口令缺失 → 拒绝。
        let root3 = tmp_root("boot-ro-incomplete");
        let pool3 = make_db(&root3).await;
        insert_doris(&pool3, "doris-main", 1, Some(("dbt_reader", ""))).await;
        let dir3 = root3.join("dbt");
        let err = bootstrap_in_dir_with_env("all", &pool3, &dir3, None, None)
            .await
            .expect_err("只读账号不完整必须报错");
        assert!(format!("{err:#}").contains("DATA2X_DBT_USER"));
        assert!(!dir3.join("profiles.yml").exists());
    }

    #[tokio::test]
    async fn bootstrap_all_role_writes_private_profile_with_dbt_env_creds() {
        let root = tmp_root("boot-env");
        let pool = make_db(&root).await;
        insert_doris(&pool, "doris-main", 0, None).await;
        let dir = root.join("dbt");

        bootstrap_in_dir_with_env(
            "all",
            &pool,
            &dir,
            Some("dbt_modeler"),
            Some("Dbt-P@ss'\"\\#:word"),
        )
        .await
        .expect("all 角色 + 专用凭据应自举成功");

        let p = dir.join("profiles.yml");
        let text = std::fs::read_to_string(&p).expect("profiles.yml 应存在");
        assert!(text.contains("host: 'doris-fe.internal'"));
        assert!(text.contains("port: 9030"));
        assert!(text.contains("username: 'dbt_modeler'"));
        assert!(text.contains("Dbt-P@ss'\\\"\\\\#:word"), "{text}");
        assert!(text.contains("schema: 'd2x_dwd'"));
        assert!(!text.contains("sync_master"), "{text}");
        assert!(!text.contains("Master-Super-Secret-XYZ"), "{text}");
        assert!(!text.contains("enc:v1:"), "{text}");
        assert_private_profile(&p);
        assert!(tmp_leftovers(&dir).is_empty());
        assert!(dir.join("dbt_project.yml").exists());
        assert!(dir.join("models").is_dir());

        // 已有 profiles.yml 且不含主账号：自举不再重写（保留用户可用的现有配置）。
        let before = std::fs::read_to_string(&p).unwrap();
        bootstrap_in_dir_with_env(
            "modeling",
            &pool,
            &dir,
            Some("other_user"),
            Some("Other-Pass"),
        )
        .await
        .expect("已有合规 profiles 时自举成功");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), before);
    }

    #[tokio::test]
    async fn bootstrap_readonly_fallback_only_when_flag_and_both_fields() {
        let root = tmp_root("boot-ro");
        let pool = make_db(&root).await;
        insert_doris(
            &pool,
            "doris-main",
            1,
            Some(("dbt_reader", "Ro-Only-Pass-777")),
        )
        .await;
        let dir = root.join("dbt");

        bootstrap_in_dir_with_env("all", &pool, &dir, None, None)
            .await
            .expect("data_readonly=1 且只读凭据齐全时应回退到只读账号");

        let text = std::fs::read_to_string(dir.join("profiles.yml")).unwrap();
        assert!(text.contains("username: 'dbt_reader'"), "{text}");
        assert!(text.contains("Ro-Only-Pass-777"), "{text}");
        assert!(text.contains("connection.data_ro_*"), "{text}");
        assert!(!text.contains("sync_master"), "{text}");
        assert!(!text.contains("Master-Super-Secret-XYZ"), "{text}");
        assert!(!text.contains("enc:v1:"), "{text}");
        assert_private_profile(&dir.join("profiles.yml"));
        assert!(tmp_leftovers(&dir).is_empty());
    }

    #[tokio::test]
    async fn bootstrap_rewrites_legacy_profile_with_master_password() {
        let root = tmp_root("boot-legacy");
        let pool = make_db(&root).await;
        insert_doris(&pool, "doris-main", 0, None).await;
        let dir = root.join("dbt");
        std::fs::create_dir_all(&dir).unwrap();
        let legacy = "# 由 DATA2X 建模台自动生成，含明文口令，勿外传。\ndata2x_model:\n  target: dev\n  outputs:\n    dev:\n      type: doris\n      host: 'doris-fe.internal'\n      port: 9030\n      username: 'sync_master'\n      password: \"Master-Super-Secret-XYZ\"\n      schema: 'd2x_dwd'\n      charset: utf8\n";
        std::fs::write(dir.join("profiles.yml"), legacy).unwrap();

        // 无凭据：不能静默保留旧主账号口令 → 返回明确错误并保留旧文件（不破快现有可用性）。
        let err = bootstrap_in_dir_with_env("all", &pool, &dir, None, None)
            .await
            .expect_err("旧 profiles 含主账号口令且无专用凭据时必须报错告警");
        let msg = format!("{err:#}");
        assert!(msg.contains("主账号口令"), "{msg}");
        assert_eq!(
            std::fs::read_to_string(dir.join("profiles.yml")).unwrap(),
            legacy
        );
        assert!(tmp_leftovers(&dir).is_empty());

        // 有凭据：原子重写为专用账号，旧主账号口令彻底消失，权限收紧。
        bootstrap_in_dir_with_env(
            "all",
            &pool,
            &dir,
            Some("dbt_modeler"),
            Some("Dbt-New-Pass"),
        )
        .await
        .expect("旧 profiles 应被专用账号重写");
        let text = std::fs::read_to_string(dir.join("profiles.yml")).unwrap();
        assert!(text.contains("username: 'dbt_modeler'"), "{text}");
        assert!(text.contains("Dbt-New-Pass"), "{text}");
        assert!(!text.contains("sync_master"), "{text}");
        assert!(!text.contains("Master-Super-Secret-XYZ"), "{text}");
        assert_private_profile(&dir.join("profiles.yml"));
        assert!(tmp_leftovers(&dir).is_empty());
    }

    #[tokio::test]
    async fn non_modeling_roles_never_create_or_read_profiles() {
        let root = tmp_root("boot-nonrole");
        let pool = make_db(&root).await;
        insert_doris(
            &pool,
            "doris-main",
            1,
            Some(("dbt_reader", "Ro-Only-Pass-777")),
        )
        .await;

        // 1) 目录不存在：非建模角色自举后连目录都不能创建。
        let dir = root.join("dbt");
        for role in ["control", "executor", "notify", "dataapi"] {
            bootstrap_in_dir_with_env(role, &pool, &dir, Some("dbt_modeler"), Some("Dbt-Pass"))
                .await
                .unwrap_or_else(|e| panic!("{role} 角色自举应直接跳过: {e:#}"));
            assert!(!dir.exists(), "{role} 角色不应创建 dbt 目录/profiles.yml");
        }

        // 2) 已有项目与旧 profiles：非建模角色不得读取/改写/生成任何文件。
        std::fs::create_dir_all(dir.join("models")).unwrap();
        std::fs::write(
            dir.join("profiles.yml"),
            "ORIGINAL-SENTINEL-MASTER-PASSWORD",
        )
        .unwrap();
        std::fs::write(dir.join("dbt_project.yml"), "sentinel-project").unwrap();
        let before: Vec<(String, Vec<u8>)> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| {
                (
                    e.file_name().to_string_lossy().into_owned(),
                    std::fs::read(e.path()).unwrap_or_default(),
                )
            })
            .collect();
        for role in ["control", "executor", "notify", "dataapi"] {
            bootstrap_in_dir_with_env(role, &pool, &dir, Some("dbt_modeler"), Some("Dbt-Pass"))
                .await
                .expect("非建模角色自举必须跳过且不报错");
        }
        let after: Vec<(String, Vec<u8>)> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| {
                (
                    e.file_name().to_string_lossy().into_owned(),
                    std::fs::read(e.path()).unwrap_or_default(),
                )
            })
            .collect();
        assert_eq!(before, after, "非建模角色不得改动 dbt 目录内容");
        assert_eq!(
            std::fs::read_to_string(dir.join("profiles.yml")).unwrap(),
            "ORIGINAL-SENTINEL-MASTER-PASSWORD"
        );
        assert!(tmp_leftovers(&dir).is_empty());

        // 3) status：非建模角色不暴露任何项目/profile 状态；建模角色正常读取。
        let fake_bin = root.join("no-such-dbt");
        for role in ["control", "executor", "notify", "dataapi"] {
            let st = status_in(role, &dir, &fake_bin);
            assert!(!st.role_allowed, "{role}");
            assert!(
                !st.ready && !st.profiles && !st.project_ready && !st.dbt_exists && !st.sources,
                "{role}"
            );
            assert!(
                st.project.is_empty() && st.dbt.is_empty(),
                "{role} 不应暴露路径"
            );
            assert!(st.models.is_empty());
            assert!(st.note.as_deref().unwrap_or("").contains("P1-09"), "{role}");
        }
        let st = status_in("all", &dir, &fake_bin);
        assert!(st.role_allowed);
        assert!(st.profiles && st.project_ready);
        assert!(!st.ready, "dbt 可执行不存在时 ready 必须为 false");
        assert!(st.note.is_none());
        assert_eq!(st.project, dir.display().to_string());
        let st = status_in("modeling", &dir, &fake_bin);
        assert!(st.role_allowed && st.profiles && st.project_ready);
    }
}
