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
        Some(v) => (v.trim().to_string(), true, false),
        None if auth_on => (token()[..20].to_string(), false, true),
        None => ("admin".to_string(), false, false),
    }
}

/// 校验显式注入的 `DATA2X_ADMIN_PASSWORD`。
///
/// 第二轮复审 P2：旧实现只判断「非空」，`DATA2X_ADMIN_PASSWORD=admin` 或
/// `Password12345` 会被直接哈希写库，绕过 `validate_new_password` 的新口令策略。
/// 现在首次建号前必须先过与「新设口令」完全相同的策略；不合规直接拒绝启动。
fn validate_initial_admin_password(env_pw: Option<&str>) -> Result<(), String> {
    match env_pw.filter(|v| !v.trim().is_empty()) {
        Some(v) => validate_new_password("admin", v.trim()),
        None => Ok(()),
    }
}

/// 启动时确保有一个 admin 账号。
///
/// 口令优先级：`DATA2X_ADMIN_PASSWORD` > 首次启动随机生成（仅开启认证时）> `admin`
/// （本地关闭认证的兜底）。随机口令只在首次建号时写进日志一次，后续启动不再出现。
/// 生产环境要么显式设置符合口令策略的 `DATA2X_ADMIN_PASSWORD`，要么首次随机口令登录后
/// 立刻改密；显式注入的弱口令会让启动失败，不会静默写进数据库。
pub async fn ensure_admin(pool: &SqlitePool, auth_on: bool) -> anyhow::Result<()> {
    ensure_admin_with_password(pool, std::env::var("DATA2X_ADMIN_PASSWORD").ok(), auth_on).await
}

/// `ensure_admin` 的实现；把环境变量值作为参数传入，便于单测验证「弱口令拒绝启动」
/// 而不依赖进程级环境变量（测试并行时改 env 会互相污染）。
async fn ensure_admin_with_password(
    pool: &SqlitePool,
    env_pw: Option<String>,
    auth_on: bool,
) -> anyhow::Result<()> {
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app_user")
        .fetch_one(pool)
        .await?;
    if n > 0 {
        return Ok(());
    }
    validate_initial_admin_password(env_pw.as_deref()).map_err(|e| {
        anyhow::anyhow!(
            "DATA2X_ADMIN_PASSWORD 不符合口令策略，拒绝创建管理员（请改 env 或移除后让系统生成随机口令）：{e}"
        )
    })?;
    // 已配置环境变量时用它（部署流水线可注入）；否则认证开启就用随机口令，
    // 避免再出现「新环境默认 admin/admin」这种可枚举凭据。
    let (password, from_env, generated) = initial_admin_password(env_pw, auth_on);
    let now = crate::db::now();
    let h = hash_password(&password);
    // 第二轮复审：先 COUNT 再 INSERT 在「多进程同时首启」时会撞 UNIQUE。
    // 用 ON CONFLICT(username) DO NOTHING 把并发首启收敛成幂等；输掉竞态的一方
    // 不能打印自己生成的随机口令（它没有入库）。
    let res = sqlx::query(
        "INSERT INTO app_user (username, password_hash, role, enabled, created_at, updated_at) \
         VALUES (?,?,?,1,?,?) ON CONFLICT(username) DO NOTHING",
    )
    .bind("admin")
    .bind(&h)
    .bind("admin")
    .bind(&now)
    .bind(&now)
    .execute(pool)
    .await?;
    if res.rows_affected() == 0 {
        return Ok(());
    }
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

/// 按账号名查用户（含口令哈希）。数据库故障返回 `Err`，由调用方决定怎么报，
/// 不能把「查不了」伪装成「没这个账号」。
pub async fn find_by_name(
    pool: &SqlitePool,
    username: &str,
) -> anyhow::Result<Option<(User, String)>> {
    let row: Option<(i64, String, String, i64, String)> = sqlx::query_as(
        "SELECT id, username, role, enabled, password_hash FROM app_user WHERE username = ?",
    )
    .bind(username)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(id, username, role, enabled, hash)| {
        (
            User {
                id,
                username,
                role,
                enabled: enabled != 0,
            },
            hash,
        )
    }))
}

/// 会话时长下限（小时）。一周以内给临时排障足够，不允许 0 或负数让 cookie 变成
/// 会话级、而服务端又按别的值过期。
pub const SESSION_HOURS_MIN: i64 = 1;
/// 会话时长上限（小时）：90 天。
pub const SESSION_HOURS_MAX: i64 = 24 * 90;

/// 会话时长的唯一收敛点：`create_session` 的 `expires_at` 与 Cookie 的 `Max-Age`
/// 都用它，避免「库里 1 小时、浏览器 90 天」这类两处各 clamp 的不一致。
pub fn clamp_session_hours(hours: i64) -> i64 {
    hours.clamp(SESSION_HOURS_MIN, SESSION_HOURS_MAX)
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
    let exp = now + chrono::Duration::hours(clamp_session_hours(ttl_hours));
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
///
/// 数据库故障返回 `Err`（调用方 fail-closed 报 500/401），不当作「没有会话」以外的
/// 放行路径；`Ok(None)` 才表示 token 无效 / 过期 / 账号停用。
pub async fn session_user(pool: &SqlitePool, token: &str) -> anyhow::Result<Option<User>> {
    if token.len() < 16 {
        return Ok(None);
    }
    let now = chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false);
    let row: Option<(i64, String, String, i64, String)> = sqlx::query_as(
        "SELECT u.id, u.username, u.role, u.enabled, s.expires_at \
         FROM app_session s JOIN app_user u ON u.id = s.user_id WHERE s.token = ?",
    )
    .bind(token)
    .fetch_optional(pool)
    .await?;
    let Some((id, username, role, enabled, expires_at)) = row else {
        return Ok(None);
    };
    if expires_at < now {
        let _ = sqlx::query("DELETE FROM app_session WHERE token = ?")
            .bind(token)
            .execute(pool)
            .await;
        return Ok(None);
    }
    if enabled == 0 {
        return Ok(None);
    }
    Ok(Some(User {
        id,
        username,
        role,
        enabled: true,
    }))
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

// ---- 新设口令策略（SEC-06） ----

/// 新设口令的最短长度（按字符数）。NIST SP 800-63B 对单因素口令建议至少 8 位、
/// 优先更长；这里取 12，配合「拒绝弱口令/重复/连续/含账号名」让纯数字短口令
/// 无法通过。
pub const PASSWORD_MIN_CHARS: usize = 12;
/// 输入上限：防止超长口令在 PBKDF2 上放大登录/建用户的 CPU 消耗（256 字符对
/// 口令管理器生成的口令已绰绰有余）。
pub const PASSWORD_MAX_CHARS: usize = 256;

/// 常见弱口令片段（小写比较）。命中任意一个即拒绝：即使总长度 ≥ 12，
/// `Password12345` 这类「常见词 + 年份/序号」仍是撞库字典的头号目标。
const WEAK_FRAGMENTS: &[&str] = &[
    "password",
    "passw0rd",
    "p@ssw0rd",
    "123456",
    "12345678",
    "123456789",
    "qwerty",
    "abc123",
    "111111",
    "000000",
    "letmein",
    "welcome",
    "iloveyou",
    "changeme",
    "654321",
    "888888",
    "666666",
    "asdfgh",
    "zxcvbn",
    "1q2w3e4r",
    "1qaz2wsx",
    "dragon",
    "monkey",
    "football",
    "sunshine",
    "princess",
    "master",
    "shadow",
    "superman",
    "trustno1",
    "whatever",
    "freedom",
    "baseball",
    "starwars",
    "admin123",
    "data2x",
];

/// 校验「新设」口令（创建用户、管理员改密、本人改密）。**登录不调用**：已有账号
/// 仍可用原来的短口令登录，随后自行改密，不会因为策略上线被锁在门外。
///
/// 规则：
/// 1. 长度 12..=256 个字符；
/// 2. 不含常见弱口令片段；
/// 3. 不是纯重复字符或 1–4 字符片段的周期重复（`aaaaaaaaaaaa`、`abcabcabcabc`）；
/// 4. 不含 4 位连续的升序/降序数字或字母（`1234`、`abcd`、`9876`、`zyxw`）；
/// 5. 不含账号名本身（账号名 ≥ 3 字符时，大小写不敏感）。
///
/// 返回 `Err(中文原因)` 可直接作为 400 的 `error` 文案（不回显口令本身）。
pub fn validate_new_password(username: &str, pw: &str) -> Result<(), String> {
    let len = pw.chars().count();
    if len < PASSWORD_MIN_CHARS {
        return Err(format!("口令至少 {PASSWORD_MIN_CHARS} 个字符"));
    }
    if len > PASSWORD_MAX_CHARS {
        return Err(format!("口令不能超过 {PASSWORD_MAX_CHARS} 个字符"));
    }
    let lower = pw.to_lowercase();
    if WEAK_FRAGMENTS.iter().any(|w| lower.contains(w)) {
        return Err("口令过于简单：包含常见弱口令片段，请换一个更长的口令".into());
    }
    let chars: Vec<char> = lower.chars().collect();
    let periodic =
        (1..=4usize.min(len / 2)).any(|unit| (0..len).all(|i| chars[i] == chars[i % unit]));
    if periodic {
        return Err("口令不能是重复字符或重复片段（如 aaaaaaaaaaaa、abcabcabcabc）".into());
    }
    // 只对 ASCII 字母/数字检查连续序列；多字节字符不参与。
    let bytes = lower.as_bytes();
    let sequential = bytes.windows(4).any(|w| {
        w.iter().all(|b| b.is_ascii_alphanumeric())
            && (w.windows(2).all(|p| p[1] == p[0] + 1) || w.windows(2).all(|p| p[1] + 1 == p[0]))
    });
    if sequential {
        return Err("口令不能包含连续的数字或字母序列（如 1234、abcd）".into());
    }
    let uname = username.trim().to_lowercase();
    if uname.chars().count() >= 3 && lower.contains(&uname) {
        return Err("口令不能包含账号名".into());
    }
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
            initial_admin_password(Some("Tiger-Rain-2026!".into()), true);
        assert_eq!(pw, "Tiger-Rain-2026!");
        assert!(from_env);
        assert!(!generated);
    }

    /// 第二轮复审 P2：显式注入的初始管理员口令必须过新设口令策略，弱口令直接拒绝。
    #[test]
    fn initial_admin_env_password_must_pass_new_password_policy() {
        // 旧实现会接受的典型弱口令：全部必须拒绝。
        for weak in [
            "admin",
            "admin123",
            "Password12345",
            "Ab1!",
            "P@ssw0rd-Long!x",
            "Tiger-Rain-2026!admin",
            "aaaaaaaaaaaa",
            "Tiger-Rain-1234!",
        ] {
            assert!(
                validate_initial_admin_password(Some(weak)).is_err(),
                "弱初始口令必须被拒绝: {weak}"
            );
        }
        // 合规口令 / 未设置 / 空白（视为未设置，走随机）通过策略层。
        assert!(validate_initial_admin_password(Some("Tiger-Rain-2026!")).is_ok());
        assert!(validate_initial_admin_password(None).is_ok());
        assert!(validate_initial_admin_password(Some("   ")).is_ok());
        assert!(validate_initial_admin_password(Some(&format!(
            "Tiger-Rain-2026!{}",
            "x".repeat(250)
        )))
        .is_err());
    }

    /// 端到端（库级）：弱 env 时 ensure_admin 失败且不写入任何账号；合规 env 才建号。
    #[tokio::test]
    async fn ensure_admin_rejects_weak_env_and_creates_nothing() {
        let path = std::env::temp_dir().join(format!(
            "d2x-auth-admin-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let pool = crate::db::open(path.to_str().unwrap()).await.unwrap();
        let err = ensure_admin_with_password(&pool, Some("admin".into()), true)
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("DATA2X_ADMIN_PASSWORD")
                && err.to_string().contains("口令策略"),
            "拒绝原因应指向口令策略: {err}"
        );
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app_user")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(n, 0, "弱口令被拒后不得留下半成品 admin 账号");

        // 合规 env：成功建号，且能用该口令登录校验通过。
        // 第二轮复审：环境变量值首尾的空白/换行会被 trim 后再校验与入库。
        ensure_admin_with_password(&pool, Some("  Tiger-Rain-2026!\n".into()), true)
            .await
            .unwrap();
        let (user, hash) = find_by_name(&pool, "admin").await.unwrap().unwrap();
        assert_eq!(user.role, "admin");
        assert!(verify_password("Tiger-Rain-2026!", &hash));
        pool.close().await;
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
    }

    /// 第二轮复审：多任务同时首启时，COUNT→INSERT 竞态只能留下一个 admin，
    /// 且两边都返回成功（幂等），不会因 UNIQUE 冲突让其中一个启动失败。
    #[tokio::test]
    async fn ensure_admin_concurrent_first_start_is_idempotent() {
        let path = std::env::temp_dir().join(format!(
            "d2x-auth-admin-race-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let pool = crate::db::open(path.to_str().unwrap()).await.unwrap();
        let a = ensure_admin_with_password(&pool, Some("Tiger-Rain-2026!".into()), true);
        let b = ensure_admin_with_password(&pool, Some("Other-Strong-2026!".into()), true);
        let (ra, rb) = tokio::join!(a, b);
        assert!(ra.is_ok(), "首发任务不应因竞态失败: {ra:?}");
        assert!(rb.is_ok(), "后发任务不应因竞态失败: {rb:?}");
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app_user WHERE username = 'admin'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(n, 1, "并发首启只应创建一个 admin");
        #[allow(unused_mut)]
        let (user, hash) = find_by_name(&pool, "admin").await.unwrap().unwrap();
        assert_eq!(user.role, "admin");
        // 两个合规口令里必有且仅有一个生效。
        let used_first = verify_password("Tiger-Rain-2026!", &hash);
        let used_second = verify_password("Other-Strong-2026!", &hash);
        assert!(used_first ^ used_second, "必须恰好一个口令生效");
        pool.close().await;
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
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

    // ---- 新设口令策略 ----

    #[test]
    fn new_password_rejects_short_and_overlong() {
        assert!(validate_new_password("alice", "Short1!a").is_err());
        assert!(validate_new_password("alice", "Ab1!").is_err());
        // 老账号的初始口令仍能在登录时使用（策略只约束新设），但新设会被拒。
        assert!(validate_new_password("admin", "admin").is_err());
        let long = format!("Aa1!{}", "xyzw".repeat(64)); // 260 chars
        let err = validate_new_password("alice", &long).unwrap_err();
        assert!(err.contains("256"), "unexpected: {err}");
        // 长度按字符计：12 个多字节字符也算够长（这是 12 个汉字）。
        assert!(validate_new_password("alice", "这是一个十二个字符的口令").is_ok());
    }

    #[test]
    fn new_password_rejects_weak_fragments() {
        for pw in [
            "Password12345",
            "P@ssw0rd-Long!x",
            "WelcomeTo2026!",
            "QwertyLongPass1",
            "MyChangeme99!",
            "Data2x-Is-The-Best",
        ] {
            let err = validate_new_password("alice", pw).unwrap_err();
            assert!(err.contains("弱口令"), "{pw} -> {err}");
        }
    }

    #[test]
    fn new_password_rejects_repetition_and_sequences() {
        for pw in [
            "aaaaaaaaaaaa",
            "abababababab",
            "abcabcabcabc",
            "abcdabcdabcd",
            "ZZZZZZZZZZZZ",
        ] {
            assert!(
                validate_new_password("alice", pw).is_err(),
                "repetition should be rejected: {pw}"
            );
        }
        for pw in [
            "StrongPass1234",
            "AbcdEfgh!96x",
            "Zyxwvutsrqpo",
            "Mz9!Numeric4321End",
            "Tr0ub4dor&3x9876",
        ] {
            assert!(
                validate_new_password("alice", pw).is_err(),
                "sequence should be rejected: {pw}"
            );
        }
        // 非连续的四位数字/字母可以：2026、8041 等
        assert!(validate_new_password("alice", "Tiger-Rain-2026!").is_ok());
    }

    #[test]
    fn new_password_rejects_username_but_only_when_long_enough() {
        let err = validate_new_password("alice", "Tr0ub4dor&alice!").unwrap_err();
        assert!(err.contains("账号名"), "unexpected: {err}");
        assert!(validate_new_password("Alice", "Tr0ub4dor&ALICE!").is_err());
        // 账号名不足 3 字符不参与包含判断（否则 "an" 这类短账号名会误伤大量口令）。
        assert!(validate_new_password("ab", "Tr0ub4dor&abx!").is_ok());
        // 账号名前后有空白时按实际名字判断。
        assert!(validate_new_password(" alice ", "Tr0ub4dor&alice!").is_err());
    }

    #[test]
    fn new_password_accepts_reasonable_long_passwords() {
        for pw in [
            "Tr0ub4dor&3xK",
            "correct horse battery staple",
            "Tiger-Rain-2026!",
            "vN7#pQ2$mK9@wR4",
            "长口令也可以包含中文和符号!x9",
        ] {
            assert!(
                validate_new_password("alice", pw).is_ok(),
                "should accept: {pw}"
            );
        }
    }

    #[test]
    fn session_hours_are_clamped_in_one_place() {
        assert_eq!(clamp_session_hours(i64::MIN), SESSION_HOURS_MIN);
        assert_eq!(clamp_session_hours(-5), SESSION_HOURS_MIN);
        assert_eq!(clamp_session_hours(0), SESSION_HOURS_MIN);
        assert_eq!(clamp_session_hours(1), 1);
        assert_eq!(clamp_session_hours(24), 24);
        assert_eq!(clamp_session_hours(SESSION_HOURS_MAX), SESSION_HOURS_MAX);
        assert_eq!(
            clamp_session_hours(SESSION_HOURS_MAX + 1),
            SESSION_HOURS_MAX
        );
        assert_eq!(clamp_session_hours(i64::MAX), SESSION_HOURS_MAX);
    }
}
