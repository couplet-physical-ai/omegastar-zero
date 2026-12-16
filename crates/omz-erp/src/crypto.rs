//! AES-256-GCM for the ERP secrets kept in the database, the HMAC check of ERP webhooks and random tokens.

use std::fmt::Display;

use axum::http::StatusCode;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use omz_core::{AppState, Error, Result, settings};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::json;

const KEY_SETTING: &str = "erp.encryption_key";

pub(crate) async fn encrypt(state: &AppState, plaintext: &[u8]) -> Result<Vec<u8>> {
    seal(&server_key(state).await?, plaintext)
}

pub(crate) async fn decrypt(state: &AppState, encrypted: &[u8]) -> Result<Vec<u8>> {
    open(&server_key(state).await?, encrypted)
}

async fn server_key(state: &AppState) -> Result<[u8; 32]> {
    let pool = state.db()?.pool();
    if let Some(encoded) = settings::get::<String>(pool, KEY_SETTING).await? {
        return decode_key(&encoded);
    }
    sqlx::query(
        "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
    )
    .bind(KEY_SETTING)
    .bind(json!(STANDARD.encode(random::<32>()?)))
    .execute(pool)
    .await?;
    let encoded = settings::get::<String>(pool, KEY_SETTING)
        .await?
        .ok_or_else(|| failure("the encryption key was not stored"))?;
    decode_key(&encoded)
}

fn decode_key(encoded: &str) -> Result<[u8; 32]> {
    STANDARD
        .decode(encoded)
        .map_err(|error| failed_with("the encryption key is not base64", error))?
        .try_into()
        .map_err(|bytes: Vec<u8>| {
            failure(&format!(
                "the encryption key is {} bytes, not 32",
                bytes.len()
            ))
        })
}

fn cipher(key: &[u8; 32]) -> Result<LessSafeKey> {
    UnboundKey::new(&AES_256_GCM, key)
        .map(LessSafeKey::new)
        .map_err(|rejected| failed_with("cannot load the encryption key", rejected))
}

pub(crate) fn seal(key: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>> {
    let nonce = random::<NONCE_LEN>()?;
    let mut sealed = plaintext.to_vec();
    cipher(key)?
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::empty(),
            &mut sealed,
        )
        .map_err(|unspecified| failed_with("encryption failed", unspecified))?;
    let mut out = nonce.to_vec();
    out.append(&mut sealed);
    Ok(out)
}

pub(crate) fn open(key: &[u8; 32], encrypted: &[u8]) -> Result<Vec<u8>> {
    let (nonce, sealed) = encrypted
        .split_at_checked(NONCE_LEN)
        .ok_or_else(|| failure("the encrypted value is too short"))?;
    let nonce: [u8; NONCE_LEN] = nonce
        .try_into()
        .map_err(|error| failed_with("the nonce is malformed", error))?;
    let mut buffer = sealed.to_vec();
    let plain = cipher(key)?
        .open_in_place(
            Nonce::assume_unique_for_key(nonce),
            Aad::empty(),
            &mut buffer,
        )
        .map_err(|unspecified| failed_with("decryption failed", unspecified))?;
    Ok(plain.to_vec())
}

pub(crate) fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0_u8; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|unspecified| failed_with("the system random generator failed", unspecified))?;
    Ok(bytes)
}

/// 32 random bytes as URL-safe base64: passwords and webhook secrets.
pub(crate) fn token() -> Result<String> {
    Ok(URL_SAFE_NO_PAD.encode(random::<32>()?))
}

/// Whether `signature` (base64) is the HMAC-SHA256 of `body` under `secret`, in constant time.
pub(crate) fn signed(secret: &str, body: &[u8], signature: &str) -> bool {
    let Ok(tag) = STANDARD.decode(signature.trim()) else {
        return false;
    };
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    hmac::verify(&key, body, &tag).is_ok()
}

/// [`failure`] with its cause after the message.
pub(crate) fn failed_with(message: &str, cause: impl Display) -> Error {
    failure(&format!("{message}: {cause}"))
}

fn failure(message: &str) -> Error {
    tracing::error!(message, "ERP secret handling failed");
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "erp_encryption_failed",
        message: format!("ERP secret handling failed: {message}"),
        hint: "Check the server log and the erp.encryption_key setting.",
    }
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use ring::hmac;

    use super::{decode_key, open, random, seal, signed, token};

    #[test]
    fn sealed_values_round_trip_and_reject_tampering() {
        let key = [7_u8; 32];
        let first = seal(&key, b"key:secret").unwrap();
        let second = seal(&key, b"key:secret").unwrap();
        assert_ne!(first, second);
        assert_eq!(open(&key, &first).unwrap(), b"key:secret");
        let mut tampered = first.clone();
        tampered[14] ^= 1;
        assert!(open(&key, &tampered).is_err());
        assert!(open(&[8_u8; 32], &first).is_err());
        assert!(open(&key, &first[..11]).is_err());
    }

    #[test]
    fn keys_must_be_32_bytes_of_base64() {
        assert_eq!(
            decode_key(&STANDARD.encode([3_u8; 32])).unwrap(),
            [3_u8; 32]
        );
        assert!(decode_key(&STANDARD.encode([3_u8; 31])).is_err());
        assert!(decode_key("***").is_err());
    }

    #[test]
    fn tokens_are_random_and_url_safe() {
        let (one, two) = (token().unwrap(), token().unwrap());
        assert_ne!(one, two);
        assert_eq!(one.len(), 43);
        assert!(
            one.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        );
        assert_ne!(random::<16>().unwrap(), random::<16>().unwrap());
    }

    #[test]
    fn webhook_signatures_are_checked() {
        let body = br#"{"event": "erp.bill.submitted"}"#;
        let key = hmac::Key::new(hmac::HMAC_SHA256, b"s3cret");
        let good = STANDARD.encode(hmac::sign(&key, body).as_ref());
        assert!(signed("s3cret", body, &good));
        assert!(signed("s3cret", body, &format!(" {good}\n")));
        assert!(!signed("other", body, &good));
        assert!(!signed("s3cret", b"{}", &good));
        assert!(!signed("s3cret", body, "not base64!"));
        assert!(!signed("s3cret", body, ""));
    }
}
