//! 源库连接（SAP HANA / MySQL / Doris 的 MySQL 协议端口）的传输层安全配置（P2-06）。
//!
//! 设计原则：**默认就是最严的 `verify-full`**（校验证书链 + 校验主机名），不配置任何
//! 环境变量时也绝不会退化成明文或「只加密不校验」。要把安全级别调低，必须显式配置：
//!
//! | 配置 | 含义 | 是否算降级 |
//! |------|------|-----------|
//! | `verify-full`（默认） | 加密 + 校验证书链 + 校验主机名 | 否 |
//! | `verify-ca`（仅 MySQL） | 加密 + 校验证书链，不校验主机名 | 是（WARN） |
//! | `require` | 只加密，不校验证书链与主机名 | 是（WARN） |
//! | `disable` | 明文 | 是（WARN，且必须另设 `DATA2X_TLS_ALLOW_DOWNGRADE=1`） |
//!
//! 环境变量（`<P>` = `DATA2X_HANA_TLS` 或 `DATA2X_MYSQL_TLS`）：
//! - `<P>_MODE`：`verify-full` / `verify-ca` / `require` / `disable`
//! - `<P>_CA_FILE`：额外受信 CA 的 PEM 文件路径（与 `_CA_PEM` 二选一）
//! - `<P>_CA_PEM`：额外受信 CA 的 PEM 文本
//! - `<P>_HOSTNAME`：期望的证书主机名（默认用连接的 `host`）
//! - `DATA2X_TLS_ALLOW_DOWNGRADE=1`：显式允许 `disable`（明文）路径；不设置则拒绝
//!
//! 每连接覆盖：连接 `options` JSON 里的 `tls_mode` / `tls_ca_pem` / `tls_ca_file` /
//! `tls_hostname` 优先于环境变量。HANA 驱动 hdbconnect 不支持「只校验证书链、不校主机名」，
//! 也不支持把 TLS SNI 主机名与 TCP 目标地址分开：`verify-ca` 与不同于 `host` 的
//! `tls_hostname` 会直接报错，而不是悄悄按更弱的语义连接。
//!
//! 本模块只做**配置解析与校验**，不建连、不打印口令；日志只记录引擎、模式、主机名。

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

/// 显式允许降级到 `disable`（明文）的总开关。
pub const ENV_ALLOW_DOWNGRADE: &str = "DATA2X_TLS_ALLOW_DOWNGRADE";

/// TLS 校验模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TlsMode {
    /// 不加密（明文）。必须同时设置 `DATA2X_TLS_ALLOW_DOWNGRADE=1` 才允许。
    Disable,
    /// 只加密，不校验证书与主机名。
    Require,
    /// 加密 + 校验证书链，不校验主机名（仅 MySQL 支持）。
    VerifyCa,
    /// 加密 + 校验证书链 + 校验主机名（默认）。
    VerifyFull,
}

impl TlsMode {
    pub fn as_str(self) -> &'static str {
        match self {
            TlsMode::Disable => "disable",
            TlsMode::Require => "require",
            TlsMode::VerifyCa => "verify-ca",
            TlsMode::VerifyFull => "verify-full",
        }
    }

    /// 解析模式字符串（大小写不敏感；容忍 `verify_ca`、`off`、`strict` 等常见写法）。
    pub fn parse(s: &str) -> anyhow::Result<Self> {
        let v = s.trim().to_ascii_lowercase();
        match v.as_str() {
            "disable" | "disabled" | "off" | "none" | "false" | "0" | "no" => Ok(TlsMode::Disable),
            "require" | "required" | "encrypt" => Ok(TlsMode::Require),
            "verify-ca" | "verify_ca" | "verifyca" => Ok(TlsMode::VerifyCa),
            "verify-full" | "verify_full" | "verifyfull" | "strict" | "true" | "1" | "on" | "yes" => {
                Ok(TlsMode::VerifyFull)
            }
            other => anyhow::bail!(
                "无效的 TLS 模式 `{other}`：可选 verify-full（默认，推荐）、verify-ca（仅 MySQL）、require、disable"
            ),
        }
    }

    pub fn is_downgraded(self) -> bool {
        self != TlsMode::VerifyFull
    }
}

/// 哪一类源库连接。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TlsKind {
    Hana,
    Mysql,
}

impl TlsKind {
    pub fn env_prefix(self) -> &'static str {
        match self {
            TlsKind::Hana => "DATA2X_HANA_TLS",
            TlsKind::Mysql => "DATA2X_MYSQL_TLS",
        }
    }

    pub fn engine(self) -> &'static str {
        match self {
            TlsKind::Hana => "hana",
            TlsKind::Mysql => "mysql",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            TlsKind::Hana => "HANA",
            TlsKind::Mysql => "MySQL",
        }
    }
}

/// 从环境变量读到的原始值（空串/纯空白视为未设置）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EnvVars {
    pub mode: Option<String>,
    pub ca_file: Option<String>,
    pub ca_pem: Option<String>,
    pub hostname: Option<String>,
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

impl EnvVars {
    pub fn from_process(kind: TlsKind) -> Self {
        let p = kind.env_prefix();
        Self {
            mode: env_nonempty(&format!("{p}_MODE")),
            ca_file: env_nonempty(&format!("{p}_CA_FILE")),
            ca_pem: env_nonempty(&format!("{p}_CA_PEM")),
            hostname: env_nonempty(&format!("{p}_HOSTNAME")),
        }
    }
}

pub fn allow_downgrade_from_env() -> bool {
    matches!(
        env_nonempty(ENV_ALLOW_DOWNGRADE).as_deref(),
        Some("1") | Some("true") | Some("TRUE") | Some("yes") | Some("on")
    )
}

/// 解析后的有效 TLS 配置（已校验；不含任何口令）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TlsSettings {
    pub kind: TlsKind,
    pub mode: TlsMode,
    /// 仅在 verify 模式下存在；否则为 `None`。
    pub ca_pem: Option<String>,
    /// CA 的来源说明（`connection.options.tls_ca_pem` / `env:DATA2X_..._CA_FILE` 等）；
    /// `None` 表示使用驱动内置的系统根证书。
    pub ca_source: Option<String>,
    /// 期望的证书主机名（HANA 同时也是 TCP 连接目标）。
    pub hostname: String,
    pub hostname_source: String,
    /// 需要醒目告警的降级/忽略配置说明（非空即代表存在弱于 verify-full 的行为）。
    pub warnings: Vec<String>,
}

/// 写到连接测试响应 / 日志里的实际 TLS 状态（不含敏感信息）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TlsInfo {
    /// `hana` / `mysql`
    pub engine: String,
    /// `verify-full` / `verify-ca` / `require` / `disable`
    pub mode: String,
    pub encrypted: bool,
    pub verify_certificate: bool,
    pub verify_hostname: bool,
    /// `None` 表示使用系统内置根证书
    pub ca_source: Option<String>,
    pub hostname: String,
    /// 是否弱于默认的 verify-full
    pub downgraded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

impl TlsInfo {
    /// 一行人类可读的 TLS 状态摘要（用于连接测试的 message）。
    pub fn summary(&self) -> String {
        match self.mode.as_str() {
            "disable" => format!("{} 已禁用 TLS：明文传输", self.engine.to_ascii_uppercase()),
            "require" => format!(
                "{} TLS require：已加密，未校验证书链与主机名（降级告警）",
                self.engine.to_ascii_uppercase()
            ),
            "verify-ca" => format!(
                "{} TLS verify-ca：已校验证书链，未校验主机名（降级告警）",
                self.engine.to_ascii_uppercase()
            ),
            _ => {
                let ca = match self.ca_source.as_deref() {
                    Some(s) => format!("CA={s}"),
                    None => "CA=系统内置根证书".to_string(),
                };
                format!(
                    "{} TLS verify-full：已校验证书链与主机名 {}（{ca}）",
                    self.engine.to_ascii_uppercase(),
                    self.hostname
                )
            }
        }
    }
}

impl TlsSettings {
    pub fn info(&self) -> TlsInfo {
        TlsInfo {
            engine: self.kind.engine().to_string(),
            mode: self.mode.as_str().to_string(),
            encrypted: self.mode != TlsMode::Disable,
            verify_certificate: matches!(self.mode, TlsMode::VerifyCa | TlsMode::VerifyFull),
            verify_hostname: self.mode == TlsMode::VerifyFull,
            ca_source: self.ca_source.clone(),
            hostname: self.hostname.clone(),
            downgraded: self.mode.is_downgraded(),
            warning: if self.warnings.is_empty() {
                None
            } else {
                Some(self.warnings.join("；"))
            },
        }
    }
}

/// 取 options 里的字符串键；`None`/`null`/空串视为未设置，非字符串类型报错。
fn opt_str(obj: Option<&serde_json::Value>, key: &str) -> anyhow::Result<Option<String>> {
    let Some(v) = obj.and_then(|o| o.get(key)) else {
        return Ok(None);
    };
    match v {
        serde_json::Value::Null => Ok(None),
        serde_json::Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Ok(None)
            } else {
                Ok(Some(t.to_string()))
            }
        }
        other => anyhow::bail!("连接 options.{key} 必须是字符串，实际是 {other}"),
    }
}

fn parse_options(options: Option<&str>) -> anyhow::Result<Option<serde_json::Value>> {
    match options.map(str::trim) {
        None | Some("") => Ok(None),
        Some(s) => match serde_json::from_str::<serde_json::Value>(s) {
            Ok(v) if v.is_object() => Ok(Some(v)),
            // 旧数据里 options 可能不是 JSON 对象：忽略 TLS 覆盖，仍走环境/默认 verify-full。
            _ => Ok(None),
        },
    }
}

/// 校验主机名参数本身是否合法（空、空白、含 scheme/路径均拒绝）。
fn check_hostname(kind: TlsKind, host: &str, source: &str) -> anyhow::Result<String> {
    let h = host.trim();
    if h.is_empty() {
        anyhow::bail!(
            "{} TLS 主机名校验缺少主机名：请在连接里配置 host，或设置 {}${{_HOSTNAME}} / options.tls_hostname",
            kind.label(),
            kind.env_prefix()
        );
    }
    if h.chars().any(|c| c.is_whitespace() || c.is_control())
        || h.contains("://")
        || h.contains('/')
        || h.contains('@')
    {
        anyhow::bail!("{source} 不是合法的主机名（含空白或 URL 成分）：`{h}`");
    }
    Ok(h.to_string())
}

fn validate_ca(kind: TlsKind, pem: &str, source: &str) -> anyhow::Result<String> {
    crate::engine::doris::validate_ca_pem(pem)
        .map_err(|e| anyhow::anyhow!("{} TLS 的 CA 证书无效（{source}）：{e:#}", kind.label()))?;
    Ok(pem.to_string())
}

fn read_ca_file(kind: TlsKind, path: &str, source: &str) -> anyhow::Result<String> {
    std::fs::read_to_string(path).map_err(|e| {
        anyhow::anyhow!(
            "{} TLS 读取 CA 文件失败（{source}）：{path}：{e}",
            kind.label()
        )
    })
}

/// 同一类降级告警只打一次 WARN，避免每个查询/每次建连刷屏；内容不含口令和 URL。
fn warn_once(key: &str, msg: &str) {
    static SEEN: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    let seen = SEEN.get_or_init(|| Mutex::new(HashSet::new()));
    let mut g = seen.lock().unwrap_or_else(|e| e.into_inner());
    if g.insert(key.to_string()) {
        tracing::warn!(target: "data2x::tls", "{}", msg);
    }
}

/// 按进程环境解析某类源库连接的 TLS 配置（默认 verify-full）。
pub fn resolve(kind: TlsKind, host: &str, options: Option<&str>) -> anyhow::Result<TlsSettings> {
    let env = EnvVars::from_process(kind);
    resolve_with(kind, host, options, &env, allow_downgrade_from_env())
}

/// 启动时调用：把环境里**显式配置为降级档位**的源库 TLS 立即打醒目 WARN，
/// 不依赖是否已有连接/主机名（由 `boot` 初始化日志后调用一次；不改任何配置，仅告警）。
///
/// 说明：连接级 `options.tls_mode` 的降级无法在启动时枚举，仍由 [`resolve`] 在首次建连时
/// 调用 `warn_once` 打出同样的 `[TLS 降级告警]`；本函数只是让**纯环境变量**配置的降级
/// 在服务启动日志里就可见。
pub fn warn_downgraded_from_env() {
    let allow = allow_downgrade_from_env();
    for kind in [TlsKind::Hana, TlsKind::Mysql] {
        let env = EnvVars::from_process(kind);
        let Some(raw) = env.mode.as_deref() else {
            continue;
        };
        let label = kind.label();
        let prefix = kind.env_prefix();
        match TlsMode::parse(raw) {
            Ok(TlsMode::Require) => {
                warn_once(
                    &format!("startup|{}|require", kind.engine()),
                    &format!(
                        "[TLS 降级告警] 启动配置：{prefix}_MODE=require —— {label} 源库连接只加密、不校验证书链与主机名（无法防中间人攻击）；\
                         生产环境请改为 verify-full，并通过 {prefix}_CA_FILE / {prefix}_CA_PEM 配置受信 CA"
                    ),
                );
            }
            Ok(TlsMode::VerifyCa) => {
                if kind == TlsKind::Hana {
                    tracing::warn!(
                        target: "data2x::tls",
                        "[TLS 配置错误] 启动配置：{prefix}_MODE=verify-ca —— HANA 驱动 hdbconnect 不支持 verify-ca，所有 HANA 连接将被拒绝；请改用 verify-full 或 require"
                    );
                } else {
                    warn_once(
                        &format!("startup|{}|verify-ca", kind.engine()),
                        &format!(
                            "[TLS 降级告警] 启动配置：{prefix}_MODE=verify-ca —— {label} 源库连接校验证书链但不校验主机名；生产环境请改为 verify-full"
                        ),
                    );
                }
            }
            Ok(TlsMode::Disable) => {
                if allow {
                    warn_once(
                        &format!("startup|{}|disable", kind.engine()),
                        &format!(
                            "[TLS 降级告警] 启动配置：{prefix}_MODE=disable 且 DATA2X_TLS_ALLOW_DOWNGRADE=1 —— {label} 源库连接将明文传输（用户名/口令/数据可被窃听）；\
                             仅限可信内网/临时排障，请尽快恢复 verify-full"
                        ),
                    );
                } else {
                    warn_once(
                        &format!("startup|{}|disable-refused", kind.engine()),
                        &format!(
                            "[TLS 降级告警] 启动配置：{prefix}_MODE=disable 但未设置 DATA2X_TLS_ALLOW_DOWNGRADE=1 —— 所有 {label} 连接将被拒绝（fail-closed）；如确需明文请显式设置该开关"
                        ),
                    );
                }
            }
            Ok(TlsMode::VerifyFull) => {}
            Err(e) => {
                tracing::warn!(
                    target: "data2x::tls",
                    "[TLS 配置错误] 启动配置：{prefix}_MODE={raw:?} 无效 —— 所有 {label} 连接将失败：{e}"
                );
            }
        }
    }
}

/// 纯解析入口：env 与是否允许降级由调用方注入（便于单测，不依赖全局环境变量）。
pub fn resolve_with(
    kind: TlsKind,
    host: &str,
    options: Option<&str>,
    env: &EnvVars,
    allow_downgrade: bool,
) -> anyhow::Result<TlsSettings> {
    let obj = parse_options(options)?;
    let obj = obj.as_ref();
    let label = kind.label();
    let mut warnings: Vec<String> = Vec::new();

    // ---- 模式：options > env > 默认 verify-full ----
    let mode = match opt_str(obj, "tls_mode")? {
        Some(s) => TlsMode::parse(&s).map_err(|e| anyhow::anyhow!("连接 options.tls_mode：{e}"))?,
        None => match env.mode.as_deref() {
            Some(s) => TlsMode::parse(s)
                .map_err(|e| anyhow::anyhow!("环境变量 {}_MODE：{e}", kind.env_prefix()))?,
            None => TlsMode::VerifyFull,
        },
    };

    // ---- 降级闸门：disable（明文）必须显式允许 ----
    if mode == TlsMode::Disable {
        let msg = format!(
            "[TLS 降级告警] {label} 连接 {} 已禁用 TLS（tls_mode=disable）：用户名、口令与数据将以明文传输；\
             如确需明文，请显式设置 {ENV_ALLOW_DOWNGRADE}=1（仅限可信内网/临时排障）",
            host.trim()
        );
        if !allow_downgrade {
            anyhow::bail!(
                "拒绝以明文连接 {label} 源库：tls_mode=disable 属于显式降级，必须同时设置 {ENV_ALLOW_DOWNGRADE}=1。\
                 {msg}"
            );
        }
        warnings.push(msg);
        let key = format!("{}|disable|{}", kind.engine(), host.trim());
        warn_once(&key, warnings.last().map(String::as_str).unwrap_or(""));
    } else if mode == TlsMode::Require {
        let msg = format!(
            "[TLS 降级告警] {label} 连接 {} 使用 tls_mode=require：传输已加密，但不校验证书链与主机名，无法防中间人攻击；生产环境请改用 verify-full",
            host.trim()
        );
        warnings.push(msg);
        let key = format!("{}|require|{}", kind.engine(), host.trim());
        warn_once(&key, warnings.last().map(String::as_str).unwrap_or(""));
    } else if mode == TlsMode::VerifyCa {
        if kind == TlsKind::Hana {
            anyhow::bail!(
                "HANA 驱动 hdbconnect 不支持 verify-ca（只能同时校验证书链与主机名，或完全不校验）；\
                 请使用 verify-full（推荐）或 require"
            );
        }
        let msg = format!(
            "[TLS 降级告警] MySQL 连接 {} 使用 tls_mode=verify-ca：已校验证书链但不校验主机名；生产环境请改用 verify-full",
            host.trim()
        );
        warnings.push(msg);
        let key = format!("{}|verify-ca|{}", kind.engine(), host.trim());
        warn_once(&key, warnings.last().map(String::as_str).unwrap_or(""));
    }

    // ---- 期望主机名：options.tls_hostname > env <P>_HOSTNAME > 连接 host ----
    let (expected_host, hostname_source) = match opt_str(obj, "tls_hostname")? {
        Some(h) => (
            check_hostname(kind, &h, "连接 options.tls_hostname")?,
            "connection.options.tls_hostname".to_string(),
        ),
        None => match env.hostname.as_deref() {
            Some(h) => (
                check_hostname(kind, h, &format!("环境变量 {}_HOSTNAME", kind.env_prefix()))?,
                format!("env:{}_HOSTNAME", kind.env_prefix()),
            ),
            None => (
                check_hostname(kind, host, "连接 host")?,
                "connection.host".to_string(),
            ),
        },
    };

    // HANA 的 hdbconnect 把主机名同时当 TCP 目标与 TLS ServerName：覆盖会改连接地址或无效，直接拒绝。
    if kind == TlsKind::Hana {
        let tcp_host = host.trim();
        if !expected_host.eq_ignore_ascii_case(tcp_host) {
            if hostname_source == "connection.host" {
                // 理论上不会走到（expected_host 来自 host）——仅防御。
            } else if !tcp_host.is_empty() {
                anyhow::bail!(
                    "HANA 驱动 hdbconnect 不支持把 TLS 主机名（{expected_host}，来自 {hostname_source}）与 TCP 连接地址（{tcp_host}）分开；\
                     请把连接 host 直接配置为证书中的主机名（或让该主机名解析到目标地址）后去掉 tls_hostname 覆盖"
                );
            }
        }
    }

    // ---- CA：options > env；仅在 verify 模式下读取/校验 ----
    let has_options_ca =
        opt_str(obj, "tls_ca_pem")?.is_some() || opt_str(obj, "tls_ca_file")?.is_some();
    let has_env_ca = env.ca_pem.is_some() || env.ca_file.is_some();
    let mut ca_pem: Option<String> = None;
    let mut ca_source: Option<String> = None;
    if matches!(mode, TlsMode::VerifyCa | TlsMode::VerifyFull) {
        if has_options_ca {
            let pem = opt_str(obj, "tls_ca_pem")?;
            let file = opt_str(obj, "tls_ca_file")?;
            if pem.is_some() && file.is_some() {
                anyhow::bail!("连接 options 同时设置了 tls_ca_pem 与 tls_ca_file，只能二选一");
            }
            if let Some(p) = pem {
                ca_pem = Some(validate_ca(kind, &p, "connection.options.tls_ca_pem")?);
                ca_source = Some("connection.options.tls_ca_pem".to_string());
            } else if let Some(f) = file {
                let text = read_ca_file(kind, &f, "connection.options.tls_ca_file")?;
                ca_pem = Some(validate_ca(kind, &text, "connection.options.tls_ca_file")?);
                ca_source = Some(format!("connection.options.tls_ca_file={f}"));
            }
        } else if has_env_ca {
            if env.ca_pem.is_some() && env.ca_file.is_some() {
                anyhow::bail!(
                    "环境变量同时设置了 {}_CA_FILE 与 {}_CA_PEM，只能二选一",
                    kind.env_prefix(),
                    kind.env_prefix()
                );
            }
            if let Some(p) = env.ca_pem.as_deref() {
                ca_pem = Some(validate_ca(
                    kind,
                    p,
                    &format!("env:{}_CA_PEM", kind.env_prefix()),
                )?);
                ca_source = Some(format!("env:{}_CA_PEM", kind.env_prefix()));
            } else if let Some(f) = env.ca_file.as_deref() {
                let text = read_ca_file(kind, f, &format!("env:{}_CA_FILE", kind.env_prefix()))?;
                ca_pem = Some(validate_ca(
                    kind,
                    &text,
                    &format!("env:{}_CA_FILE", kind.env_prefix()),
                )?);
                ca_source = Some(format!("env:{}_CA_FILE={f}", kind.env_prefix()));
            }
        }
    } else if has_options_ca || has_env_ca {
        let msg = format!(
            "{label} 连接 {} 配置了 CA 证书，但 tls_mode={} 不校验证书，CA 不会生效（已忽略）",
            host.trim(),
            mode.as_str()
        );
        warnings.push(msg);
    }

    let settings = TlsSettings {
        kind,
        mode,
        ca_pem,
        ca_source,
        hostname: expected_host,
        hostname_source,
        warnings,
    };

    // 对最终降级状态再打一条带上下文的 WARN（去重键与上面一致或独立）。
    if mode.is_downgraded() {
        tracing::debug!(
            target: "data2x::tls",
            engine = kind.engine(),
            mode = mode.as_str(),
            host = %host.trim(),
            "TLS 以降级模式解析（详细告警见 warnings / 启动日志）"
        );
    }

    Ok(settings)
}

/// 仅用于连接测试错误分支：尽力给出当前配置对应的 TLS 状态（解析失败则为 None）。
pub fn info_for(kind: TlsKind, host: &str, options: Option<&str>) -> Option<TlsInfo> {
    resolve(kind, host, options).ok().map(|s| s.info())
}

#[cfg(test)]
mod tests {
    use super::*;

    const CA_PEM: &str = include_str!("../../tests/fixtures/tls/ca.pem");

    fn base_env() -> EnvVars {
        EnvVars::default()
    }

    #[test]
    fn mode_parse_accepts_common_spellings_and_rejects_garbage() {
        assert_eq!(TlsMode::parse("verify-full").unwrap(), TlsMode::VerifyFull);
        assert_eq!(
            TlsMode::parse(" VERIFY_FULL ").unwrap(),
            TlsMode::VerifyFull
        );
        assert_eq!(TlsMode::parse("strict").unwrap(), TlsMode::VerifyFull);
        assert_eq!(TlsMode::parse("verify-ca").unwrap(), TlsMode::VerifyCa);
        assert_eq!(TlsMode::parse("require").unwrap(), TlsMode::Require);
        assert_eq!(TlsMode::parse("disable").unwrap(), TlsMode::Disable);
        assert_eq!(TlsMode::parse("off").unwrap(), TlsMode::Disable);
        for bad in ["", "verify", "prefer", "allow", "ssl", "whatever"] {
            assert!(TlsMode::parse(bad).is_err(), "应拒绝非法模式 {bad:?}");
        }
    }

    #[test]
    fn default_is_verify_full_and_does_not_downgrade() {
        for kind in [TlsKind::Hana, TlsKind::Mysql] {
            let s = resolve_with(kind, "db.example.com", None, &base_env(), false).unwrap();
            assert_eq!(s.mode, TlsMode::VerifyFull);
            assert!(s.ca_pem.is_none());
            assert!(s.ca_source.is_none());
            assert!(s.warnings.is_empty());
            assert_eq!(s.hostname, "db.example.com");
            let info = s.info();
            assert!(info.encrypted && info.verify_certificate && info.verify_hostname);
            assert!(!info.downgraded);
            assert!(info.warning.is_none());
            assert!(info.summary().contains("verify-full"));
        }
    }

    #[test]
    fn disable_requires_explicit_allow_and_warns_loudly() {
        let env = EnvVars {
            mode: Some("disable".into()),
            ..Default::default()
        };
        // 未显式允许 → 拒绝，且错误里点明总开关与风险
        let err = resolve_with(TlsKind::Hana, "10.0.0.5", None, &env, false).unwrap_err();
        let msg = format!("{err:#}");
        assert!(msg.contains("拒绝以明文连接"), "msg={msg}");
        assert!(msg.contains(ENV_ALLOW_DOWNGRADE), "msg={msg}");
        assert!(msg.contains("明文传输"), "msg={msg}");

        // 显式允许 → 通过，但必须带降级告警与 downgraded=true
        let s = resolve_with(TlsKind::Hana, "10.0.0.5", None, &env, true).unwrap();
        assert_eq!(s.mode, TlsMode::Disable);
        assert!(
            s.warnings
                .iter()
                .any(|w| w.contains("TLS 降级告警") && w.contains("明文")),
            "{:?}",
            s.warnings
        );
        let info = s.info();
        assert!(!info.encrypted && !info.verify_certificate && !info.verify_hostname);
        assert!(info.downgraded);
        assert!(info.warning.as_deref().unwrap().contains("禁用 TLS"));
        assert!(info.summary().contains("明文"));
    }

    #[test]
    fn disable_via_options_is_gated_too() {
        let env = base_env();
        let err = resolve_with(
            TlsKind::Mysql,
            "db.internal",
            Some(r#"{"tls_mode":"disable"}"#),
            &env,
            false,
        )
        .unwrap_err();
        assert!(format!("{err:#}").contains(ENV_ALLOW_DOWNGRADE));
        let s = resolve_with(
            TlsKind::Mysql,
            "db.internal",
            Some(r#"{"tls_mode":"disable"}"#),
            &env,
            true,
        )
        .unwrap();
        assert_eq!(s.mode, TlsMode::Disable);
        assert!(s.warnings.iter().any(|w| w.contains("tls_mode=disable")));
    }

    #[test]
    fn require_and_verify_ca_are_explicit_downgrades_with_warning() {
        let env = EnvVars {
            mode: Some("require".into()),
            ..Default::default()
        };
        let s = resolve_with(TlsKind::Mysql, "db.internal", None, &env, false).unwrap();
        assert_eq!(s.mode, TlsMode::Require);
        assert!(s
            .warnings
            .iter()
            .any(|w| w.contains("TLS 降级告警") && w.contains("不校验证书链与主机名")));
        let info = s.info();
        assert!(
            info.encrypted && !info.verify_certificate && !info.verify_hostname && info.downgraded
        );

        // verify-ca：MySQL 可用（降级告警），HANA 直接拒绝
        let env = EnvVars {
            mode: Some("verify-ca".into()),
            ..Default::default()
        };
        let s = resolve_with(TlsKind::Mysql, "db.internal", None, &env, false).unwrap();
        assert_eq!(s.mode, TlsMode::VerifyCa);
        let info = s.info();
        assert!(info.verify_certificate && !info.verify_hostname && info.downgraded);
        assert!(info.warning.as_deref().unwrap().contains("verify-ca"));

        let err = resolve_with(TlsKind::Hana, "db.internal", None, &env, false).unwrap_err();
        let msg = format!("{err:#}");
        assert!(msg.contains("不支持 verify-ca"), "msg={msg}");
    }

    #[test]
    fn options_override_env_in_both_directions() {
        let env = EnvVars {
            mode: Some("require".into()),
            hostname: Some("env-host.example.com".into()),
            ..Default::default()
        };
        let s = resolve_with(
            TlsKind::Mysql,
            "tcp-host",
            Some(r#"{"tls_mode":"verify-full","tls_hostname":"cert-host.example.com"}"#),
            &env,
            false,
        )
        .unwrap();
        assert_eq!(s.mode, TlsMode::VerifyFull);
        assert_eq!(s.hostname, "cert-host.example.com");
        assert_eq!(s.hostname_source, "connection.options.tls_hostname");
        assert!(s.warnings.is_empty());

        // options 里的降级同样受总开关约束
        let env = EnvVars {
            mode: Some("verify-full".into()),
            ..Default::default()
        };
        let err = resolve_with(
            TlsKind::Mysql,
            "h",
            Some(r#"{"tls_mode":"require"}"#),
            &env,
            false,
        )
        .unwrap();
        assert_eq!(err.mode, TlsMode::Require);
        assert!(err.info().downgraded);
        let err = resolve_with(
            TlsKind::Mysql,
            "h",
            Some(r#"{"tls_mode":"disable"}"#),
            &env,
            false,
        )
        .unwrap_err();
        assert!(format!("{err:#}").contains(ENV_ALLOW_DOWNGRADE));
    }

    #[test]
    fn hostname_validation_rejects_empty_or_url_like_values() {
        let env = base_env();
        let err = resolve_with(TlsKind::Mysql, "   ", None, &env, false).unwrap_err();
        assert!(format!("{err:#}").contains("缺少主机名"));
        let err = resolve_with(
            TlsKind::Mysql,
            "db.internal",
            Some(r#"{"tls_hostname":"https://db.internal"}"#),
            &env,
            false,
        )
        .unwrap_err();
        assert!(format!("{err:#}").contains("不是合法的主机名"));
        let err = resolve_with(TlsKind::Mysql, "db internal", None, &env, false).unwrap_err();
        assert!(format!("{err:#}").contains("不是合法的主机名"));
    }

    #[test]
    fn hana_rejects_hostname_override_it_cannot_honor_but_mysql_supports_it() {
        let env = base_env();
        let err = resolve_with(
            TlsKind::Hana,
            "10.0.0.5",
            Some(r#"{"tls_hostname":"hana.internal"}"#),
            &env,
            false,
        )
        .unwrap_err();
        let msg = format!("{err:#}");
        assert!(
            msg.contains("不支持把 TLS 主机名") && msg.contains("10.0.0.5"),
            "msg={msg}"
        );

        // 与 host 相同（大小写不敏感）的显式覆盖是允许的
        let s = resolve_with(
            TlsKind::Hana,
            "hana.internal",
            Some(r#"{"tls_hostname":"HANA.internal"}"#),
            &env,
            false,
        )
        .unwrap();
        assert_eq!(s.mode, TlsMode::VerifyFull);

        // MySQL 可以把 SNI/校名与 TCP 地址分开
        let s = resolve_with(
            TlsKind::Mysql,
            "10.0.0.6",
            Some(r#"{"tls_hostname":"mysql.internal"}"#),
            &env,
            false,
        )
        .unwrap();
        assert_eq!(s.hostname, "mysql.internal");
    }

    #[test]
    fn ca_from_options_pem_is_validated() {
        let env = base_env();
        let opts = serde_json::json!({"tls_ca_pem": CA_PEM}).to_string();
        let s = resolve_with(TlsKind::Mysql, "db.internal", Some(&opts), &env, false).unwrap();
        assert_eq!(
            s.ca_source.as_deref(),
            Some("connection.options.tls_ca_pem")
        );
        // 规范化后的 PEM 末尾带换行；比较内容时忽略尾随空白。
        assert_eq!(
            s.ca_pem.as_deref().map(str::trim_end),
            Some(CA_PEM.trim_end())
        );

        // 无效 CA：解析期就失败（fail-closed），不会悄悄忽略后回落到系统根
        let bad = serde_json::json!({"tls_ca_pem": "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----"}).to_string();
        let err = resolve_with(TlsKind::Mysql, "db.internal", Some(&bad), &env, false).unwrap_err();
        let msg = format!("{err:#}");
        assert!(msg.contains("CA 证书无效"), "msg={msg}");

        let bad = serde_json::json!({"tls_ca_pem": "garbage"}).to_string();
        assert!(resolve_with(TlsKind::Mysql, "db.internal", Some(&bad), &env, false).is_err());
    }

    #[test]
    fn ca_from_env_file_and_pem_precedence() {
        let dir = std::env::temp_dir().join(format!("data2x_tls_test_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ca_file = dir.join("ca.pem");
        std::fs::write(&ca_file, CA_PEM).unwrap();

        let env = EnvVars {
            ca_file: Some(ca_file.to_string_lossy().into_owned()),
            ..Default::default()
        };
        let s = resolve_with(TlsKind::Hana, "hana.internal", None, &env, false).unwrap();
        assert_eq!(s.mode, TlsMode::VerifyFull);
        assert!(s
            .ca_source
            .as_deref()
            .unwrap()
            .starts_with("env:DATA2X_HANA_TLS_CA_FILE="));
        assert_eq!(s.ca_pem.as_deref(), Some(CA_PEM));

        // options 的 CA 优先于 env
        let opts = serde_json::json!({"tls_ca_pem": CA_PEM}).to_string();
        let s = resolve_with(TlsKind::Hana, "hana.internal", Some(&opts), &env, false).unwrap();
        assert_eq!(
            s.ca_source.as_deref(),
            Some("connection.options.tls_ca_pem")
        );

        // 文件缺失 / 同时配置 CA_FILE 与 CA_PEM → 明确报错
        let env_missing = EnvVars {
            ca_file: Some(dir.join("nope.pem").to_string_lossy().into_owned()),
            ..Default::default()
        };
        let msg = format!(
            "{:#}",
            resolve_with(TlsKind::Hana, "h", None, &env_missing, false).unwrap_err()
        );
        assert!(msg.contains("读取 CA 文件失败"), "msg={msg}");

        let env_both = EnvVars {
            ca_file: Some(ca_file.to_string_lossy().into_owned()),
            ca_pem: Some(CA_PEM.into()),
            ..Default::default()
        };
        let msg = format!(
            "{:#}",
            resolve_with(TlsKind::Mysql, "h", None, &env_both, false).unwrap_err()
        );
        assert!(msg.contains("只能二选一"), "msg={msg}");

        let opts_both =
            serde_json::json!({"tls_ca_pem": CA_PEM, "tls_ca_file": "x.pem"}).to_string();
        let msg = format!(
            "{:#}",
            resolve_with(TlsKind::Mysql, "h", Some(&opts_both), &base_env(), false).unwrap_err()
        );
        assert!(msg.contains("只能二选一"), "msg={msg}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ca_is_ignored_with_warning_when_mode_does_not_verify() {
        let env = EnvVars {
            mode: Some("require".into()),
            ca_pem: Some(CA_PEM.into()),
            ..Default::default()
        };
        let s = resolve_with(TlsKind::Mysql, "db.internal", None, &env, false).unwrap();
        assert!(s.ca_pem.is_none());
        assert!(s.ca_source.is_none());
        assert!(
            s.warnings.iter().any(|w| w.contains("CA 不会生效")),
            "{:?}",
            s.warnings
        );
    }

    #[test]
    fn tls_mode_must_be_string_in_options() {
        let env = base_env();
        let err = resolve_with(
            TlsKind::Mysql,
            "db.internal",
            Some(r#"{"tls_mode":true}"#),
            &env,
            false,
        )
        .unwrap_err();
        assert!(format!("{err:#}").contains("options.tls_mode 必须是字符串"));
        // 非 JSON options 不破坏旧连接：仍走默认 verify-full
        let s = resolve_with(TlsKind::Mysql, "db.internal", Some("not-json"), &env, false).unwrap();
        assert_eq!(s.mode, TlsMode::VerifyFull);
    }
}
