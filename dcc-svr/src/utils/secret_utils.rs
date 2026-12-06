//! # 连接串加解密
//!
//! 数据源连接串落库（界面维护），里面必然带口令。落库前用 AES-256-GCM 加密，
//! 主密钥来自 `[dcc.security] datasource-key`，**不进数据库**：库或备份被拖走时
//! 连接串仍是密文。
//!
//! 密文格式：`base64(nonce[12] || ciphertext)`。GCM 自带完整性校验，密文被改过
//! 会解密失败而不是解出一段乱码连接串。

use crate::config::SecurityConfig;
use aes_gcm::aead::Aead;
use aes_gcm::{AeadCore, Aes256Gcm, KeyInit, Nonce};
use aes_gcm::aead::OsRng;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::sync::OnceLock;
use tracing::warn;

static DATASOURCE_KEY: OnceLock<[u8; 32]> = OnceLock::new();

/// # 初始化主密钥（启动时调用）
///
/// 配置缺失或长度不对直接 `Err`，由启动流程 `?` 掉：宁可起不来，也不要跑在
/// 「连接串明文落库」的状态上。
pub fn setup_secret_key(config: &SecurityConfig) -> anyhow::Result<()> {
    let key = config.decode_key()?;
    if config.allow_dev_key {
        warn!("[dcc.security] allow-dev-key=true：当前允许使用弱 key，仅限本地开发，禁止带入生产");
    }
    DATASOURCE_KEY
        .set(key)
        .map_err(|_| anyhow::anyhow!("数据源主密钥重复初始化"))?;
    Ok(())
}

fn key() -> anyhow::Result<&'static [u8; 32]> {
    DATASOURCE_KEY
        .get()
        .ok_or_else(|| anyhow::anyhow!("数据源主密钥未初始化"))
}

/// # 加密连接串
pub fn encrypt(plain: &str) -> anyhow::Result<String> {
    let cipher = Aes256Gcm::new_from_slice(key()?).map_err(|e| anyhow::anyhow!("初始化密钥失败: {e}"))?;
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ciphertext = cipher
        .encrypt(&nonce, plain.as_bytes())
        .map_err(|e| anyhow::anyhow!("加密连接串失败: {e}"))?;
    let mut out = nonce.to_vec();
    out.extend_from_slice(&ciphertext);
    Ok(STANDARD.encode(out))
}

/// # 解密连接串
pub fn decrypt(token: &str) -> anyhow::Result<String> {
    let bytes = STANDARD
        .decode(token.trim())
        .map_err(|e| anyhow::anyhow!("连接串密文不是合法 base64: {e}"))?;
    if bytes.len() <= 12 {
        return Err(anyhow::anyhow!("连接串密文长度不足"));
    }
    let (nonce_bytes, ciphertext) = bytes.split_at(12);
    let cipher = Aes256Gcm::new_from_slice(key()?).map_err(|e| anyhow::anyhow!("初始化密钥失败: {e}"))?;
    let plain = cipher
        .decrypt(Nonce::from_slice(nonce_bytes), ciphertext)
        .map_err(|e| anyhow::anyhow!("解密连接串失败（密文被改过或主密钥换过）: {e}"))?;
    String::from_utf8(plain).map_err(|e| anyhow::anyhow!("连接串不是 UTF-8: {e}"))
}
