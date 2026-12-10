//! Secrets at rest: AES-256-GCM under a server key kept in the settings, and random values.

use std::fmt::Debug;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::http::StatusCode;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use omz_core::{AppState, Error, Result, settings};
use rand_core::{OsRng, RngCore};
use serde_json::json;
use tracing::error;

const KEY_SETTING: &str = "services.secret_key";
const NONCE: usize = 12;

/// `bytes` random bytes as lowercase hex.
pub(crate) fn random_hex(bytes: usize) -> Result<String> {
    let mut buffer = vec![0_u8; bytes];
    OsRng.try_fill_bytes(&mut buffer).map_err(failed)?;
    Ok(hex::encode(buffer))
}

pub(crate) async fn encrypt(state: &AppState, plain: &[u8]) -> Result<Vec<u8>> {
    seal(&server_key(state).await?, plain)
}

pub(crate) async fn decrypt(state: &AppState, stored: &[u8]) -> Result<Vec<u8>> {
    open(&server_key(state).await?, stored)
}

fn seal(key: &[u8; 32], plain: &[u8]) -> Result<Vec<u8>> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(failed)?;
    let mut nonce = [0_u8; NONCE];
    OsRng.try_fill_bytes(&mut nonce).map_err(failed)?;
    let sealed = cipher.encrypt(&Nonce::from(nonce), plain).map_err(failed)?;
    Ok([nonce.as_slice(), &sealed].concat())
}

fn open(key: &[u8; 32], stored: &[u8]) -> Result<Vec<u8>> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(failed)?;
    let (nonce, sealed) = stored
        .split_at_checked(NONCE)
        .ok_or_else(|| failed("too short"))?;
    let nonce: [u8; NONCE] = nonce.try_into().map_err(failed)?;
    cipher.decrypt(&Nonce::from(nonce), sealed).map_err(failed)
}

async fn server_key(state: &AppState) -> Result<[u8; 32]> {
    let pool = state.db()?.pool();
    let mut key = [0_u8; 32];
    OsRng.try_fill_bytes(&mut key).map_err(failed)?;
    sqlx::query(
        "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
    )
    .bind(KEY_SETTING)
    .bind(json!(URL_SAFE_NO_PAD.encode(key)))
    .execute(pool)
    .await?;
    let saved: String = settings::get(pool, KEY_SETTING)
        .await?
        .ok_or_else(|| failed("no key stored"))?;
    URL_SAFE_NO_PAD
        .decode(saved)
        .map_err(failed)?
        .try_into()
        .map_err(failed)
}

fn failed(source: impl Debug) -> Error {
    error!(error = ?source, "service secret processing failed");
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "service_secret_failed",
        message: "a stored service secret could not be processed".to_owned(),
        hint: "Check the server log.",
    }
}

#[cfg(test)]
mod tests {
    use super::{open, random_hex, seal};

    #[test]
    fn sealed_values_open_only_with_their_key() {
        let key = [7_u8; 32];
        let sealed = seal(&key, b"hunter2").unwrap();
        assert_ne!(&sealed[12..], b"hunter2");
        assert_eq!(open(&key, &sealed).unwrap(), b"hunter2");
        assert!(open(&[8_u8; 32], &sealed).is_err());
        assert!(open(&key, &sealed[..11]).is_err());
        assert_ne!(seal(&key, b"hunter2").unwrap(), sealed);
    }

    #[test]
    fn random_hex_has_the_asked_length_and_varies() {
        let one = random_hex(16).unwrap();
        assert_eq!(one.len(), 32);
        assert!(one.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(one, random_hex(16).unwrap());
    }
}
