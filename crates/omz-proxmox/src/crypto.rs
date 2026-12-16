//! Token secrets at rest: AES-256-GCM under a server key kept in the settings, and random values.

use std::fmt::Debug;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::http::StatusCode;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use omz_core::{Error, Result, settings};
use rand_core::{OsRng, RngCore};
use serde_json::json;
use sqlx::PgPool;
use tracing::error;

const KEY_SETTING: &str = "proxmox.secret_key";
const NONCE: usize = 12;

pub(crate) fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0_u8; N];
    OsRng.try_fill_bytes(&mut bytes).map_err(failed)?;
    Ok(bytes)
}

pub(crate) async fn encrypt(pool: &PgPool, plain: &[u8]) -> Result<Vec<u8>> {
    seal(&server_key(pool).await?, plain)
}

pub(crate) async fn decrypt(pool: &PgPool, stored: &[u8]) -> Result<Vec<u8>> {
    open(&server_key(pool).await?, stored)
}

fn seal(key: &[u8; 32], plain: &[u8]) -> Result<Vec<u8>> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(failed)?;
    let nonce = random::<NONCE>()?;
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

async fn server_key(pool: &PgPool) -> Result<[u8; 32]> {
    sqlx::query(
        "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
    )
    .bind(KEY_SETTING)
    .bind(json!(URL_SAFE_NO_PAD.encode(random::<32>()?)))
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
    error!(error = ?source, "Proxmox token secret processing failed");
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "proxmox_secret_failed",
        message: "a stored Proxmox token secret could not be processed".to_owned(),
        hint: "Check the server log.",
    }
}

#[cfg(test)]
mod tests {
    use super::{open, seal};

    #[test]
    fn sealed_secrets_open_only_with_their_key() {
        let key = [3_u8; 32];
        let sealed = seal(&key, b"3f1c-secret").unwrap();
        assert!(!sealed.windows(11).any(|w| w == b"3f1c-secret"));
        assert_eq!(open(&key, &sealed).unwrap(), b"3f1c-secret");
        assert_ne!(seal(&key, b"3f1c-secret").unwrap(), sealed);
        assert!(open(&[4_u8; 32], &sealed).is_err());
        assert!(open(&key, &sealed[..8]).is_err());
    }
}
