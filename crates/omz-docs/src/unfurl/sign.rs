//! The image proxy's signatures: previews never hand the browser a third-party image URL, only
//! `/api/v1/docs/unfurl/image?u=<url>&sig=<hmac>` paths this server signed, so the proxy is no open proxy.
//! The key is 32 random bytes made once per installation (migration 8021) and never leaves the database.

use std::fmt;

use omz_core::{AppState, Result};
use sha2::{Digest, Sha256};
use tokio::sync::OnceCell;
use url::form_urlencoded::byte_serialize;
use uuid::Uuid;

use super::policy;

/// The image route as a browser loads it.
pub const IMAGE_PATH: &str = "/api/v1/docs/unfurl/image";
/// Hex characters of the signature kept (192 bits).
pub const SIGNATURE_CHARS: usize = 48;
const SIGNATURE_DOMAIN: &[u8] = b"omz/docs-unfurl-image/v1\n";
const BLOCK: usize = 64;

/// The installation's proxy key.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Key([u8; 32]);

impl fmt::Debug for Key {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Key(***)")
    }
}

#[derive(Default)]
struct Loaded(OnceCell<Key>);

/// The proxy key: read once per process, made on first use.
pub async fn key(state: &AppState) -> Result<Key> {
    let loaded = state.extension(Loaded::default);
    loaded.0.get_or_try_init(|| load(state)).await.copied()
}

async fn load(state: &AppState) -> Result<Key> {
    let pool = state.db()?.pool();
    let fresh = Sha256::new()
        .chain_update(Uuid::new_v4().as_bytes())
        .chain_update(Uuid::new_v4().as_bytes())
        .finalize();
    sqlx::query(
        "INSERT INTO omz.docs_unfurl_key (id, key) VALUES (true, $1) ON CONFLICT (id) DO NOTHING",
    )
    .bind(fresh.as_slice())
    .execute(pool)
    .await?;
    let stored: Vec<u8> = sqlx::query_scalar("SELECT key FROM omz.docs_unfurl_key WHERE id")
        .fetch_one(pool)
        .await?;
    let bytes: [u8; 32] = stored.try_into().unwrap_or_else(|_| fresh.into());
    Ok(Key(bytes))
}

fn hmac(key: &Key, url: &str) -> [u8; 32] {
    let mut block = [0u8; BLOCK];
    block.iter_mut().zip(key.0).for_each(|(b, k)| *b = k);
    let pad = |byte: u8| block.map(|b| b ^ byte);
    let inner = Sha256::new()
        .chain_update(pad(0x36))
        .chain_update(SIGNATURE_DOMAIN)
        .chain_update(url.as_bytes())
        .finalize();
    Sha256::new()
        .chain_update(pad(0x5c))
        .chain_update(inner)
        .finalize()
        .into()
}

/// Lower-case hex of HMAC-SHA256(key, domain ‖ url), first 48 characters.
pub fn signature(key: &Key, url: &str) -> String {
    let mut sig = hex::encode(hmac(key, url));
    sig.truncate(SIGNATURE_CHARS);
    sig
}

/// True when `sig` is this server's signature of exactly `url`, compared in constant time.
pub fn verify(key: &Key, url: &str, sig: &str) -> bool {
    let want = signature(key, url);
    sig.len() == want.len()
        && sig
            .bytes()
            .zip(want.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// The same-origin path a browser loads for `url` (already checked and normalized by the policy).
pub fn proxied(key: &Key, url: &str) -> String {
    let u: String = byte_serialize(url.as_bytes()).collect();
    format!("{IMAGE_PATH}?u={u}&sig={}", signature(key, url))
}

/// The signed path for a raw URL, or `None` when the policy refuses it.
pub fn sign_url(key: &Key, raw: &str, blocked: &[&str]) -> Option<String> {
    let safe = policy::check(raw, blocked)?;
    Some(proxied(key, &safe.key))
}

#[cfg(test)]
mod tests {
    use crate::unfurl::policy::check;

    use super::{IMAGE_PATH, Key, SIGNATURE_CHARS, hmac, proxied, sign_url, signature, verify};

    #[test]
    fn hmac_matches_a_reference_and_signatures_verify_exactly() {
        let key = Key([7; 32]);
        let other = Key([8; 32]);
        let url = "https://cdn.example.com/a.png?x=1";
        let sig = signature(&key, url);
        assert_eq!(sig.len(), SIGNATURE_CHARS);
        assert!(verify(&key, url, &sig));
        assert!(!verify(&other, url, &sig));
        assert!(!verify(&key, "https://cdn.example.com/a.png?x=2", &sig));
        assert!(!verify(&key, url, sig.get(..47).unwrap()));
        assert!(!verify(&key, url, ""));
        let hex = hex::encode(hmac(&key, url));
        assert_eq!(
            hex,
            "71cd35fd195a933a55f98c57bfa0ea122f417e1ba4867ba66a3ab45516975aaa"
        );
        assert_eq!(format!("{key:?}"), "Key(***)");
    }

    #[test]
    fn signed_paths_carry_the_checked_url() {
        let key = Key([1; 32]);
        let path = sign_url(&key, "HTTPS://CDN.example.com/a.png?x=1&y=2", &[]).unwrap();
        assert!(path.starts_with(&format!("{IMAGE_PATH}?u=https%3A%2F%2Fcdn.example.com%2Fa")));
        assert_eq!(
            path,
            proxied(
                &key,
                &check("https://cdn.example.com/a.png?x=1&y=2", &[])
                    .unwrap()
                    .key
            )
        );
        assert_eq!(sign_url(&key, "http://127.0.0.1/x.png", &[]), None);
        assert_eq!(sign_url(&key, "data:image/png;base64,AAAA", &[]), None);
        assert_eq!(
            sign_url(
                &key,
                "https://work.example.com/x.png",
                &["work.example.com"]
            ),
            None
        );
    }
}
