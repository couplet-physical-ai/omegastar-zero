use std::fmt::Debug;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::http::StatusCode;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use omz_core::{Error, Result, settings};
use serde_json::json;
use sqlx::PgPool;

const KEY_SETTING: &str = "notify.encryption_key";
const NONCE_LENGTH: usize = 12;

/// `plaintext` sealed with the module's server key, as base64 of nonce and ciphertext.
pub(crate) async fn seal(pool: &PgPool, plaintext: &[u8]) -> Result<String> {
    let cipher = cipher(pool).await?;
    let nonce = random::<NONCE_LENGTH>()?;
    let mut sealed = nonce.to_vec();
    sealed.extend(
        cipher
            .encrypt(Nonce::from_slice(&nonce), plaintext)
            .map_err(failed)?,
    );
    Ok(STANDARD.encode(sealed))
}

pub(crate) async fn open(pool: &PgPool, sealed: &str) -> Result<Vec<u8>> {
    let bytes = STANDARD.decode(sealed).map_err(failed)?;
    let (nonce, ciphertext) = bytes
        .split_at_checked(NONCE_LENGTH)
        .ok_or_else(|| failed("sealed value too short"))?;
    cipher(pool)
        .await?
        .decrypt(Nonce::from_slice(nonce), ciphertext)
        .map_err(failed)
}

async fn cipher(pool: &PgPool) -> Result<Aes256Gcm> {
    if settings::get::<String>(pool, KEY_SETTING).await?.is_none() {
        sqlx::query(
            "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
        )
        .bind(KEY_SETTING)
        .bind(json!(STANDARD.encode(random::<32>()?)))
        .execute(pool)
        .await?;
    }
    let encoded = settings::get::<String>(pool, KEY_SETTING)
        .await?
        .ok_or_else(|| failed("no server key"))?;
    let key = STANDARD.decode(encoded).map_err(failed)?;
    Aes256Gcm::new_from_slice(&key).map_err(failed)
}

pub(crate) fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0_u8; N];
    getrandom::fill(&mut bytes).map_err(failed)?;
    Ok(bytes)
}

fn failed(source: impl Debug) -> Error {
    tracing::error!(error = ?source, "notification secret encryption failed");
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "notify_encryption_failed",
        message: "the stored push key cannot be read or written".to_owned(),
        hint: "Save the Apple push key again under Settings, Notifications.",
    }
}

#[cfg(test)]
mod tests {
    use super::random;

    #[test]
    fn random_bytes_differ_each_time() {
        let (first, second) = (random::<32>().unwrap(), random::<32>().unwrap());
        assert_ne!(first, second);
    }
}
