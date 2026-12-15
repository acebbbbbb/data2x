//! 账号与会话。
//!
//! 口令用 **PBKDF2-HMAC-SHA256** 存（不引入新依赖：sha2 已经在用，HMAC 自己拼）。
//! 存储格式：`pbkdf2-sha256$<迭代次数>$<salt_hex>$<dk_hex>`，验的时候按存储里的
//! 迭代次数算，所以以后调高迭代次数不需要迁移老口令。
//!
//! 会话是随机 32 字节 token，库里只存 token 本身（它不是口令，泄露面等价于
//! 「当前登录态」，可随时被删）。Cookie 只放 token，HttpOnly。

use sha2::{Digest, Sha256};
use sqlx::SqlitePool;

/// 默认迭代次数。10 万次在本机约 30 ms，登录一次完全可接受；
/// 校验发生在用户输口令时，不在每次 API 调用上。
pub const ITERS: u32 = 100_000;

#[derive(Debug, Clone, serde::Serialize)]
pub struct User {
    pub id: i64,
    pub username: String,
    pub role: String,
    pub enabled: bool,
}

// ---- HMAC-SHA256 ----

fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        let d = Sha256::digest(key);
        k[..32].copy_from_slice(&d);
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK];
    let mut opad = [0x5cu8; BLOCK];
    for i in 0..BLOCK {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut h = Sha256::new();
    h.update(ipad);
    h.update(msg);
    let inner = h.finalize();
    let mut h2 = Sha256::new();
    h2.update(opad);
    h2.update(inner);
    let out = h2.finalize();
    let mut r = [0u8; 32];
    r.copy_from_slice(&out);
    r
}

/// PBKDF2-HMAC-SHA256（RFC 8018）。dklen 固定 32。
fn pbkdf2_sha256(password: &[u8], salt: &[u8], iters: u32, dklen: usize) -> Vec<u8> {
    let iters = iters.max(1);
    let mut out: Vec<u8> = Vec::with_capacity(dklen);
    let mut block: u32 = 1;
    while out.len() < dklen {
        let mut msg = salt.to_vec();
        msg.extend_from_slice(&block.to_be_bytes());
        let mut u = hmac_sha256(password, &msg);
        let mut acc = u;
        for _ in 1..iters {
            u = hmac_sha256(password, &u);
            for i in 0..32 {
                acc[i] ^= u[i];
            }
        }
        out.extend_from_slice(&acc);
        block += 1;
    }
    out.truncate(dklen);
    out
}

fn hex(b: &[u8]) -> String {
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        s.push_str(&format!("{x:02x}"));
    }
    s
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        let hi = (b[i] as char).to_digit(16)?;
        let lo = (b[i + 1] as char).to_digit(16)?;
        out.push((hi * 16 + lo) as u8);
        i += 2;
    }
    Some(out)
}

/// 生成随机 salt（16 字节）。不必用密码学随机源之外的库：从 `rand` 拿。
fn salt() -> Vec<u8> {
    use rand::RngCore;
    let mut s = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut s);
    s.to_vec()
}

pub fn hash_password(pw: &str) -> String {
    let s = salt();
    let dk = pbkdf2_sha256(pw.as_bytes(), &s, ITERS, 32);
    format!("pbkdf2-sha256${ITERS}${}${}", hex(&s), hex(&dk))
}

/// 常数时间比较，避免按字节短路泄露前缀信息。
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

pub fn verify_password(pw: &str, stored: &str) -> bool {
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() != 4 || parts[0] != "pbkdf2-sha256" {
        return false;
    }
    let iters: u32 = match parts[1].parse() {
        Ok(v) => v,
        Err(_) => return false,
    };
    let (s, dk) = match (unhex(parts[2]), unhex(parts[3])) {
        (Some(s), Some(d)) => (s, d),
        _ => return false,
    };
    let calc = pbkdf2_sha256(pw.as_bytes(), &s, iters, dk.len());
    ct_eq(&calc, &dk)
}

fn token() -> String {
    use rand::RngCore;
    let mut b = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut b);
    hex(&b)
}

/// 首次建号的口令决策：返回 (口令, 是否来自环境变量, 是否随机生成)。
///
/// 显式环境变量永远优先；认证开启时没有环境变量就随机生成；只有认证关闭的本地
/// 场景才退回 `admin`，保证「默认 admin/admin」不再出现在任何生产初始状态里。
fn initial_admin_password(env_pw: Option<String>, auth_on: bool) -> (String, bool, bool) {
    match env_pw.filter(|v| !v.trim().is_empty()) {
        Some(v) => (v, true, false),
        None if auth_on => (token()[..20].to_string(), false, true),
        None => ("admin".to_string(), false, false),
    }
}

/// 启动时确保有一个 admin 账号。
///
/// 口令优先级：`DATA2X_ADMIN_PASSWORD` > 首次启动随机生成（仅开启认证时）> `admin`
/// （本地关闭认证的兜底）。随机口令只在首次建号时写进日志一次，后续启动不再出现。
/// 生产环境要么显式设置 `DATA2X_ADMIN_PASSWORD`，要么登录后立刻改密。
pub async fn ensure_admin(pool: &SqlitePool, auth_on: bool) -> anyhow::Result<()> {
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app_user")
        .fetch_one(pool)
        .await?;
    if n > 0 {
        return Ok(());
    }
    // 已配置环境变量时用它（部署流水线可注入）；否则认证开启就用随机口令，
    // 避免再出现「新环境默认 admin/admin」这种可枚举凭据。
    let env_pw = std::env::var("DATA2X_ADMIN_PASSWORD").ok();
    let (password, from_env, generated) = initial_admin_password(env_pw, auth_on);
    let now = crate::db::now();
    let h = hash_password(&password);
    sqlx::query(
        "INSERT INTO app_user (username, password_hash, role, enabled, created_at, updated_at) \
         VALUES (?,?,?,1,?,?)",
    )
    .bind("admin")
    .bind(&h)
    .bind("admin")
    .bind(&now)
    .bind(&now)
    .execute(pool)
    .await?;
    if from_env {
        tracing::info!("已创建 admin 账号，初始口令取自 DATA2X_ADMIN_PASSWORD（不打印到日志）");
    } else if generated {
        tracing::warn!(
            "已创建 admin 账号，初始口令：{password} —— 仅本次启动打印，请登录后立刻修改口令\
             （下次部署可用 DATA2X_ADMIN_PASSWORD 指定）"
        );
    } else {
        tracing::warn!("认证已关闭，已创建本地默认账号 admin/admin；开启认证前请先改口令");
    }
    Ok(())
}

pub async fn find_by_name(pool: &SqlitePool, username: &str) -> Option<(User, String)> {
    let row: Option<(i64, String, String, i64, String)> = sqlx::query_as(
        "SELECT id, username, role, enabled, password_hash FROM app_user WHERE username = ?",
    )
    .bind(username)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten();
    row.map(|(id, username, role, enabled, hash)| {
        (
            User {
                id,
                username,
                role,
                enabled: enabled != 0,
            },
            hash,
        )
    })
}

pub async fn create_session(
    pool: &SqlitePool,
    user_id: i64,
    ttl_hours: i64,
    ua: &str,
    ip: &str,
) -> anyhow::Result<String> {
    let t = token();
    let now = chrono::Local::now();
    let exp = now + chrono::Duration::hours(ttl_hours.clamp(1, 24 * 90));
    sqlx::query(
        "INSERT INTO app_session (token, user_id, created_at, expires_at, ua, ip) VALUES (?,?,?,?,?,?)",
    )
    .bind(&t)
    .bind(user_id)
    .bind(now.to_rfc3339_opts(chrono::SecondsFormat::Secs, false))
    .bind(exp.to_rfc3339_opts(chrono::SecondsFormat::Secs, false))
    .bind(ua)
    .bind(ip)
    .execute(pool)
    .await?;
    let _ = sqlx::query("DELETE FROM app_session WHERE expires_at < ?")
        .bind(now.to_rfc3339_opts(chrono::SecondsFormat::Secs, false))
        .execute(pool)
        .await;
    Ok(t)
}

/// 会话 → 用户。过期的顺手删掉。
pub async fn session_user(pool: &SqlitePool, token: &str) -> Option<User> {
    if token.len() < 16 {
        return None;
    }
    let now = chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false);
    let row: Option<(i64, String, String, i64, String)> = sqlx::query_as(
        "SELECT u.id, u.username, u.role, u.enabled, s.expires_at \
         FROM app_session s JOIN app_user u ON u.id = s.user_id WHERE s.token = ?",
    )
    .bind(token)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten();
    let (id, username, role, enabled, expires_at) = row?;
    if expires_at < now {
        let _ = sqlx::query("DELETE FROM app_session WHERE token = ?")
            .bind(token)
            .execute(pool)
            .await;
        return None;
    }
    if enabled == 0 {
        return None;
    }
    Some(User {
        id,
        username,
        role,
        enabled: true,
    })
}

pub async fn drop_session(pool: &SqlitePool, token: &str) {
    let _ = sqlx::query("DELETE FROM app_session WHERE token = ?")
        .bind(token)
        .execute(pool)
        .await;
}

pub async fn touch_login(pool: &SqlitePool, user_id: i64) {
    let _ = sqlx::query("UPDATE app_user SET last_login_at = ? WHERE id = ?")
        .bind(crate::db::now())
        .bind(user_id)
        .execute(pool)
        .await;
}

pub async fn set_password(pool: &SqlitePool, user_id: i64, pw: &str) -> anyhow::Result<()> {
    let h = hash_password(pw);
    sqlx::query("UPDATE app_user SET password_hash = ?, updated_at = ? WHERE id = ?")
        .bind(&h)
        .bind(crate::db::now())
        .bind(user_id)
        .execute(pool)
        .await?;
    // 改口令后踢掉所有旧会话
    let _ = sqlx::query("DELETE FROM app_session WHERE user_id = ?")
        .bind(user_id)
        .execute(pool)
        .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // RFC 6070 的 PBKDF2-HMAC-SHA256 向量（P="password", S="salt", c=1, dkLen=32）
    #[test]
    fn pbkdf2_matches_rfc_vector() {
        let dk = pbkdf2_sha256(b"password", b"salt", 1, 32);
        assert_eq!(
            hex(&dk),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
    }

    #[test]
    fn hash_verify_roundtrip() {
        let h = hash_password("admin");
        assert!(verify_password("admin", &h));
        assert!(!verify_password("admin1", &h));
        assert!(!verify_password("admin", "garbage"));
    }

    #[test]
    fn iteration_count_is_taken_from_stored_value() {
        let s = *b"0123456789abcdef";
        let dk = pbkdf2_sha256(b"pw", &s, 2, 32);
        let stored = format!("pbkdf2-sha256$2${}${}", hex(&s), hex(&dk));
        assert!(verify_password("pw", &stored));
    }

    #[test]
    fn initial_password_env_wins() {
        let (pw, from_env, generated) =
            initial_admin_password(Some("S3cret-injected".into()), true);
        assert_eq!(pw, "S3cret-injected");
        assert!(from_env);
        assert!(!generated);
    }

    #[test]
    fn initial_password_is_random_when_auth_on() {
        let (pw, from_env, generated) = initial_admin_password(None, true);
        assert!(!from_env && generated);
        assert_eq!(pw.len(), 20);
        assert!(pw.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(pw, "admin");
    }

    #[test]
    fn initial_password_falls_back_to_admin_only_when_auth_off() {
        let (pw, from_env, generated) = initial_admin_password(None, false);
        assert_eq!(pw, "admin");
        assert!(!from_env && !generated);
        // 空白环境变量视为未设置，避免部署流水线传空串后退化成固定口令。
        let (pw2, _, _) = initial_admin_password(Some("   ".into()), true);
        assert_eq!(pw2.len(), 20);
    }
}
