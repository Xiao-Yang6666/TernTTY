//! Portable TernTTY archive, format 1. Header is authenticated, KDF parameters fixed per version.
use anyhow::{Result, anyhow, ensure};
use argon2::{Algorithm, Argon2, Params, Version};
use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey},
    rand::{SecureRandom, SystemRandom},
};
use std::io::Read;
use zeroize::Zeroizing;

pub const MAX_PLAIN: usize = 8 * 1024 * 1024;
pub const MAX_ARCHIVE: usize = MAX_PLAIN + 65536;
const MAGIC: &[u8; 8] = b"TERNBAK\x01";
const HEADER: usize = 8 + 16 + 12;
fn key(password: &str, salt: &[u8]) -> Result<LessSafeKey> {
    ensure!(
        password.len() <= 1024 && !password.is_empty(),
        "备份密码长度不正确"
    );
    let mut buf = Zeroizing::new([0u8; 32]);
    let params = Params::new(65536, 3, 4, Some(32)).map_err(|_| anyhow!("KDF 参数无效"))?;
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, &mut *buf)
        .map_err(|_| anyhow!("无法派生备份密钥"))?;
    Ok(LessSafeKey::new(
        UnboundKey::new(&AES_256_GCM, &*buf).map_err(|_| anyhow!("无法初始化加密"))?,
    ))
}
pub fn seal(plain: &[u8], password: &str) -> Result<Vec<u8>> {
    ensure!(
        !plain.is_empty() && plain.len() <= MAX_PLAIN,
        "配置数据超过 8 MiB 限制"
    );
    ensure!(
        password.trim().chars().count() >= 10,
        "请使用至少 10 个字符的独立备份密码"
    );
    let mut header = [0; HEADER];
    header[..8].copy_from_slice(MAGIC);
    SystemRandom::new()
        .fill(&mut header[8..])
        .map_err(|_| anyhow!("无法获得随机数"))?;
    let mut data = Zeroizing::new(zstd::bulk::compress(plain, 22)?);
    let key = key(password, &header[8..24])?;
    key.seal_in_place_append_tag(
        Nonce::try_assume_unique_for_key(&header[24..]).unwrap(),
        Aad::from(header),
        &mut *data,
    )
    .map_err(|_| anyhow!("备份加密失败"))?;
    ensure!(HEADER + data.len() <= MAX_ARCHIVE, "备份过大");
    let mut out = header.to_vec();
    out.extend_from_slice(&data);
    Ok(out)
}
pub fn open(bytes: Vec<u8>, password: &str) -> Result<Zeroizing<Vec<u8>>> {
    ensure!(
        bytes.len() > HEADER + 16 && bytes.len() <= MAX_ARCHIVE && bytes.starts_with(MAGIC),
        "无效、过大或不支持的备份格式"
    );
    let mut bytes = Zeroizing::new(bytes);
    let (header, body) = bytes.split_at_mut(HEADER);
    let key = key(password, &header[8..24])?;
    let compressed = key
        .open_in_place(
            Nonce::try_assume_unique_for_key(&header[24..]).unwrap(),
            Aad::from(&*header),
            body,
        )
        .map_err(|_| anyhow!("备份密码错误或文件已损坏"))?;
    let mut reader = zstd::stream::Decoder::new(&*compressed)?;
    reader.window_log_max(23)?;
    let mut out = Zeroizing::new(vec![]);
    reader.take(MAX_PLAIN as u64 + 1).read_to_end(&mut out)?;
    ensure!(out.len() <= MAX_PLAIN, "解压数据超过限制");
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn portable_archive() -> Result<()> {
        let data = "无法被直接读取的样本".repeat(500);
        let pass = "演示用的长密码 12345";
        let a = seal(data.as_bytes(), pass)?;
        let mut b = seal(data.as_bytes(), pass)?;
        assert_ne!(a, b);
        assert!(a.len() < data.len() / 4);
        assert_eq!(&**open(a.clone(), pass)?, data.as_bytes());
        assert!(open(a, "different password").is_err());
        b[HEADER] ^= 1;
        assert!(open(b, pass).is_err());
        assert!(open(vec![0; 16], pass).is_err());
        assert!(seal(data.as_bytes(), "123").is_err());
        Ok(())
    }
}
