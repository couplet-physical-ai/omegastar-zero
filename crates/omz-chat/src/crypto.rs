use std::fmt::Debug;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::http::StatusCode;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use omz_core::{AppState, Error, Result, settings};
use rand::TryRng;
use rand::rngs::SysRng;
use serde_json::json;
use sqlx::PgPool;

const ENCRYPTION_KEY_SETTING: &str = "chat.encryption_key";
const NONCE_LENGTH: usize = 12;

pub(super) async fn encrypt(state: &AppState, plaintext: &[u8]) -> Result<Vec<u8>> {
    encrypt_with_key(&server_key(state).await?, plaintext)
}

pub(super) async fn decrypt(state: &AppState, encrypted: &[u8]) -> Result<Vec<u8>> {
    decrypt_with_key(&server_key(state).await?, encrypted)
}

pub(super) async fn store_owner_key(state: &AppState, key: &str) -> Result<String> {
    let encrypted = encrypt(state, key.as_bytes()).await?;
    Ok(STANDARD.encode(encrypted))
}

pub(super) async fn read_owner_key(state: &AppState, encoded: &str) -> Result<String> {
    let encrypted = STANDARD.decode(encoded).map_err(crypto_error_from)?;
    let key = decrypt(state, &encrypted).await?;
    String::from_utf8(key).map_err(crypto_error_from)
}

pub(super) async fn server_key(state: &AppState) -> Result<[u8; 32]> {
    let pool = state.db()?.pool();
    if let Some(encoded) = settings::get::<String>(pool, ENCRYPTION_KEY_SETTING).await? {
        return decode_key(&encoded);
    }
    initialize_key(pool).await?;
    let encoded = settings::get::<String>(pool, ENCRYPTION_KEY_SETTING)
        .await?
        .ok_or_else(crypto_error)?;
    decode_key(&encoded)
}

async fn initialize_key(pool: &PgPool) -> Result<()> {
    let encoded = STANDARD.encode(random_bytes::<32>()?);
    sqlx::query(
        "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
    )
    .bind(ENCRYPTION_KEY_SETTING)
    .bind(json!(encoded))
    .execute(pool)
    .await?;
    Ok(())
}

fn encrypt_with_key(key: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(crypto_error_from)?;
    let nonce_bytes = random_bytes::<NONCE_LENGTH>()?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plaintext)
        .map_err(crypto_error_from)?;
    let mut encrypted = Vec::with_capacity(NONCE_LENGTH + ciphertext.len());
    encrypted.extend_from_slice(&nonce_bytes);
    encrypted.extend_from_slice(&ciphertext);
    Ok(encrypted)
}

fn decrypt_with_key(key: &[u8; 32], encrypted: &[u8]) -> Result<Vec<u8>> {
    let (nonce, ciphertext) = encrypted
        .split_at_checked(NONCE_LENGTH)
        .ok_or_else(crypto_error)?;
    let nonce: &[u8; NONCE_LENGTH] = nonce.try_into().map_err(crypto_error_from)?;
    let cipher = Aes256Gcm::new_from_slice(key).map_err(crypto_error_from)?;
    cipher
        .decrypt(Nonce::from_slice(nonce), ciphertext)
        .map_err(crypto_error_from)
}

pub(super) fn decode_key(encoded: &str) -> Result<[u8; 32]> {
    STANDARD
        .decode(encoded)
        .map_err(crypto_error_from)?
        .try_into()
        .map_err(crypto_error_from)
}

fn random_bytes<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0_u8; N];
    SysRng
        .try_fill_bytes(&mut bytes)
        .map_err(crypto_error_from)?;
    Ok(bytes)
}

fn crypto_error_from(source: impl Debug) -> Error {
    tracing::error!(error = ?source, "chat credential encryption failed");
    crypto_error()
}

fn crypto_error() -> Error {
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "chat_encryption_failed",
        message: "chat credential encryption failed".to_owned(),
        hint: "Check the server encryption setting and try again.",
    }
}

#[cfg(test)]
mod tests {
    use super::{decode_key, decrypt_with_key, encrypt_with_key, random_bytes};
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;

    #[test]
    fn server_key_encoding_accepts_exactly_32_bytes() {
        let encoded = STANDARD.encode([9_u8; 32]);
        assert_eq!(decode_key(&encoded).unwrap(), [9_u8; 32]);
        assert!(decode_key("not base64").is_err());
        assert!(decode_key(&STANDARD.encode([9_u8; 31])).is_err());
    }

    #[test]
    fn encrypted_credentials_round_trip_and_reject_tampering() {
        let key = [12_u8; 32];
        let encrypted = encrypt_with_key(&key, b"personal Zulip key").unwrap();
        let separately_encrypted = encrypt_with_key(&key, b"personal Zulip key").unwrap();
        assert_ne!(encrypted, separately_encrypted);
        assert_ne!(encrypted, b"personal Zulip key");
        assert_eq!(
            decrypt_with_key(&key, &encrypted).unwrap(),
            b"personal Zulip key"
        );
        let mut tampered = encrypted;
        tampered[12] ^= 1;
        assert!(decrypt_with_key(&key, &tampered).is_err());
    }

    #[test]
    fn random_bytes_are_independently_generated() {
        let first = random_bytes::<32>().unwrap();
        let second = random_bytes::<32>().unwrap();
        assert_ne!(first, second);
    }
}
