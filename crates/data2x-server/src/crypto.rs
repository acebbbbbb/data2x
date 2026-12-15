//! 连接密码的本地加密存储。
//!
//! 密钥放在数据库同目录的 `.d2xkey`（首次启动自动生成 32 字节随机数）。
//! 说明：这是“防止随手拷走 db 文件就看到密码”级别的保护，不防御已经拿到
//! 本机账户和密钥文件的攻击者——单机自用场景够用。
//!
//! 多进程首次启动（split 部署五个容器共享 `/data`）的安全约定：
//! - 用 `create_new(true)` 原子抢创建权，只有赢家生成并写入 key；
//! - 输家收到 `AlreadyExists` 后**重新读磁盘**（可能撞见赢家还没写完，短暂重试），
//!   绝不能继续用自己生成的随机值；
//! - 创建时即 owner-only（Unix 0600；Windows 用 icacls 去掉继承并只授权当前用户）；
//! - 文件损坏/长度不对一律报错，绝不静默生成新 key 覆盖（那会让所有旧密文永久解不开）。

use aes_gcm::aead::{Aead, AeadCore, OsRng};
use aes_gcm::{Aes256Gcm, KeyInit};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const PREFIX: &str = "enc:v1:";
static KEY: OnceLock<[u8; 32]> = OnceLock::new();

fn key_file(db_path: &str) -> PathBuf {
    let dir = Path::new(db_path).parent().unwrap_or(Path::new("."));
    dir.join(".d2xkey")
}

/// 读取已有 key。文件可能刚被别的进程 create_new 出来还没写完，所以看到短文件时
/// 在限定时间内重试；超时仍不对就认定损坏并报错（绝不重新生成覆盖）。
fn read_existing_key(path: &Path) -> anyhow::Result<[u8; 32]> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match std::fs::read(path) {
            Ok(raw) if raw.len() == 32 => {
                let mut key = [0u8; 32];
                key.copy_from_slice(&raw);
                return Ok(key);
            }
            Ok(raw) => {
                if Instant::now() >= deadline {
                    anyhow::bail!(
                        "密钥文件 {} 已损坏（{} 字节，应为 32 字节）。\
                         直接删掉它会让所有已保存的连接密码永久失效；\
                         若确认可以重填密码，删除该文件后重启再逐个更新连接。",
                        path.display(),
                        raw.len()
                    );
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if Instant::now() >= deadline {
                    return Err(anyhow::anyhow!(
                        "密钥文件 {} 在初始化期间消失: {e}",
                        path.display()
                    ));
                }
            }
            Err(e) => {
                return Err(anyhow::anyhow!("读取密钥文件 {} 失败: {e}", path.display()));
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Windows：去掉继承的 ACL，只授权当前用户完全控制。失败即视为初始化失败，
/// 不能让一把人人可读的 key 留在磁盘上。
#[cfg(windows)]
fn restrict_windows_acl(path: &Path) -> anyhow::Result<()> {
    let user = std::env::var("USERNAME")
        .map_err(|_| anyhow::anyhow!("Windows 下无法读取 USERNAME，无法收紧密钥文件 ACL"))?;
    let out = std::process::Command::new("icacls")
        .arg(path)
        .arg("/inheritance:r")
        .arg("/grant:r")
        .arg(format!("{user}:F"))
        .output()
        .map_err(|e| anyhow::anyhow!("执行 icacls 失败: {e}"))?;
    if !out.status.success() {
        anyhow::bail!(
            "收紧密钥文件 {} 的 ACL 失败: {} {}",
            path.display(),
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    }
    Ok(())
}

#[cfg(not(windows))]
fn restrict_windows_acl(_path: &Path) -> anyhow::Result<()> {
    Ok(())
}

/// 用 `create_new(true)` 抢创建权：成功则本进程生成并写入；`AlreadyExists` 返回 Ok(None)
/// 交由调用方重新读取磁盘；其他错误（权限/磁盘只读等）直接失败。
fn try_create_key(path: &Path) -> anyhow::Result<Option<[u8; 32]>> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file: File = match opts.open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(None),
        Err(e) => return Err(anyhow::anyhow!("创建密钥文件 {} 失败: {e}", path.display())),
    };
    let mut key = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut key);
    // 先收紧权限再写内容：其他进程即使此刻 open 也只能看到 0 字节，随后会按
    // read_existing_key 的短文件重试逻辑等待写完，不会读到半截 key。
    #[cfg(windows)]
    if let Err(e) = restrict_windows_acl(path) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(e);
    }
    if let Err(e) = file.write_all(&key).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(anyhow::anyhow!("写入密钥文件 {} 失败: {e}", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| anyhow::anyhow!("设置密钥文件权限 0600 失败: {e}"))?;
        if let Some(parent) = path.parent() {
            if let Ok(dir) = File::open(parent) {
                let _ = dir.sync_all();
            }
        }
    }
    Ok(Some(key))
}

/// 读取或（仅当确为首次创建时）生成密钥。测试与 `init` 共用。
pub fn load_or_create_key(path: &Path) -> anyhow::Result<[u8; 32]> {
    if let Some(dir) = path.parent() {
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir)
                .map_err(|e| anyhow::anyhow!("创建密钥目录 {} 失败: {e}", dir.display()))?;
        }
    }
    if let Some(key) = try_create_key(path)? {
        return Ok(key);
    }
    read_existing_key(path)
}

/// 启动时调用一次：读密钥，没有就原子生成
pub fn init(db_path: &str) -> anyhow::Result<()> {
    let path = key_file(db_path);
    let key = load_or_create_key(&path)?;
    // 正常启动只调用一次；重复调用（或测试里）不再覆盖已加载的 key。
    let _ = KEY.set(key);
    Ok(())
}

fn cipher_with_key(k: &[u8; 32]) -> Aes256Gcm {
    Aes256Gcm::new_from_slice(k).expect("32 字节 AES-256 key")
}

fn encrypt_with_key(k: &[u8; 32], plain: &str) -> anyhow::Result<String> {
    if plain.is_empty() || plain.starts_with(PREFIX) {
        return Ok(plain.to_string());
    }
    let c = cipher_with_key(k);
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ct = c
        .encrypt(&nonce, plain.as_bytes())
        .map_err(|e| anyhow::anyhow!("密码加密失败：{e}"))?;
    let mut buf = nonce.to_vec();
    buf.extend_from_slice(&ct);
    Ok(format!("{PREFIX}{}", B64.encode(buf)))
}

fn decrypt_with_key(k: &[u8; 32], stored: &str) -> String {
    let Some(rest) = stored.strip_prefix(PREFIX) else {
        return stored.to_string();
    };
    let Ok(buf) = B64.decode(rest) else {
        tracing::warn!("密码字段的 base64 解不开，按空密码处理");
        return stored.to_string();
    };
    if buf.len() < 13 {
        tracing::warn!("密码字段长度异常（{} 字节），按空密码处理", buf.len());
        return String::new();
    }
    let (nonce, ct) = buf.split_at(12);
    match cipher_with_key(k).decrypt(aes_gcm::Nonce::from_slice(nonce), ct) {
        Ok(pt) => String::from_utf8_lossy(&pt).into_owned(),
        Err(_) => {
            // 密钥换了或密文被改过，都会走到这里
            tracing::warn!("密码解密失败（密钥可能已更换），按空密码处理");
            String::new()
        }
    }
}

/// 空密码保持为空；已加密的不会二次加密。
///
/// 加密失败必须报错，不能退回明文——否则界面上「已保存」的密码其实是明文躺在库里，
/// 而使用者以为它是加密的。
pub fn encrypt(plain: &str) -> anyhow::Result<String> {
    if plain.is_empty() || plain.starts_with(PREFIX) {
        return Ok(plain.to_string());
    }
    let k = KEY
        .get()
        .ok_or_else(|| anyhow::anyhow!("加密密钥不可用，无法保存密码"))?;
    encrypt_with_key(k, plain)
}

/// 兼容历史明文：不是 enc:v1: 前缀就原样返回
pub fn decrypt(stored: &str) -> String {
    let Some(rest) = stored.strip_prefix(PREFIX) else {
        return stored.to_string();
    };
    let Some(k) = KEY.get() else {
        tracing::warn!("密码是加密存储的，但密钥没加载成功，只能返回空密码");
        return stored.to_string();
    };
    decrypt_with_key(k, &format!("{PREFIX}{rest}"))
}

pub fn is_encrypted(s: &str) -> bool {
    s.starts_with(PREFIX)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "data2x-crypto-{}-{}-{}",
            tag,
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn creates_32_byte_key_and_reuses_it() {
        let dir = tmp_dir("basic");
        let p = dir.join(".d2xkey");
        let k1 = load_or_create_key(&p).unwrap();
        let k2 = load_or_create_key(&p).unwrap();
        assert_eq!(k1, k2);
        assert_eq!(std::fs::read(&p).unwrap().len(), 32);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn unix_key_is_owner_only_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tmp_dir("mode");
        let p = dir.join(".d2xkey");
        let _ = load_or_create_key(&p).unwrap();
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "新生成 key 必须是 0600，实际 {:o}", mode);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_key_acl_only_current_user() {
        let dir = tmp_dir("acl");
        let p = dir.join(".d2xkey");
        let _ = load_or_create_key(&p).unwrap();
        let out = std::process::Command::new("icacls")
            .arg(&p)
            .output()
            .unwrap();
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        let user = std::env::var("USERNAME").unwrap();
        assert!(
            text.to_lowercase().contains(&user.to_lowercase()),
            "ACL 应包含当前用户：{text}"
        );
        for bad in [
            "Everyone",
            "BUILTIN\\Users",
            "Authenticated Users",
            "Users:",
        ] {
            assert!(!text.contains(bad), "ACL 仍含过宽主体 {bad}：{text}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupted_key_is_error_not_overwritten() {
        let dir = tmp_dir("corrupt");
        let p = dir.join(".d2xkey");
        std::fs::write(&p, b"short").unwrap();
        let e = load_or_create_key(&p).expect_err("损坏 key 必须报错");
        let msg = format!("{e:#}");
        assert!(msg.contains("损坏"), "错误应说明损坏，实际: {msg}");
        assert_eq!(std::fs::read(&p).unwrap(), b"short", "不得覆盖损坏的 key");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 并发首次初始化（多线程模拟多进程竞争）：所有线程必须拿到同一把 key，
    /// 且只有一个赢家真正写入；失败者读到赢家写完的 32 字节。
    #[test]
    fn concurrent_initializers_agree_on_single_key() {
        use std::sync::{Arc, Barrier};
        let dir = tmp_dir("race");
        let p = Arc::new(dir.join(".d2xkey"));
        let barrier = Arc::new(Barrier::new(8));
        let mut handles = Vec::new();
        for _ in 0..8 {
            let p = p.clone();
            let b = barrier.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                load_or_create_key(&p).unwrap()
            }));
        }
        let keys: Vec<[u8; 32]> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        for k in &keys {
            assert_eq!(k, &keys[0], "并发初始化必须得到同一把 key");
        }
        assert_eq!(std::fs::read(p.as_path()).unwrap(), keys[0].to_vec());
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            1,
            "不应残留临时文件"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 独立加载同一路径得到的两把 key 必须能互相加解密（等价于两个进程）。
    #[test]
    fn key_loaded_by_two_processes_decrypts_each_other() {
        let dir = tmp_dir("interop");
        let p = dir.join(".d2xkey");
        let k_a = load_or_create_key(&p).unwrap();
        let k_b = read_existing_key(&p).unwrap();
        assert_eq!(k_a, k_b);
        let ct = encrypt_with_key(&k_a, "s3cret-密码").unwrap();
        assert!(ct.starts_with(PREFIX));
        assert_eq!(decrypt_with_key(&k_b, &ct), "s3cret-密码");
        assert_eq!(decrypt_with_key(&k_a, &ct), "s3cret-密码");
        // 另一把不相关的 key 不能解开
        let mut other = k_a;
        other[0] ^= 0x55;
        assert_ne!(decrypt_with_key(&other, &ct), "s3cret-密码");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_uses_key_file_next_to_db() {
        let dir = tmp_dir("init");
        let db = dir.join("data2x.db");
        init(db.to_str().unwrap()).unwrap();
        assert!(dir.join(".d2xkey").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
