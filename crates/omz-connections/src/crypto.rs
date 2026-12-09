use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::http::StatusCode;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use omz_core::{AppState, Error, Result, settings};
use rand_core::{OsRng, RngCore};
use serde_json::json;
use std::fmt::Debug;

const KEY_SETTING: &str = "connections.secret_key";
const NONCE_LENGTH: usize = 12;

pub(crate) async fn encrypt_secret(state: &AppState, secret: &str) -> Result<Vec<u8>> {
    encrypt_with_key(&encryption_key(state).await?, secret)
}

pub(crate) async fn decrypt_secret(state: &AppState, stored: &[u8]) -> Result<String> {
    decrypt_with_key(&encryption_key(state).await?, stored)
}

fn encrypt_with_key(key: &[u8; 32], secret: &str) -> Result<Vec<u8>> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(crypto_error)?;
    let mut nonce_bytes = [0_u8; NONCE_LENGTH];
    OsRng
        .try_fill_bytes(&mut nonce_bytes)
        .map_err(crypto_error)?;
    let nonce = Nonce::from(nonce_bytes);
    let encrypted = cipher
        .encrypt(&nonce, secret.as_bytes())
        .map_err(crypto_error)?;
    let mut stored = Vec::with_capacity(NONCE_LENGTH + encrypted.len());
    stored.extend_from_slice(&nonce_bytes);
    stored.extend_from_slice(&encrypted);
    Ok(stored)
}

fn decrypt_with_key(key: &[u8; 32], stored: &[u8]) -> Result<String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(crypto_error)?;
    if stored.len() <= NONCE_LENGTH {
        return Err(crypto_error("ciphertext is too short"));
    }
    let (nonce_bytes, ciphertext) = stored.split_at(NONCE_LENGTH);
    let nonce_array: [u8; NONCE_LENGTH] = nonce_bytes.try_into().map_err(crypto_error)?;
    let nonce = Nonce::from(nonce_array);
    let plaintext = cipher.decrypt(&nonce, ciphertext).map_err(crypto_error)?;
    String::from_utf8(plaintext).map_err(crypto_error)
}

async fn encryption_key(state: &AppState) -> Result<[u8; 32]> {
    let mut transaction = state.db()?.pool().begin().await?;
    let current: Option<String> = settings::get(&mut *transaction, KEY_SETTING).await?;
    if current.is_none() {
        let mut key = [0_u8; 32];
        OsRng.try_fill_bytes(&mut key).map_err(crypto_error)?;
        let encoded = URL_SAFE_NO_PAD.encode(key);
        sqlx::query(
            "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
        )
        .bind(KEY_SETTING)
        .bind(json!(encoded))
        .execute(&mut *transaction)
        .await?;
    }
    let saved: String = settings::get(&mut *transaction, KEY_SETTING)
        .await?
        .ok_or_else(|| crypto_error("encryption key setting was not stored"))?;
    transaction.commit().await?;
    let decoded = URL_SAFE_NO_PAD.decode(saved).map_err(crypto_error)?;
    decoded.try_into().map_err(crypto_error)
}

fn crypto_error(source: impl Debug) -> Error {
    tracing::error!(error = ?source, "connection secret processing failed");
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "secret_crypto_failed",
        message: "stored connection secret could not be processed".to_owned(),
        hint: "Check the server settings and retry.",
    }
}

#[cfg(test)]
mod tests {
    use super::{decrypt_with_key, encrypt_with_key};

    #[test]
    fn encrypted_values_require_the_original_key_and_nonce() {
        let key = [7_u8; 32];
        let ciphertext = encrypt_with_key(&key, "upstream secret").unwrap();
        assert_ne!(ciphertext, b"upstream secret");
        assert_eq!(
            decrypt_with_key(&key, &ciphertext).unwrap(),
            "upstream secret"
        );
        assert!(decrypt_with_key(&[1_u8; 32], &ciphertext).is_err());
        assert!(decrypt_with_key(&key, &[0_u8; 8]).is_err());
    }
}
