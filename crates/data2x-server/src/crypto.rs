//! 连接密码的本地加密存储。
//!
//! 密钥放在数据库同目录的 `.d2xkey`（首次启动自动生成 32 字节随机数）。
//! 说明：这是“防止随手拷走 db 文件就看到密码”级别的保护，不防御已经拿到
//! 本机账户和密钥文件的攻击者——单机自用场景够用。

use aes_gcm::aead::{Aead, AeadCore, OsRng};
use aes_gcm::{Aes256Gcm, KeyInit};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const PREFIX: &str = "enc:v1:";
static KEY: OnceLock<[u8; 32]> = OnceLock::new();

fn key_file(db_path: &str) -> PathBuf {
    let dir = Path::new(db_path).parent().unwrap_or(Path::new("."));
    dir.join(".d2xkey")
}

/// 启动时调用一次：读密钥，没有就生成
pub fn init(db_path: &str) -> anyhow::Result<()> {
    let path = key_file(db_path);
    let mut key = [0u8; 32];
    if path.exists() {
        let raw = std::fs::read(&path)?;
        if raw.len() == 32 {
            key.copy_from_slice(&raw);
            let _ = KEY.set(key);
            return Ok(());
        }
        // 文件在、长度不对 = 被截断或被别的程序写过。
        // 这里绝对不能「重新生成一个覆盖掉」：那样库里所有已加密的密码会永久解不开，
        // 而且没有任何报错。宁可起不来，让人去处理。
        anyhow::bail!(
            "密钥文件 {} 已损坏（{} 字节，应为 32 字节）。\
             直接删掉它会让所有已保存的连接密码永久失效；\
             若确认可以重填密码，删除该文件后重启再逐个更新连接。",
            path.display(),
            raw.len()
        );
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).ok();
    }
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut key);
    std::fs::write(&path, key)?;
    let _ = KEY.set(key);
    Ok(())
}

fn cipher() -> Option<Aes256Gcm> {
    let k = KEY.get()?;
    Aes256Gcm::new_from_slice(k).ok()
}

/// 空密码保持为空；已加密的不会二次加密。
///
/// 加密失败必须报错，不能退回明文——否则界面上「已保存」的密码其实是明文躺在库里，
/// 而使用者以为它是加密的。
pub fn encrypt(plain: &str) -> anyhow::Result<String> {
    if plain.is_empty() || plain.starts_with(PREFIX) {
        return Ok(plain.to_string());
    }
    let c = cipher().ok_or_else(|| anyhow::anyhow!("加密密钥不可用，无法保存密码"))?;
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ct = c
        .encrypt(&nonce, plain.as_bytes())
        .map_err(|e| anyhow::anyhow!("密码加密失败：{e}"))?;
    let mut buf = nonce.to_vec();
    buf.extend_from_slice(&ct);
    Ok(format!("{PREFIX}{}", B64.encode(buf)))
}

/// 兼容历史明文：不是 enc:v1: 前缀就原样返回
pub fn decrypt(stored: &str) -> String {
    let Some(rest) = stored.strip_prefix(PREFIX) else {
        return stored.to_string();
    };
    let Some(c) = cipher() else {
        tracing::warn!("密码是加密存储的，但密钥没加载成功，只能返回空密码");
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
    match c.decrypt(aes_gcm::Nonce::from_slice(nonce), ct) {
        Ok(pt) => String::from_utf8_lossy(&pt).into_owned(),
        Err(_) => {
            // 密钥换了或密文被改过，都会走到这里
            tracing::warn!("密码解密失败（密钥可能已更换），按空密码处理");
            String::new()
        }
    }
}

pub fn is_encrypted(s: &str) -> bool {
    s.starts_with(PREFIX)
}
