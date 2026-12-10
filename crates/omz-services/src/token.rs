//! The `X-Omz-Actor` token: a 60-second `EdDSA` JWT that tells a service who is calling, and the JWKS
//! that verifies it.

use std::collections::HashMap;
use std::fmt::Debug;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};

use axum::http::StatusCode;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use chrono::Utc;
use omz_core::{AppState, Error, Result, settings};
use ring::digest::{SHA256, digest};
use ring::rand::SystemRandom;
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::crypto::{decrypt, encrypt};

const KEY_SETTING: &str = "services.actor_key";
/// Seconds an actor token is valid.
pub const LIFETIME: i64 = 60;
/// The `iss` claim of every actor token.
pub const ISSUER: &str = "omegastar-zero";

/// Signing keys per database, so each server keeps one key for its life.
static KEYS: LazyLock<Mutex<HashMap<String, Arc<Signer>>>> = LazyLock::new(Mutex::default);

/// Who calls a service, as the claims of the actor token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Claims {
    pub iss: String,
    /// The module id.
    pub aud: String,
    /// The person's id.
    pub sub: Uuid,
    pub email: String,
    pub name: String,
    /// The caller's permissions of this module only.
    pub permissions: Vec<String>,
    /// `user`, `api_key` or `agent`.
    pub actor_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_id: Option<Uuid>,
    pub iat: i64,
    pub exp: i64,
    pub jti: Uuid,
}

#[derive(Debug, Serialize, Deserialize)]
struct StoredKey {
    kid: String,
    /// The PKCS#8 document, encrypted, in standard base64.
    sealed: String,
}

/// One Ed25519 key with its id.
#[derive(Debug)]
pub(crate) struct Signer {
    kid: String,
    pair: Ed25519KeyPair,
}

impl Signer {
    fn from_pkcs8(pkcs8: &[u8]) -> Result<Self> {
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8).map_err(key_error)?;
        let kid = hex::encode(digest(&SHA256, pair.public_key().as_ref()))
            .chars()
            .take(16)
            .collect();
        Ok(Self { kid, pair })
    }

    /// `header.payload.signature` for `claims`.
    pub(crate) fn sign(&self, claims: &Claims) -> Result<String> {
        let header = json!({"alg": "EdDSA", "typ": "JWT", "kid": self.kid});
        let head = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header)?);
        let body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims)?);
        let input = format!("{head}.{body}");
        let signature = URL_SAFE_NO_PAD.encode(self.pair.sign(input.as_bytes()));
        Ok(format!("{input}.{signature}"))
    }

    /// The public key as a JSON Web Key Set.
    pub(crate) fn jwks(&self) -> Value {
        json!({"keys": [{
            "kty": "OKP",
            "crv": "Ed25519",
            "alg": "EdDSA",
            "use": "sig",
            "kid": self.kid,
            "x": URL_SAFE_NO_PAD.encode(self.pair.public_key().as_ref()),
        }]})
    }
}

/// Claims for a call to module `module` that expire [`LIFETIME`] seconds from now.
pub(crate) fn claims(module: &str, who: Who, permissions: Vec<String>) -> Claims {
    let now = Utc::now().timestamp();
    Claims {
        iss: ISSUER.to_owned(),
        aud: module.to_owned(),
        sub: who.id,
        email: who.email,
        name: who.name,
        permissions,
        actor_type: who.kind.to_owned(),
        key_id: who.key_id,
        iat: now,
        exp: now + LIFETIME,
        jti: Uuid::now_v7(),
    }
}

/// The person behind a call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Who {
    pub(crate) id: Uuid,
    pub(crate) email: String,
    pub(crate) name: String,
    pub(crate) kind: &'static str,
    pub(crate) key_id: Option<Uuid>,
}

/// The server's signing key, made and stored (encrypted) on first use.
pub(crate) async fn signer(state: &AppState) -> Result<Arc<Signer>> {
    let pool = state.db()?.pool();
    let options = pool.connect_options();
    let place = format!(
        "{}:{}/{}",
        options.get_host(),
        options.get_port(),
        options.get_database().unwrap_or_default()
    );
    if let Some(found) = cache().get(&place) {
        return Ok(Arc::clone(found));
    }
    let signer = Arc::new(load(state).await?);
    cache().insert(place, Arc::clone(&signer));
    Ok(signer)
}

fn cache() -> MutexGuard<'static, HashMap<String, Arc<Signer>>> {
    KEYS.lock().unwrap_or_else(PoisonError::into_inner)
}

async fn load(state: &AppState) -> Result<Signer> {
    let pool = state.db()?.pool();
    if let Some(stored) = settings::get::<StoredKey>(pool, KEY_SETTING).await? {
        let sealed = STANDARD.decode(stored.sealed).map_err(key_error)?;
        return Signer::from_pkcs8(&decrypt(state, &sealed).await?);
    }
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).map_err(key_error)?;
    let signer = Signer::from_pkcs8(pkcs8.as_ref())?;
    let stored = StoredKey {
        kid: signer.kid.clone(),
        sealed: STANDARD.encode(encrypt(state, pkcs8.as_ref()).await?),
    };
    sqlx::query(
        "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
    )
    .bind(KEY_SETTING)
    .bind(serde_json::to_value(&stored)?)
    .execute(pool)
    .await?;
    let kept: StoredKey = settings::get(pool, KEY_SETTING)
        .await?
        .ok_or_else(|| key_error("the key was not stored"))?;
    if kept.kid == signer.kid {
        Ok(signer)
    } else {
        let sealed = STANDARD.decode(kept.sealed).map_err(key_error)?;
        Signer::from_pkcs8(&decrypt(state, &sealed).await?)
    }
}

fn key_error(source: impl Debug) -> Error {
    tracing::error!(error = ?source, "actor signing key failed");
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "actor_key_failed",
        message: "the key that signs actor tokens could not be loaded".to_owned(),
        hint: "Check the server log.",
    }
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use ring::rand::SystemRandom;
    use ring::signature::{ED25519, Ed25519KeyPair, UnparsedPublicKey};
    use serde_json::Value;
    use uuid::Uuid;

    use super::{Claims, LIFETIME, Signer, Who, claims};

    fn signer() -> Signer {
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        Signer::from_pkcs8(pkcs8.as_ref()).unwrap()
    }

    fn who() -> Who {
        Who {
            id: Uuid::from_u128(5),
            email: "ada@example.com".into(),
            name: "Ada".into(),
            kind: "api_key",
            key_id: Some(Uuid::from_u128(9)),
        }
    }

    /// Verifies `token` against the JWKS the way a service does and returns its claims.
    fn verify(jwks: &Value, token: &str) -> Option<Claims> {
        let mut parts = token.split('.');
        let (head, body, signature) = (parts.next()?, parts.next()?, parts.next()?);
        let header: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(head).ok()?).ok()?;
        let key = jwks["keys"]
            .as_array()?
            .iter()
            .find(|k| k["kid"] == header["kid"])?;
        assert_eq!(header["alg"], "EdDSA");
        let x = URL_SAFE_NO_PAD.decode(key["x"].as_str()?).ok()?;
        UnparsedPublicKey::new(&ED25519, x)
            .verify(
                format!("{head}.{body}").as_bytes(),
                &URL_SAFE_NO_PAD.decode(signature).ok()?,
            )
            .ok()?;
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(body).ok()?).ok()
    }

    #[test]
    fn tokens_verify_against_the_jwks_of_their_key_only() {
        let key = signer();
        let claims = claims("hello", who(), vec!["hello:read".into()]);
        let token = key.sign(&claims).unwrap();
        assert_eq!(verify(&key.jwks(), &token), Some(claims));
        assert_eq!(verify(&signer().jwks(), &token), None);
        let tampered = token.replacen('.', ".e30", 1);
        assert_eq!(verify(&key.jwks(), &tampered), None);
        assert_eq!(key.jwks()["keys"][0]["kid"].as_str().unwrap().len(), 16);
    }

    #[test]
    fn claims_name_the_module_and_expire_in_a_minute() {
        let made = claims("hello", who(), vec!["hello:read".into()]);
        assert_eq!(made.aud, "hello");
        assert_eq!(made.iss, "omegastar-zero");
        assert_eq!(made.exp - made.iat, LIFETIME);
        assert_eq!(made.actor_type, "api_key");
        assert_eq!(made.key_id, Some(Uuid::from_u128(9)));
        assert_eq!(made.sub, Uuid::from_u128(5));
        assert!((chrono::Utc::now().timestamp() - made.iat).abs() <= 1);
        assert_ne!(made.jti, claims("hello", who(), vec![]).jti);
    }
}
