use std::collections::HashMap;
use std::fmt::Debug;
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::Duration;

use axum::http::StatusCode;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use omz_core::{Error, Result, settings};
use reqwest::Client;
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgPool;
use tracing::debug;
use utoipa::ToSchema;

use crate::crypto;
use crate::model::Environment;

/// Settings key of the Apple push configuration.
pub(crate) const CONFIG_SETTING: &str = "notify.apns";
/// Settings key that replaces Apple's gateway URL, for a local mock.
pub const URL_SETTING: &str = "notify.apns_url";
const PRODUCTION: &str = "https://api.push.apple.com";
const SANDBOX: &str = "https://api.sandbox.push.apple.com";
/// Apple accepts a provider token for an hour and refuses refreshes more often than every 20 minutes.
const TOKEN_LIFETIME: i64 = 50 * 60;

/// The Apple push configuration as stored, with the `.p8` key sealed.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Stored {
    pub(crate) team_id: String,
    pub(crate) key_id: String,
    pub(crate) bundle_id: String,
    pub(crate) environment: Environment,
    pub(crate) key: Option<String>,
}

/// The Apple push configuration as admins see it; the key never leaves the server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub(crate) struct ApnsView {
    pub(crate) team_id: String,
    pub(crate) key_id: String,
    pub(crate) bundle_id: String,
    pub(crate) environment: Environment,
    /// Whether a team id, key id and key are all set.
    pub(crate) configured: bool,
}

impl Stored {
    pub(crate) fn configured(&self) -> bool {
        !self.team_id.is_empty() && !self.key_id.is_empty() && self.key.is_some()
    }

    pub(crate) fn view(&self) -> ApnsView {
        ApnsView {
            team_id: self.team_id.clone(),
            key_id: self.key_id.clone(),
            bundle_id: self.bundle_id.clone(),
            environment: self.environment,
            configured: self.configured(),
        }
    }
}

pub(crate) async fn stored(pool: &PgPool) -> Result<Stored> {
    Ok(settings::get(pool, CONFIG_SETTING)
        .await?
        .unwrap_or_default())
}

/// Signs APNs provider tokens with an Apple `.p8` key.
#[derive(Debug)]
pub(crate) struct Signer {
    team_id: String,
    key_id: String,
    pair: EcdsaKeyPair,
}

impl Signer {
    /// Reads a PEM PKCS#8 P-256 key, as Apple hands it out in the `.p8` file.
    pub(crate) fn new(team_id: &str, key_id: &str, pem: &str) -> Result<Self> {
        let body: String = pem
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with("-----"))
            .collect();
        let der = STANDARD.decode(body).map_err(bad_key)?;
        let pair =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &der, &SystemRandom::new())
                .map_err(bad_key)?;
        Ok(Self {
            team_id: team_id.to_owned(),
            key_id: key_id.to_owned(),
            pair,
        })
    }

    /// The ES256 JWT Apple expects as `authorization: bearer`, issued at `issued_at` (Unix seconds).
    pub(crate) fn token(&self, issued_at: i64) -> Result<String> {
        let header =
            URL_SAFE_NO_PAD.encode(json!({"alg": "ES256", "kid": self.key_id}).to_string());
        let claims =
            URL_SAFE_NO_PAD.encode(json!({"iss": self.team_id, "iat": issued_at}).to_string());
        let input = format!("{header}.{claims}");
        let signature = self
            .pair
            .sign(&SystemRandom::new(), input.as_bytes())
            .map_err(bad_key)?;
        Ok(format!(
            "{input}.{}",
            URL_SAFE_NO_PAD.encode(signature.as_ref())
        ))
    }
}

#[derive(Debug)]
struct Cached {
    issued_at: i64,
    token: String,
}

/// Team id, key id and public key of a [`Signer`].
type SignerKey = (String, String, Vec<u8>);

static TOKENS: LazyLock<Mutex<HashMap<SignerKey, Cached>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// A provider token for `signer`, reused for 50 minutes while the team, key id and key stay the same.
pub(crate) fn provider_token(signer: &Signer, now: i64) -> Result<String> {
    let mut tokens = TOKENS.lock().unwrap_or_else(PoisonError::into_inner);
    let key = (
        signer.team_id.clone(),
        signer.key_id.clone(),
        signer.pair.public_key().as_ref().to_vec(),
    );
    if let Some(cached) = tokens
        .get(&key)
        .filter(|cached| now - cached.issued_at < TOKEN_LIFETIME)
    {
        return Ok(cached.token.clone());
    }
    let token = signer.token(now)?;
    tokens.insert(
        key,
        Cached {
            issued_at: now,
            token: token.clone(),
        },
    );
    Ok(token)
}

/// Apple's gateway for `environment`, or the configured override.
pub(crate) fn gateway(override_url: Option<&str>, environment: Environment) -> String {
    match override_url {
        Some(url) => url.trim_end_matches('/').to_owned(),
        None => match environment {
            Environment::Production => PRODUCTION.to_owned(),
            Environment::Sandbox => SANDBOX.to_owned(),
        },
    }
}

/// How one device push went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Outcome {
    Sent,
    /// Apple says the token is dead; the device is forgotten.
    Gone {
        status: u16,
        reason: String,
    },
    Failed {
        status: Option<u16>,
        reason: String,
    },
}

/// Sorts Apple's answer: 200 sent, 410 or a bad token gone, anything else failed.
pub(crate) fn outcome(status: u16, body: &str) -> Outcome {
    let reason = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|value| value.get("reason")?.as_str().map(str::to_owned))
        .unwrap_or_default();
    match (status, reason.as_str()) {
        (200, _) => Outcome::Sent,
        (410, _) | (400, "BadDeviceToken" | "Unregistered") => Outcome::Gone { status, reason },
        _ => Outcome::Failed {
            status: Some(status),
            reason,
        },
    }
}

/// One alert push to the device with `token`.
#[derive(Debug)]
pub(crate) struct Push<'a> {
    pub(crate) base: &'a str,
    pub(crate) token: &'a str,
    pub(crate) topic: &'a str,
    pub(crate) bearer: &'a str,
    pub(crate) payload: &'a Value,
}

pub(crate) async fn send(client: &Client, push: &Push<'_>) -> Outcome {
    let sent = client
        .post(format!("{}/3/device/{}", push.base, push.token))
        .bearer_auth(push.bearer)
        .header("apns-topic", push.topic)
        .header("apns-push-type", "alert")
        .header("apns-priority", "10")
        .json(push.payload)
        .send()
        .await;
    match sent {
        Ok(response) => {
            let status = response.status().as_u16();
            let body = response.text().await.unwrap_or_default();
            outcome(status, &body)
        }
        Err(error) => Outcome::Failed {
            status: None,
            reason: error.to_string(),
        },
    }
}

static CLIENT: Mutex<Option<Client>> = Mutex::new(None);

/// The HTTP/2 client every push goes through, built once.
pub(crate) fn client() -> Result<Client> {
    let mut slot = CLIENT.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(client) = slot.as_ref() {
        return Ok(client.clone());
    }
    let client = Client::builder()
        .http2_prior_knowledge()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(Error::HttpClient)?;
    *slot = Some(client.clone());
    Ok(client)
}

/// The sealed key, opened for signing; `None` while push is not configured.
pub(crate) async fn signer(pool: &PgPool, stored: &Stored) -> Result<Option<Signer>> {
    let Some(sealed) = stored.key.as_deref().filter(|_| stored.configured()) else {
        return Ok(None);
    };
    let pem = String::from_utf8(crypto::open(pool, sealed).await?).map_err(bad_key)?;
    Signer::new(&stored.team_id, &stored.key_id, &pem).map(Some)
}

fn bad_key(source: impl Debug) -> Error {
    debug!(error = ?source, "cannot use the Apple push key");
    Error::Domain {
        status: StatusCode::BAD_REQUEST,
        code: "invalid_apns_key",
        message: "the key is not an Apple push .p8 key".to_owned(),
        hint: "Paste the whole AuthKey_XXXXXXXXXX.p8 file, including the BEGIN and END lines.",
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use base64::Engine;
    use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
    use ring::rand::SystemRandom;
    use ring::signature::{
        ECDSA_P256_SHA256_FIXED, ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair,
        UnparsedPublicKey,
    };
    use serde_json::{Value, json};

    use super::{Outcome, Signer, Stored, gateway, outcome, provider_token};
    use crate::model::Environment;

    #[test]
    fn push_is_configured_only_with_team_key_id_and_key() {
        let full = Stored {
            team_id: "TEAM123456".into(),
            key_id: "KEY1234567".into(),
            bundle_id: String::new(),
            environment: Environment::Sandbox,
            key: Some("sealed".into()),
        };
        assert!(full.configured());
        let missing = [
            Stored {
                team_id: String::new(),
                ..full.clone()
            },
            Stored {
                key_id: String::new(),
                ..full.clone()
            },
            Stored { key: None, ..full },
        ];
        for stored in missing {
            assert!(!stored.configured(), "{stored:?}");
            assert!(!stored.view().configured);
        }
    }

    /// A fresh `.p8`-style PEM key and its public key.
    pub(crate) fn p8() -> (String, Vec<u8>) {
        let rng = SystemRandom::new();
        let der = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let pair =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, der.as_ref(), &rng).unwrap();
        let body = STANDARD.encode(der.as_ref());
        let lines: Vec<String> = body
            .as_bytes()
            .chunks(64)
            .map(|chunk| String::from_utf8_lossy(chunk).into_owned())
            .collect();
        let pem = format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
            lines.join("\n")
        );
        (pem, pair.public_key().as_ref().to_vec())
    }

    /// Checks an ES256 provider token against `public` and returns its header and claims.
    pub(crate) fn verify(token: &str, public: &[u8]) -> (Value, Value) {
        let parts: Vec<&str> = token.split('.').collect();
        assert_eq!(parts.len(), 3, "{token}");
        let signature = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
        let signed = format!("{}.{}", parts[0], parts[1]);
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, public)
            .verify(signed.as_bytes(), &signature)
            .unwrap();
        let decode = |part: &str| -> Value {
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(part).unwrap()).unwrap()
        };
        (decode(parts[0]), decode(parts[1]))
    }

    #[test]
    fn provider_tokens_are_es256_jwts_apple_can_verify() {
        let (pem, public) = p8();
        let signer = Signer::new("TEAM123456", "KEY1234567", &pem).unwrap();
        let (header, claims) = verify(&signer.token(1_765_000_000).unwrap(), &public);
        assert_eq!(header, json!({"alg": "ES256", "kid": "KEY1234567"}));
        assert_eq!(claims, json!({"iss": "TEAM123456", "iat": 1_765_000_000}));
    }

    #[test]
    fn only_p256_pkcs8_keys_are_accepted() {
        let not_a_key = format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----",
            STANDARD.encode([7_u8; 64])
        );
        for pem in ["", "not base64 at all", not_a_key.as_str()] {
            assert!(Signer::new("T", "K", pem).is_err(), "{pem}");
        }
    }

    #[test]
    fn provider_tokens_are_reused_for_fifty_minutes_per_key() {
        let (pem, _) = p8();
        let first = Signer::new("TEAMCACHE1", "KEYA", &pem).unwrap();
        let other = Signer::new("TEAMCACHE1", "KEYB", &pem).unwrap();
        let (replaced, public) = p8();
        let new_key = Signer::new("TEAMCACHE1", "KEYA", &replaced).unwrap();
        let start = provider_token(&first, 1_000).unwrap();
        assert_eq!(provider_token(&first, 1_000 + 2_999).unwrap(), start);
        assert_ne!(provider_token(&other, 1_000).unwrap(), start);
        let after_replace = provider_token(&new_key, 1_000 + 1).unwrap();
        assert_ne!(after_replace, start);
        verify(&after_replace, &public);
        let renewed = provider_token(&first, 1_000 + 3_000).unwrap();
        assert_ne!(renewed, start);
        assert_eq!(provider_token(&first, 1_000 + 3_001).unwrap(), renewed);
    }

    #[test]
    fn devices_pick_apples_gateway_unless_overridden() {
        assert_eq!(
            gateway(None, Environment::Production),
            "https://api.push.apple.com"
        );
        assert_eq!(
            gateway(None, Environment::Sandbox),
            "https://api.sandbox.push.apple.com"
        );
        assert_eq!(
            gateway(Some("http://127.0.0.1:8444/"), Environment::Sandbox),
            "http://127.0.0.1:8444"
        );
    }

    #[test]
    fn apples_answers_sort_into_sent_gone_and_failed() {
        let gone = |status, reason: &str| Outcome::Gone {
            status,
            reason: reason.to_owned(),
        };
        let failed = |status, reason: &str| Outcome::Failed {
            status: Some(status),
            reason: reason.to_owned(),
        };
        let cases = [
            (200, "", Outcome::Sent),
            (
                410,
                r#"{"reason":"Unregistered"}"#,
                gone(410, "Unregistered"),
            ),
            (
                400,
                r#"{"reason":"BadDeviceToken"}"#,
                gone(400, "BadDeviceToken"),
            ),
            (
                400,
                r#"{"reason":"Unregistered"}"#,
                gone(400, "Unregistered"),
            ),
            (400, r#"{"reason":"BadTopic"}"#, failed(400, "BadTopic")),
            (
                403,
                r#"{"reason":"InvalidProviderToken"}"#,
                failed(403, "InvalidProviderToken"),
            ),
            (500, "oops", failed(500, "")),
        ];
        for (status, body, expected) in cases {
            assert_eq!(outcome(status, body), expected, "{status} {body}");
        }
    }
}
