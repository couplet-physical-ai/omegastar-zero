use std::fmt::Debug;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use axum::http::StatusCode;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use omz_core::{Error, Result, settings};
use reqwest::Client;
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair};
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
    team_id: String,
    key_id: String,
    issued_at: i64,
    token: String,
}

static TOKEN: Mutex<Option<Cached>> = Mutex::new(None);

/// A provider token for `signer`, reused for 50 minutes.
pub(crate) fn provider_token(signer: &Signer, now: i64) -> Result<String> {
    let mut cache = TOKEN.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(cached) = cache.as_ref().filter(|c| {
        c.team_id == signer.team_id
            && c.key_id == signer.key_id
            && now - c.issued_at < TOKEN_LIFETIME
    }) {
        return Ok(cached.token.clone());
    }
    let token = signer.token(now)?;
    *cache = Some(Cached {
        team_id: signer.team_id.clone(),
        key_id: signer.key_id.clone(),
        issued_at: now,
        token: token.clone(),
    });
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
