//! 服务间内部令牌的启动校验、一次性开发令牌与常量时间比较（SEC-01）。
//!
//! 规则：
//! - 生产与拆分部署（角色不是 `all`，或配置了 `DATA2X_EXECUTOR_URL` /
//!   `DATA2X_NOTIFY_URL`）必须显式配置 `DATA2X_INTERNAL_TOKEN`：至少 32 字节、
//!   可见 ASCII、非已知占位值、足够高熵。缺失、空白、过短、占位、低熵一律拒绝启动。
//! - 只有「本机单进程 + 显式 `DATA2X_DEV_MODE=1` + 未配置任何下游地址」才允许
//!   不配置令牌：此时启动阶段生成一次性随机值，仅本进程有效，重启即换。
//!   拆分服务绝不各自随机生成（那会让控制面与执行器互认失败）。
//! - 本模块的日志与错误信息**永不包含令牌原文**，只说明失败原因和长度等信息。
//! - 令牌比较使用常量时间函数，不按字节短路。

use rand::RngCore;
use std::sync::atomic::{AtomicBool, Ordering};

pub const ENV_INTERNAL_TOKEN: &str = "DATA2X_INTERNAL_TOKEN";
pub const ENV_DEV_MODE: &str = "DATA2X_DEV_MODE";
/// 显式配置令牌的最短字节数。32 字节随机值（如 `openssl rand -hex 32` 的 64 位 hex）
/// 才具备足够的搜索空间；手写的短口令一律拒绝。
pub const MIN_TOKEN_BYTES: usize = 32;

/// 本进程是否刚刚在开发模式下生成了一次性内部令牌（供启动日志提示）。
/// 用 `take` 读走后清零，避免测试或重复调用互相影响。
static EPHEMERAL_DEV_ACTIVE: AtomicBool = AtomicBool::new(false);

/// 读取并清除「开发模式一次性令牌已启用」标记。
pub fn take_ephemeral_dev_active() -> bool {
    EPHEMERAL_DEV_ACTIVE.swap(false, Ordering::SeqCst)
}

/// 显式配置或开发模式一次性生成。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenSource {
    /// 来自 `DATA2X_INTERNAL_TOKEN`（生产、拆分部署，或开发模式下的显式配置）。
    Configured,
    /// 仅本机单进程开发模式：启动时生成的一次性随机令牌。
    EphemeralDev,
}

#[derive(Debug, Clone)]
pub struct ResolvedToken {
    pub token: String,
    pub source: TokenSource,
}

/// 校验失败的原因。`Display` 只描述原因，绝不回显令牌内容。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenConfigError(pub String);

impl std::fmt::Display for TokenConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TokenConfigError {}

fn err(msg: impl Into<String>) -> TokenConfigError {
    TokenConfigError(msg.into())
}

/// 解析 `DATA2X_DEV_MODE`：只有明确的真值才进入开发模式；未设置/空视为 false；
/// 无法识别的取值直接报错，避免把拼错的开关误当成生产（或反之）。
pub fn parse_dev_mode(raw: Option<&str>) -> Result<bool, TokenConfigError> {
    let v = raw.unwrap_or("").trim().to_ascii_lowercase();
    match v.as_str() {
        "" | "0" | "false" | "no" | "off" => Ok(false),
        "1" | "true" | "yes" | "on" => Ok(true),
        _ => Err(err(
            "DATA2X_DEV_MODE 取值无效（只接受 1/true/yes/on 或 0/false/no/off）",
        )),
    }
}

/// 已知占位值/弱口令（小写后精确匹配）。
const PLACEHOLDER_EXACT: &[&str] = &[
    "d2x-dev-token",
    "d2x_dev_token",
    "change-me-in-production",
    "change-me",
    "change_me",
    "changeme",
    "password",
    "password123",
    "secret",
    "dev-token",
    "dev_token",
    "token",
    "default-token",
    "replace-me",
    "replace_me",
    "example",
    "test-token",
    "admin",
];

/// 出现在令牌里就视为占位/弱口令的片段（小写后包含匹配）。
const PLACEHOLDER_SUBSTR: &[&str] = &[
    "d2x-dev-token",
    "change-me",
    "changeme",
    "change_me",
    "password",
    "replace-me",
    "replace_me",
    "your-secret",
    "your_secret",
    "placeholder",
    "example-token",
    "dev-token",
];

/// 校验显式令牌是否满足生产要求。错误信息不含令牌原文。
pub fn validate_internal_token(token: &str) -> Result<(), TokenConfigError> {
    if token.trim().is_empty() {
        return Err(err(
            "DATA2X_INTERNAL_TOKEN 为空或全空白；生产/拆分部署必须显式配置至少 32 字节的高熵随机令牌",
        ));
    }
    if !token.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return Err(err(
            "DATA2X_INTERNAL_TOKEN 只能由可见 ASCII 字符组成（不能含空格、控制字符或非 ASCII 字符）",
        ));
    }
    let lower = token.to_ascii_lowercase();
    if PLACEHOLDER_EXACT.iter().any(|p| lower == *p)
        || PLACEHOLDER_SUBSTR.iter().any(|p| lower.contains(p))
    {
        return Err(err(
            "DATA2X_INTERNAL_TOKEN 仍是已知占位值或弱口令；请删除默认值并换成随机生成的高熵令牌",
        ));
    }
    let len = token.len();
    if len < MIN_TOKEN_BYTES {
        return Err(err(format!(
            "DATA2X_INTERNAL_TOKEN 过短（要求至少 {MIN_TOKEN_BYTES} 字节，当前 {len} 字节）；请用 `openssl rand -hex 32` 生成"
        )));
    }
    let bytes = token.as_bytes();
    // 周期性重复（把短串循环拼成长串）不是随机值：例如 `abc123`.repeat(...)。
    for period in 1..=bytes.len() / 2 {
        if bytes.len().is_multiple_of(period)
            && bytes
                .iter()
                .enumerate()
                .all(|(i, b)| *b == bytes[i % period])
        {
            return Err(err(
                "DATA2X_INTERNAL_TOKEN 是重复模式，不是高熵随机值；请用 `openssl rand -hex 32` 生成",
            ));
        }
    }
    let mut counts = [0usize; 256];
    for &b in bytes {
        // token 已限定为可见 ASCII，这里按字节计数即可。
        counts[b as usize] += 1;
    }
    let distinct = counts.iter().filter(|&&c| c > 0).count();
    let n = bytes.len() as f64;
    let entropy: f64 = counts
        .iter()
        .filter(|&&c| c > 0)
        .map(|&c| {
            let p = c as f64 / n;
            -p * p.log2()
        })
        .sum();
    // 32 字节随机 hex 的熵约 4.0 bit/byte、16 种字符；随机 base64 约 5.2–6.0。
    // 阈值定在 3.0 bit/byte 且至少 8 种字符：放过 UUID/hex/base64/长口令，
    // 拒绝 `aaaaaaaa…`、`abab…`、`00001111…` 这类可预测串。
    if distinct < 8 || entropy < 3.0 {
        return Err(err(format!(
            "DATA2X_INTERNAL_TOKEN 熵不足（不同字符 {distinct} 种、约 {entropy:.2} bit/字节，要求 ≥8 种且 ≥3.0）；请用随机生成的高熵令牌"
        )));
    }
    Ok(())
}

/// 启动时解析内部令牌。纯函数，便于在不改动进程环境的情况下测试。
///
/// - `raw`：`DATA2X_INTERNAL_TOKEN` 的原始值（`None` 表示未设置）。
/// - `role`：生效角色（`all` / `control` / `executor` / `notify` / `dataapi` / `modeling`）。
/// - `dev_mode`：是否显式开启开发模式。
/// - `has_downstream`：是否配置了 `DATA2X_EXECUTOR_URL` / `DATA2X_NOTIFY_URL`（有下游即视为拆分/不可本地随机）。
pub fn resolve_internal_token(
    raw: Option<&str>,
    role: &str,
    dev_mode: bool,
    has_downstream: bool,
) -> Result<ResolvedToken, TokenConfigError> {
    if let Some(v) = raw {
        if !v.trim().is_empty() {
            // 显式配置始终按生产标准校验：即使开了开发模式，也不接受占位值/短串。
            validate_internal_token(v)?;
            return Ok(ResolvedToken {
                token: v.to_string(),
                source: TokenSource::Configured,
            });
        }
    }
    // 未配置或全空白：只有本机单进程开发模式可以生成一次性随机值。
    let is_split = role != "all" || has_downstream;
    if is_split {
        return Err(err(
            "DATA2X_INTERNAL_TOKEN 未配置或为空白：拆分部署（control/executor/notify/dataapi/modeling 或配置了执行器/通知地址）必须为所有服务显式配置同一份高熵令牌，不能各自随机生成",
        ));
    }
    if !dev_mode {
        return Err(err(
            "DATA2X_INTERNAL_TOKEN 未配置或为空白：生产部署必须显式设置至少 32 字节的高熵随机令牌（可用 `openssl rand -hex 32` 生成）；仅本机单进程开发可显式设置 DATA2X_DEV_MODE=1 使用一次性随机令牌",
        ));
    }
    EPHEMERAL_DEV_ACTIVE.store(true, Ordering::SeqCst);
    Ok(ResolvedToken {
        token: generate_ephemeral_token(),
        source: TokenSource::EphemeralDev,
    })
}

/// 生成本机开发用的一次性随机令牌（32 字节 CSPRNG → 64 位 hex）。
fn generate_ephemeral_token() -> String {
    let mut buf = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut buf);
    let mut out = String::with_capacity(64);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for b in buf {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// 常量时间比较两个秘密字符串。
///
/// 先比较长度（长度不同直接整体不等），再对较长者的每个字节做异或累积；
/// 不对「第一个不同字节」提前返回。长度本身不是秘密（由配置格式决定），
/// 不泄露长度之外的任何信息。不要用普通 `==` 比较令牌。
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    let mut diff = (a.len() ^ b.len()) as u8;
    let n = a.len().max(b.len());
    for i in 0..n {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= x ^ y;
    }
    // 用黑盒防止编译器把累积循环优化成提前退出。
    std::hint::black_box(diff) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn good_token() -> String {
        // 32 字节随机值的 hex；固定值仅用于测试，长度 64，字符种类 16，熵约 4.0。
        "9f2c4b7e1a6d8035c4e9f1a7b3d60258e7c1a4f9b2d6083e5a1c7f4b9d2e6035".to_string()
    }

    #[test]
    fn accepts_high_entropy_token() {
        let t = good_token();
        assert_eq!(t.len(), 64);
        validate_internal_token(&t).unwrap();
        let r = resolve_internal_token(Some(&t), "executor", false, true).unwrap();
        assert_eq!(r.token, t);
        assert_eq!(r.source, TokenSource::Configured);
    }

    #[test]
    fn accepts_hex_uuid_like_token_and_base64_like_token() {
        let uuid = "550e8400e29b41d4a716446655440000"; // 32 位 hex（恰为 32 字节）
        validate_internal_token(uuid).unwrap();
        let b64 = "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE1O";
        validate_internal_token(b64).unwrap();
    }

    #[test]
    fn missing_or_blank_token_refuses_production() {
        for raw in [None, Some(""), Some("   \t  ")] {
            let e = resolve_internal_token(raw, "all", false, false).unwrap_err();
            assert!(e.0.contains("未配置或为空白"), "unexpected: {e}");
        }
    }

    #[test]
    fn missing_token_refuses_split_even_in_dev_mode() {
        for role in ["control", "executor", "notify", "dataapi", "modeling"] {
            let e = resolve_internal_token(None, role, true, false).unwrap_err();
            assert!(e.0.contains("拆分部署"), "role={role}: {e}");
        }
        // 角色仍是 all，但配置了下游地址：等价拆分，不能各自随机。
        let e = resolve_internal_token(None, "all", true, true).unwrap_err();
        assert!(e.0.contains("拆分部署"), "{e}");
    }

    #[test]
    fn explicit_weak_tokens_are_rejected_even_in_dev_mode() {
        let cases = [
            "d2x-dev-token".to_string(),
            "change-me-in-production".to_string(),
            "changeme".to_string(),
            "password".to_string(),
            "a".repeat(64),
            "ab".repeat(32),
            "0123456789".repeat(7),
            "short-token-123".to_string(),
            "has space in a supposedly secret token value 1234567890".to_string(),
        ];
        for bad in cases {
            for (role, dev) in [("all", true), ("executor", false)] {
                let e = resolve_internal_token(Some(&bad), role, dev, role != "all")
                    .expect_err("weak token must be rejected");
                assert!(
                    !e.0.contains(&bad),
                    "error must not echo token: token={bad:?} err={}",
                    e.0
                );
            }
        }
    }

    #[test]
    fn placeholder_substrings_are_rejected() {
        let t = format!("prefix-password-{}", "x9Q2mZ7kL4pR8sT1vW3yB6nC0dF5gH2j");
        let e = validate_internal_token(&t).unwrap_err();
        assert!(e.0.contains("占位值或弱口令"));
        assert!(!e.0.contains(&t));
    }

    #[test]
    fn low_entropy_is_rejected_even_when_long_enough() {
        let low = "aAbBcCdDeEfFgGhH".repeat(4); // 64 字节，16 种字符但周期重复
        let e = validate_internal_token(&low).unwrap_err();
        assert!(e.0.contains("重复模式") || e.0.contains("熵不足"), "{e}");
        // 非周期但严重偏斜：90 个 a + 10 个不同字符 → 熵远低于 3.0
        let skewed = format!("{}{}", "a".repeat(90), "bcdefghijk");
        let e = validate_internal_token(&skewed).unwrap_err();
        assert!(e.0.contains("熵不足"), "{e}");
    }

    #[test]
    fn dev_mode_generates_unpredictable_ephemeral_token_for_all_in_one() {
        let a = resolve_internal_token(None, "all", true, false).unwrap();
        let b = resolve_internal_token(None, "all", true, false).unwrap();
        assert_eq!(a.source, TokenSource::EphemeralDev);
        assert_eq!(b.source, TokenSource::EphemeralDev);
        assert_ne!(a.token, b.token);
        assert_eq!(a.token.len(), 64);
        validate_internal_token(&a.token).unwrap();
    }

    #[test]
    fn parse_dev_mode_is_strict() {
        for t in ["1", "true", "TRUE", " yes ", "On"] {
            assert!(parse_dev_mode(Some(t)).unwrap(), "{t}");
        }
        for f in ["", "0", "false", "no", "off", "  "] {
            assert!(!parse_dev_mode(Some(f)).unwrap(), "{f}");
        }
        for bad in ["maybe", "2", "enabled"] {
            assert!(parse_dev_mode(Some(bad)).is_err(), "{bad}");
        }
        assert!(!parse_dev_mode(None).unwrap());
    }

    #[test]
    fn constant_time_eq_matches_equality_semantics() {
        assert!(constant_time_eq("abc", "abc"));
        assert!(!constant_time_eq("abc", "abd"));
        assert!(!constant_time_eq("abc", "abcd"));
        assert!(!constant_time_eq("", "a"));
        assert!(constant_time_eq("", ""));
        assert!(!constant_time_eq("abc", "ABC"));
    }
}
