//! 账号与会话。
//!
//! 口令用 **PBKDF2-HMAC-SHA256** 存（不引入新依赖：sha2 已经在用，HMAC 自己拼）。
//! 存储格式：`pbkdf2-sha256$<迭代次数>$<salt_hex>$<dk_hex>`，验的时候按存储里的
//! 迭代次数算，所以以后调高迭代次数不需要迁移老口令。
//!
//! 会话是随机 32 字节 token（64 位 hex，高熵），**库里只存 token 的 SHA-256 摘要**
//! （`sha256:<64hex>`）；Cookie 里仍是原始 token，HttpOnly。这样数据库备份/只读
//! 泄露/日志误打 sql 参数都不再等价于「拿到当前登录态」。旧版明文行在启动时由
//! [`purge_legacy_plaintext_sessions`] 主动清空（旧会话全部失效，需要重新登录）。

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

/// 在线程池中计算 PBKDF2 口令哈希。
///
/// 10 万次纯软件 HMAC-SHA256 在 debug 构建下单次可达 10–20 秒（release 约 30ms），
/// 直接在 tokio worker 上跑会占住工作线程、拉高健康检查等 API 的尾延迟；
/// 所有 async 调用点（登录/建用户/改密/重置/启动建号）都应走这里。
pub async fn hash_password_async(pw: String) -> anyhow::Result<String> {
    tokio::task::spawn_blocking(move || hash_password(&pw))
        .await
        .map_err(|e| anyhow::anyhow!("口令哈希任务异常终止：{e}"))
}

/// 在线程池中校验 PBKDF2 口令；`JoinError` 与「口令错误」严格区分，避免把任务
/// 异常吞成 401。
pub async fn verify_password_async(pw: String, stored: String) -> anyhow::Result<bool> {
    tokio::task::spawn_blocking(move || verify_password(&pw, &stored))
        .await
        .map_err(|e| anyhow::anyhow!("口令校验任务异常终止：{e}"))
}

fn token() -> String {
    use rand::RngCore;
    let mut b = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut b);
    hex(&b)
}

/// 字符串的 SHA-256 小写 hex。MCP 测试用来按 `dataapi.rs` 的同一规则构造 api_key 哈希。
pub fn sha256_hex(s: &str) -> String {
    hex(&Sha256::digest(s.as_bytes()))
}

/// 会话令牌在库里的存储形态：`sha256:<hex>`。带算法前缀是为了让旧版明文行
/// （纯 64 位 hex、无前缀）可以被无歧义地识别并在启动时清理。
pub const SESSION_TOKEN_PREFIX: &str = "sha256:";

/// 会话 token → 入库摘要。原始 token 只出现在 Cookie / 响应里，不落库、不写日志。
pub fn session_token_hash(token: &str) -> String {
    format!("{SESSION_TOKEN_PREFIX}{}", sha256_hex(token))
}

/// 启动迁移（P2-07）：主动失效所有旧版明文会话。
///
/// 旧版把原始 token 直接写在 `app_session.token`；升级后所有查询都按摘要比较，
/// 旧明文行既查不到也没必要保留（它本身就是泄露面），所以每次启动幂等删除。
/// 无需额外迁移版本表：`substr(token,1,7) <> 'sha256:'` 精确区分新旧两种格式，
/// 降级回旧版后重新写入的明文行下次启动同样会被清掉。
pub async fn purge_legacy_plaintext_sessions(pool: &SqlitePool) -> anyhow::Result<u64> {
    let res = sqlx::query("DELETE FROM app_session WHERE substr(token, 1, 7) <> 'sha256:'")
        .execute(pool)
        .await?;
    let n = res.rows_affected();
    if n > 0 {
        tracing::warn!(
            "已清理 {n} 条旧版明文会话记录：会话令牌现在只以 SHA-256 摘要存储，旧会话全部失效，需要重新登录"
        );
    }
    Ok(n)
}

/// 已知的默认/弱管理员口令字典（P1-08）。
///
/// 只用于**存量账号**的启动体检：只覆盖历史上可能被写进库里的默认口令与常见
/// 弱口令（旧版本在 `DATA2X_AUTH=off` 下建过 `admin/admin`；更早版本的用户可能
/// 自己设过 `admin123` 之类）。新设口令仍走 `validate_new_password` 的完整策略。
///
/// 列表刻意只保留「高概率的历史默认值」并按命中概率排序：每验证一条都要按存储的
/// 迭代次数（10 万次 PBKDF2）实算一次，字典越长，持有正常口令的存量 admin 的
/// 每次启动就越慢；完整的弱口令策略由 `validate_new_password` 在新设口令时兜底。
pub const DEFAULT_ADMIN_PASSWORDS: &[&str] = &[
    "admin",
    "admin123",
    "admin1234",
    "admin123456",
    "admin@123",
    "Admin@123",
    "Admin123",
    "admin@2026",
    "admin2026",
    "admin888",
    "admin!123",
    "admin123!",
    "123456",
    "12345678",
    "password",
    "P@ssw0rd",
    "data2x",
    "data2x123",
    "Data2x@2026",
    "Admin@1234",
];

/// 存量口令哈希是否命中默认/弱口令字典。只做「已知字典」匹配，不做在线猜解。
///
/// 前两条（`admin`、`admin123`）串行先验：最常见的历史默认口令立刻命中即返回，
/// 单核/单测里也只需 1–2 次 PBKDF2；其余候选按可用 CPU 并行验证（每次启动只在
/// 「已有启用中的 admin」时跑一次；release 下单次 PBKDF2 约 30ms，并行后启动
/// 体检在几十毫秒级）。验证次数始终是「每个候选一次」，不会按核数重复放大。
pub fn is_default_weak_password(hash: &str) -> bool {
    let candidates = DEFAULT_ADMIN_PASSWORDS;
    let head = candidates.len().min(2);
    if candidates[..head]
        .iter()
        .any(|pw| verify_password(pw, hash))
    {
        return true;
    }
    let rest = &candidates[head..];
    if rest.is_empty() {
        return false;
    }
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(rest.len());
    if workers <= 1 {
        return rest.iter().any(|pw| verify_password(pw, hash));
    }
    let found = std::sync::atomic::AtomicBool::new(false);
    std::thread::scope(|scope| {
        for w in 0..workers {
            let found = &found;
            scope.spawn(move || {
                let mut i = w;
                while i < rest.len() {
                    if found.load(std::sync::atomic::Ordering::Relaxed) {
                        break;
                    }
                    if verify_password(rest[i], hash) {
                        found.store(true, std::sync::atomic::Ordering::Relaxed);
                        break;
                    }
                    i += workers;
                }
            });
        }
    });
    found.load(std::sync::atomic::Ordering::Relaxed)
}

/// 首次建号的口令决策：返回 (口令, 是否来自环境变量, 是否随机生成)。
///
/// 显式环境变量永远优先；没有环境变量就**永远**随机生成，不再有任何
/// `admin` 兜底——`DATA2X_AUTH=off` 下未显式配置口令时根本不会建号（见
/// `ensure_admin_with_password`），「默认 admin/admin」不再出现在任何初始状态里。
fn initial_admin_password(env_pw: Option<String>) -> (String, bool, bool) {
    match env_pw.filter(|v| !v.trim().is_empty()) {
        Some(v) => (v.trim().to_string(), true, false),
        None => {
            // 系统随机生成的初始口令同样必须满足新口令策略：20 位 hex 偶尔会撞上
            // 「4 位连续序列 / 周期重复 / 常见弱片段」等规则，这里重抽到合规为止
            // （每次只是一次字符串校验，不涉及 PBKDF2；不设固定兜底口令，避免任何
            // 确定性的弱口令回归）。若随机口令连自己的策略都过不了，管理员首次
            // 改密时会被策略拒绝，等于系统发了一个不可用的初始口令。
            loop {
                let candidate = token()[..20].to_string();
                if validate_new_password("admin", &candidate).is_ok() {
                    return (candidate, false, true);
                }
            }
        }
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
/// 行为（P1-08）：
/// - **首次启动**：`DATA2X_ADMIN_PASSWORD`（过口令策略）> 认证开启时随机生成 20 位口令
///   （只打印一次）。`DATA2X_AUTH=off` 且没有显式配置口令时**不创建任何账号**——不再
///   有 `admin/admin` 兜底。随机口令只在首次建号时写进日志一次。
/// - **已有账号**：认证开启时检查所有启用中的 admin 是否仍用默认/弱口令
///   （[`DEFAULT_ADMIN_PASSWORDS`]）。命中则必须同时提供合规的
///   `DATA2X_ADMIN_PASSWORD` 才会强制重置该口令、清空其全部旧会话并继续启动；否则
///   **拒绝启动**（错误里只有账号名，不含口令/哈希）。auth off 时只告警不失败。
///
/// 生产环境要么显式设置符合口令策略的 `DATA2X_ADMIN_PASSWORD`，要么首次随机口令登录后
/// 立刻改密；显式注入的弱口令会让启动失败，不会静默写进数据库。
pub async fn ensure_admin(pool: &SqlitePool, auth_on: bool) -> anyhow::Result<()> {
    ensure_admin_with_password(pool, std::env::var("DATA2X_ADMIN_PASSWORD").ok(), auth_on).await
}

/// 存量弱口令 admin 的用户名列表（启用中的 admin 账号里命中弱口令字典的）。
async fn weak_admin_usernames(pool: &SqlitePool) -> anyhow::Result<Vec<String>> {
    let admins: Vec<(String, String)> = sqlx::query_as(
        "SELECT username, password_hash FROM app_user WHERE role = 'admin' AND enabled = 1",
    )
    .fetch_all(pool)
    .await?;
    // 每个候选口令都要实算 PBKDF2（字典 20 条，多核并行）；放到 blocking 池，
    // 不占用 tokio worker，避免多容器同时冷启动时拖慢健康检查。
    tokio::task::spawn_blocking(move || {
        admins
            .into_iter()
            .filter(|(_, hash)| is_default_weak_password(hash))
            .map(|(name, _)| name)
            .collect()
    })
    .await
    .map_err(|e| anyhow::anyhow!("弱口令体检任务异常终止：{e}"))
}

/// 已开启认证且库里存在默认/弱口令 admin：强制用 `DATA2X_ADMIN_PASSWORD` 重置，
/// 或拒绝启动。返回的 `Err` 只含账号名/策略原因，不含口令或哈希。
async fn remediate_weak_admin_passwords(
    pool: &SqlitePool,
    env_pw: Option<&str>,
) -> anyhow::Result<()> {
    let weak = weak_admin_usernames(pool).await?;
    if weak.is_empty() {
        return Ok(());
    }
    let names = weak.join(", ");
    let env_pw = env_pw.map(str::trim).filter(|v| !v.is_empty());
    let Some(env_pw) = env_pw else {
        return Err(anyhow::anyhow!(
            "检测到启用中的管理员账号仍使用默认/弱口令（{names}），已拒绝启动：\
             请设置符合口令策略的 DATA2X_ADMIN_PASSWORD 后重启（系统会强制重置该账号并清空其全部会话），\
             或先用合规口令登录改密后再重启"
        ));
    };
    for username in &weak {
        validate_new_password(username, env_pw).map_err(|e| {
            anyhow::anyhow!(
                "管理员账号 {username} 仍使用默认/弱口令，且 DATA2X_ADMIN_PASSWORD 不符合口令策略：{e}"
            )
        })?;
    }
    let h = hash_password_async(env_pw.to_string()).await?;
    let now = crate::db::now();
    for username in &weak {
        sqlx::query("UPDATE app_user SET password_hash = ?, updated_at = ? WHERE username = ?")
            .bind(&h)
            .bind(&now)
            .bind(username)
            .execute(pool)
            .await?;
        sqlx::query(
            "DELETE FROM app_session WHERE user_id = (SELECT id FROM app_user WHERE username = ?)",
        )
        .bind(username)
        .execute(pool)
        .await?;
        tracing::warn!(
            "管理员账号 {username} 仍使用默认/弱口令：已按 DATA2X_ADMIN_PASSWORD 强制重置，并清空其全部旧会话"
        );
    }
    Ok(())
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
        if auth_on {
            remediate_weak_admin_passwords(pool, env_pw.as_deref()).await?;
        } else {
            let weak = weak_admin_usernames(pool).await?;
            if !weak.is_empty() {
                tracing::warn!(
                    "本地开发模式（DATA2X_AUTH=off）下管理员账号 {} 仍使用默认/弱口令；开启认证前必须设置 DATA2X_ADMIN_PASSWORD 完成强制重置，否则启动会被拒绝",
                    weak.join(", ")
                );
            }
        }
        return Ok(());
    }
    if !auth_on && env_pw.as_deref().map(str::trim).unwrap_or("").is_empty() {
        // P1-08：认证关闭时绝不创建 admin/admin 或随机 admin 账号。
        tracing::info!(
            "认证已关闭（本地开发模式）且未设置 DATA2X_ADMIN_PASSWORD：不创建任何初始账号；需要账号登录时请先开启认证"
        );
        return Ok(());
    }
    validate_initial_admin_password(env_pw.as_deref()).map_err(|e| {
        anyhow::anyhow!(
            "DATA2X_ADMIN_PASSWORD 不符合口令策略，拒绝创建管理员（请改 env 或移除后让系统生成随机口令）：{e}"
        )
    })?;
    // 已配置环境变量时用它（部署流水线可注入）；否则认证开启就用随机口令，
    // 避免再出现「新环境默认 admin/admin」这种可枚举凭据。
    let (password, from_env, generated) = initial_admin_password(env_pw);
    let now = crate::db::now();
    let h = hash_password_async(password.clone()).await?;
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
        tracing::warn!("已创建 admin 账号（口令来自显式环境变量，不打印到日志）");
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
    // P2-07：库里只落 SHA-256 摘要；原始 token 只返回给调用方写 Cookie。
    let stored = session_token_hash(&t);
    let now = chrono::Local::now();
    let exp = now + chrono::Duration::hours(clamp_session_hours(ttl_hours));
    sqlx::query(
        "INSERT INTO app_session (token, user_id, created_at, expires_at, ua, ip) VALUES (?,?,?,?,?,?)",
    )
    .bind(&stored)
    .bind(user_id)
    .bind(now.to_rfc3339_opts(chrono::SecondsFormat::Secs, false))
    .bind(exp.to_rfc3339_opts(chrono::SecondsFormat::Secs, false))
    .bind(ua)
    .bind(ip)
    .execute(pool)
    .await?;
    let _ = sqlx::query("DELETE FROM app_session WHERE julianday(expires_at) < julianday(?)")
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
    // 入参是 Cookie 里的原始 token；按同样规则摘要后与库里的 `sha256:<hex>` 比较。
    // 不先查库再比，也不接受把摘要本身当 token 用（对摘要再哈希不会命中）。
    let stored = session_token_hash(token);
    let now_dt = chrono::Local::now();
    let row: Option<(i64, String, String, i64, String)> = sqlx::query_as(
        "SELECT u.id, u.username, u.role, u.enabled, s.expires_at \
         FROM app_session s JOIN app_user u ON u.id = s.user_id WHERE s.token = ?",
    )
    .bind(&stored)
    .fetch_optional(pool)
    .await?;
    let Some((id, username, role, enabled, expires_at)) = row else {
        return Ok(None);
    };
    // 会话跨时区/夏令时变化时，带不同 UTC 偏移的 RFC3339 字符串不能按字典序
    // 比较（例如 +08:00 的 09:00 晚于 +09:00 的 09:00）。按真实时刻比较；
    // 解析不了的旧值 fail-closed 视为已过期。
    let expired = chrono::DateTime::parse_from_rfc3339(&expires_at)
        .map(|t| t.with_timezone(&chrono::Local) < now_dt)
        .unwrap_or(true);
    if expired {
        let _ = sqlx::query("DELETE FROM app_session WHERE token = ?")
            .bind(&stored)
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
    let stored = session_token_hash(token);
    let _ = sqlx::query("DELETE FROM app_session WHERE token = ?")
        .bind(&stored)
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
    let h = hash_password_async(pw.to_string()).await?;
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
        let (pw, from_env, generated) = initial_admin_password(Some("Tiger-Rain-2026!".into()));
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
    fn initial_password_is_always_random_without_env() {
        let (pw, from_env, generated) = initial_admin_password(None);
        assert!(!from_env && generated);
        assert_eq!(pw.len(), 20);
        assert!(pw.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(pw, "admin");
        // 空白环境变量视为未设置，避免部署流水线传空串后退化成固定口令。
        let (pw2, from_env2, generated2) = initial_admin_password(Some("   ".into()));
        assert_eq!(pw2.len(), 20);
        assert!(!from_env2 && generated2);
        assert_ne!(pw2, "admin");
        // 无论 auth_on 是什么，initial_admin_password 本身都不再会产出 "admin" / "admin123"。
        for _ in 0..5 {
            let (p, _, _) = initial_admin_password(None);
            assert_ne!(p, "admin");
            assert_ne!(p, "admin123");
            assert!(crate::auth::validate_new_password("admin", &p).is_ok());
        }
    }

    async fn temp_pool(tag: &str) -> (SqlitePool, std::path::PathBuf) {
        let path = std::env::temp_dir().join(format!(
            "d2x-auth-{tag}-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let pool = crate::db::open(path.to_str().unwrap()).await.unwrap();
        (pool, path)
    }

    async fn cleanup_pool(pool: SqlitePool, path: &std::path::Path) {
        pool.close().await;
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
    }

    // ---- P2-07：会话只存 SHA-256 摘要、撤销、过期、旧明文迁移 ----

    #[tokio::test]
    async fn session_is_stored_as_sha256_digest_only() {
        let (pool, path) = temp_pool("sess-hash").await;
        let now = crate::db::now();
        sqlx::query(
            "INSERT INTO app_user (username,password_hash,role,enabled,created_at,updated_at) \
             VALUES ('alice',?,'operator',1,?,?)",
        )
        .bind(hash_password("Tiger-Rain-2026!"))
        .bind(&now)
        .bind(&now)
        .execute(&pool)
        .await
        .unwrap();
        let uid: i64 = sqlx::query_scalar("SELECT id FROM app_user WHERE username='alice'")
            .fetch_one(&pool)
            .await
            .unwrap();
        let raw = create_session(&pool, uid, 24, "ua-test", "127.0.0.1")
            .await
            .unwrap();
        assert_eq!(raw.len(), 64, "Cookie 里的原始 token 仍是 64 位 hex 高熵串");
        // 库里只有摘要：不是原始 token，等于 sha256:<hex>，且能查到同一用户的会话。
        let stored: String = sqlx::query_scalar("SELECT token FROM app_session")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_ne!(stored, raw, "库里绝不能出现原始 token");
        assert_eq!(stored, session_token_hash(&raw));
        assert!(stored.starts_with("sha256:"), "stored={stored}");
        assert_eq!(stored.len(), 7 + 64);
        // 原始 token 不能作为 token 的「摘要」被再次哈希后命中：拿摘要本身当 Cookie 无效。
        assert!(session_user(&pool, &stored).await.unwrap().is_none());
        // 原始 token 正常通过。
        let user = session_user(&pool, &raw).await.unwrap().unwrap();
        assert_eq!(user.username, "alice");
        // 撤销：删掉摘要行后原始 token 不再有效。
        drop_session(&pool, &raw).await;
        assert!(session_user(&pool, &raw).await.unwrap().is_none());
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app_session")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(n, 0);
        cleanup_pool(pool, &path).await;
    }

    #[tokio::test]
    async fn expired_session_is_rejected_and_deleted() {
        let (pool, path) = temp_pool("sess-expire").await;
        let now = crate::db::now();
        sqlx::query(
            "INSERT INTO app_user (username,password_hash,role,enabled,created_at,updated_at) \
             VALUES ('bob',?,'operator',1,?,?)",
        )
        .bind(hash_password("Tiger-Rain-2026!"))
        .bind(&now)
        .bind(&now)
        .execute(&pool)
        .await
        .unwrap();
        let uid: i64 = sqlx::query_scalar("SELECT id FROM app_user WHERE username='bob'")
            .fetch_one(&pool)
            .await
            .unwrap();
        let raw = create_session(&pool, uid, 24, "ua", "127.0.0.1")
            .await
            .unwrap();
        // 把过期时间改到过去（模拟会话到期）。
        sqlx::query("UPDATE app_session SET expires_at = '2000-01-01T00:00:00+08:00'")
            .execute(&pool)
            .await
            .unwrap();
        assert!(
            session_user(&pool, &raw).await.unwrap().is_none(),
            "过期会话必须拒绝"
        );
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app_session")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(n, 0, "过期的摘要行应当被顺手删掉");
        // 停用账号：会话不返回用户。
        let raw2 = create_session(&pool, uid, 24, "ua", "127.0.0.1")
            .await
            .unwrap();
        sqlx::query("UPDATE app_user SET enabled = 0 WHERE id = ?")
            .bind(uid)
            .execute(&pool)
            .await
            .unwrap();
        assert!(session_user(&pool, &raw2).await.unwrap().is_none());
        cleanup_pool(pool, &path).await;
    }

    #[tokio::test]
    async fn legacy_plaintext_sessions_are_purged_on_migration() {
        let (pool, path) = temp_pool("sess-purge").await;
        let now = crate::db::now();
        sqlx::query(
            "INSERT INTO app_user (username,password_hash,role,enabled,created_at,updated_at) \
             VALUES ('carol',?,'operator',1,?,?)",
        )
        .bind(hash_password("Tiger-Rain-2026!"))
        .bind(&now)
        .bind(&now)
        .execute(&pool)
        .await
        .unwrap();
        let uid: i64 = sqlx::query_scalar("SELECT id FROM app_user WHERE username='carol'")
            .fetch_one(&pool)
            .await
            .unwrap();
        // 新版会话（摘要）应保留。
        let current = create_session(&pool, uid, 24, "ua", "127.0.0.1")
            .await
            .unwrap();
        // 旧版明文会话：纯 64 位 hex，无算法前缀。
        let legacy_plain = "ab".repeat(32);
        let future = (chrono::Local::now() + chrono::Duration::hours(24))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, false);
        sqlx::query(
            "INSERT INTO app_session (token,user_id,created_at,expires_at,ua,ip) VALUES (?,?,?,?,?,?)",
        )
        .bind(&legacy_plain)
        .bind(uid)
        .bind(&future)
        .bind(&future)
        .bind("old-ua")
        .bind("127.0.0.1")
        .execute(&pool)
        .await
        .unwrap();
        // 迁移前：旧明文行确实还能被当作会话使用（旧版行为），证明下面的失效来自清理。
        // （新版查询按摘要比较，所以旧明文行其实已经查不到——直接检查行数。）
        let before: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app_session")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(before, 2);
        let purged = purge_legacy_plaintext_sessions(&pool).await.unwrap();
        assert_eq!(purged, 1, "只清理无 sha256: 前缀的旧明文行");
        let left: Vec<String> = sqlx::query_scalar("SELECT token FROM app_session")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0], session_token_hash(&current));
        assert!(
            session_user(&pool, &legacy_plain).await.unwrap().is_none(),
            "旧明文 token 迁移后必须失效"
        );
        assert!(
            session_user(&pool, &current).await.unwrap().is_some(),
            "新版摘要会话不受迁移影响"
        );
        // 幂等：再次启动清理不再删任何行。
        assert_eq!(purge_legacy_plaintext_sessions(&pool).await.unwrap(), 0);
        cleanup_pool(pool, &path).await;
    }

    // ---- P1-08：auth off 不建默认账号；存量默认/弱口令 admin 强制重置或拒绝启动 ----

    #[tokio::test]
    async fn auth_off_first_start_creates_no_admin_account() {
        let (pool, path) = temp_pool("authoff-noacct").await;
        ensure_admin_with_password(&pool, None, false)
            .await
            .unwrap();
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app_user")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            n, 0,
            "DATA2X_AUTH=off 且未显式配置口令时不得创建任何账号（尤其 admin/admin）"
        );
        assert!(find_by_name(&pool, "admin").await.unwrap().is_none());
        // 空白 env 同样不建号。
        ensure_admin_with_password(&pool, Some("   ".into()), false)
            .await
            .unwrap();
        let n2: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app_user")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(n2, 0);
        // auth off 下显式传弱口令 env 仍被策略拒绝，不会写入 admin/admin。
        let err = ensure_admin_with_password(&pool, Some("admin".into()), false)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("DATA2X_ADMIN_PASSWORD"));
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM app_user")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
        cleanup_pool(pool, &path).await;
    }

    /// 测试专用：生成与真实格式完全一致、但只跑 1 次 PBKDF2 迭代的口令哈希。
    ///
    /// 存储格式自带迭代次数，`verify_password` 按存储值实算，所以格式解析、字典
    /// 匹配、强制重置、会话失效这些**逻辑**与 10 万次迭代完全一致；只是 debug
    /// 构建的纯 Rust PBKDF2 单次约 10–20 秒（release 约 30ms），若这些测试用真实
    /// 迭代数，启动体检里「每个候选实算一次」的字典匹配会把单测拖到几分钟。
    /// 真实迭代数路径由 `hash_verify_roundtrip` / `iteration_count_is_taken_from_stored_value`
    /// 以及登录测试覆盖。
    fn fast_hash(pw: &str) -> String {
        let s = salt();
        let dk = pbkdf2_sha256(pw.as_bytes(), &s, 1, 32);
        format!("pbkdf2-sha256$1${}${}", hex(&s), hex(&dk))
    }

    #[tokio::test]
    async fn default_admin_passwords_are_detected() {
        for pw in [
            "admin",
            "admin123",
            "admin1234",
            "admin123456",
            "admin@123",
            "Admin@123",
            "admin@2026",
            "123456",
            "P@ssw0rd",
            "data2x",
        ] {
            assert!(
                is_default_weak_password(&fast_hash(pw)),
                "{pw} 必须被默认/弱口令字典识别"
            );
        }
        assert!(!is_default_weak_password(&fast_hash("Tiger-Rain-2026!")));
        assert!(!is_default_weak_password(&fast_hash(
            "S3cure-But-Not-In-List!x"
        )));
        assert!(!is_default_weak_password("garbage"));
    }

    async fn seed_admin(pool: &SqlitePool, username: &str, pw: &str) -> i64 {
        let now = crate::db::now();
        sqlx::query(
            "INSERT INTO app_user (username,password_hash,role,enabled,created_at,updated_at) \
             VALUES (?,?,'admin',1,?,?)",
        )
        .bind(username)
        .bind(fast_hash(pw))
        .bind(&now)
        .bind(&now)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query_scalar("SELECT id FROM app_user WHERE username = ?")
            .bind(username)
            .fetch_one(pool)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn legacy_default_admin_blocks_start_until_forced_reset() {
        // 两类历史默认口令都走完整链路：拒绝启动 → 弱 env 仍拒绝 → 强 env 强制重置。
        for default_pw in ["admin", "admin123"] {
            let (pool, path) = temp_pool("weak-admin").await;
            let uid = seed_admin(&pool, "admin", default_pw).await;
            let (_, hash_before) = find_by_name(&pool, "admin").await.unwrap().unwrap();
            // 旧会话（摘要格式）在强制重置后必须全部失效。
            let raw = create_session(&pool, uid, 24, "ua", "127.0.0.1")
                .await
                .unwrap();
            // 1) 认证开启 + 无 env：拒绝启动，且不改库。
            let err = ensure_admin_with_password(&pool, None, true)
                .await
                .unwrap_err();
            let msg = err.to_string();
            assert!(
                msg.contains("默认/弱口令") && msg.contains("DATA2X_ADMIN_PASSWORD"),
                "拒绝原因应可读并指明重置办法: {msg}"
            );
            assert!(
                !msg.contains(default_pw) || default_pw == "admin",
                "错误不应回显口令或哈希"
            );
            assert!(find_by_name(&pool, "admin")
                .await
                .unwrap()
                .map(|(_, h)| verify_password(default_pw, &h))
                .unwrap_or(false));
            assert!(
                session_user(&pool, &raw).await.unwrap().is_some(),
                "拒绝启动时不应已改库"
            );
            // 2) 认证开启 + 弱 env：仍拒绝（不能把 admin 原地改成 admin123）。
            let err = ensure_admin_with_password(&pool, Some("admin123".into()), true)
                .await
                .unwrap_err();
            assert!(err.to_string().contains("口令策略"), "{err}");
            // 3) 认证开启 + 合规 env：强制重置并继续启动。
            ensure_admin_with_password(&pool, Some("Tiger-Rain-2026!".into()), true)
                .await
                .unwrap();
            let (_, hash) = find_by_name(&pool, "admin").await.unwrap().unwrap();
            assert_ne!(hash, hash_before, "{default_pw} 的存量哈希必须被替换");
            assert!(
                verify_password("Tiger-Rain-2026!", &hash),
                "{default_pw} 应被强制重置为 env 里的强口令"
            );
            assert!(
                session_user(&pool, &raw).await.unwrap().is_none(),
                "强制重置后旧会话必须失效"
            );
            let sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app_session")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(sessions, 0);
            cleanup_pool(pool, &path).await;
        }
        // 4) 重置/新建后的强口令 admin：再次启动不再需要 env，幂等通过。
        //    （这里用 1 次迭代的强口令哈希，避免 debug 下为「每个候选实算 10 万次」多花几分钟；
        //     重置产物本身是真实 10 万次迭代哈希，已在上面验证过能被登录口令校验通过。）
        let (pool, path) = temp_pool("strong-restart").await;
        seed_admin(&pool, "admin", "Tiger-Rain-2026!").await;
        ensure_admin_with_password(&pool, None, true).await.unwrap();
        let (_, hash) = find_by_name(&pool, "admin").await.unwrap().unwrap();
        assert!(verify_password("Tiger-Rain-2026!", &hash));
        cleanup_pool(pool, &path).await;
    }

    #[tokio::test]
    async fn strong_existing_admin_is_left_alone() {
        let (pool, path) = temp_pool("strong-admin").await;
        seed_admin(&pool, "admin", "Tiger-Rain-2026!").await;
        // 已有强口令：无 env 也通过，且口令不被替换；另一 env 不覆盖已有口令。
        ensure_admin_with_password(&pool, None, true).await.unwrap();
        ensure_admin_with_password(&pool, Some("Other-Strong-2026!".into()), true)
            .await
            .unwrap();
        let (_, hash) = find_by_name(&pool, "admin").await.unwrap().unwrap();
        assert!(verify_password("Tiger-Rain-2026!", &hash));
        assert!(!verify_password("Other-Strong-2026!", &hash));
        cleanup_pool(pool, &path).await;
    }

    #[tokio::test]
    async fn auth_off_with_weak_existing_admin_only_warns() {
        let (pool, path) = temp_pool("weak-authoff").await;
        // 用 admin123（第二类历史默认口令）走「auth off 仅告警 → 开启认证拒绝 → 强 env 重置」。
        seed_admin(&pool, "admin", "admin123").await;
        // 本地开发关闭认证：不因存量弱口令拒绝（也不会用它登录），但保持原样供后续开启时处理。
        ensure_admin_with_password(&pool, None, false)
            .await
            .unwrap();
        let (_, hash) = find_by_name(&pool, "admin").await.unwrap().unwrap();
        assert!(verify_password("admin123", &hash));
        // 一旦开启认证就必须拒绝，直到提供强 env。
        assert!(ensure_admin_with_password(&pool, None, true).await.is_err());
        ensure_admin_with_password(&pool, Some("Tiger-Rain-2026!".into()), true)
            .await
            .unwrap();
        let (_, hash) = find_by_name(&pool, "admin").await.unwrap().unwrap();
        assert!(verify_password("Tiger-Rain-2026!", &hash));
        cleanup_pool(pool, &path).await;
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
