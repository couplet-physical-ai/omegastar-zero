//! The ERP engine's state, kept in `omz.settings` with its secrets encrypted.

use axum::http::StatusCode;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use chrono::{DateTime, Utc};
use omz_core::{AppState, Error, Result, settings};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::crypto;

pub(crate) const ENGINE_SETTING: &str = "erp.engine";
/// Overrides the address people open the ERP at, such as `https://erp.example.com`.
pub(crate) const URL_SETTING: &str = "erp.url";
/// Where the ERP sends its webhooks; the daemon's internal listener at the daemon's address when unset.
pub(crate) const HOOK_URL_SETTING: &str = "erp.hook_url";
/// The ERP role map: Omegastar Zero permission to `ERPNext` roles.
pub(crate) const ROLE_MAP_SETTING: &str = "erp.role_map";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Phase {
    /// Not installed.
    #[default]
    Absent,
    Installing,
    Installed,
    /// The last install or restore failed; `error` says why.
    Failed,
}

/// The company the ERP keeps the books of.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub(crate) struct Company {
    pub(crate) name: String,
    /// Short code used in account and document names; from the name's initials when absent.
    pub(crate) abbr: Option<String>,
    /// ISO 4217 code, `USD` when absent.
    pub(crate) currency: Option<String>,
    /// Country name as `ERPNext` knows it, `United States` when absent.
    pub(crate) country: Option<String>,
    /// IANA time zone, `UTC` when absent.
    pub(crate) timezone: Option<String>,
}

/// Everything the engine needs that must not leak.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Secrets {
    pub db_root: String,
    pub redis: String,
    pub admin: String,
    pub hook: String,
    /// `api_key:api_secret` of the OMZ service account inside `ERPNext`.
    pub service_key: Option<String>,
    /// The Keycloak client secret of the ERP sign-in.
    pub sso: Option<String>,
}

impl Secrets {
    pub(crate) fn generate() -> Result<Self> {
        Ok(Self {
            db_root: crypto::token()?,
            redis: crypto::token()?,
            admin: crypto::token()?,
            hook: crypto::token()?,
            service_key: None,
            sso: None,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Engine {
    pub phase: Phase,
    /// Whether it should run; `erp.disable` stops it and keeps the data.
    pub enabled: bool,
    pub step: Option<String>,
    pub error: Option<String>,
    pub company: Option<Company>,
    /// The address people open the ERP at, as configured on the site.
    pub url: Option<String>,
    /// Where the daemon reaches the ERP's web front: `host:port`.
    #[serde(default)]
    pub upstream: Option<String>,
    /// The ERP image the site was last migrated on.
    #[serde(default)]
    pub image: Option<String>,
    pub installed_at: Option<DateTime<Utc>>,
    /// [`Secrets`] as base64 AES-256-GCM.
    pub secrets: Option<String>,
}

pub(crate) async fn load(state: &AppState) -> Result<Engine> {
    Ok(settings::get(state.db()?.pool(), ENGINE_SETTING)
        .await?
        .unwrap_or_default())
}

pub(crate) async fn save(state: &AppState, engine: &Engine) -> Result<()> {
    settings::set(state.db()?.pool(), ENGINE_SETTING, engine).await
}

/// Loads, changes and saves the engine state.
pub(crate) async fn update(state: &AppState, change: impl FnOnce(&mut Engine)) -> Result<Engine> {
    let mut engine = load(state).await?;
    change(&mut engine);
    save(state, &engine).await?;
    Ok(engine)
}

pub(crate) async fn seal(state: &AppState, secrets: &Secrets) -> Result<String> {
    let plain = serde_json::to_vec(secrets)?;
    Ok(STANDARD.encode(crypto::encrypt(state, &plain).await?))
}

pub(crate) async fn secrets(state: &AppState, engine: &Engine) -> Result<Secrets> {
    let encoded = engine.secrets.as_deref().ok_or_else(not_installed)?;
    let sealed = STANDARD
        .decode(encoded)
        .map_err(|error| crypto::failed_with("the saved secrets are not base64", error))?;
    let plain = crypto::decrypt(state, &sealed).await?;
    Ok(serde_json::from_slice(&plain)?)
}

pub(crate) fn not_installed() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "erp_not_installed",
        message: "the ERP is not installed".to_owned(),
        hint: "An admin installs it with erp.admin_install (omzero erp admin install).",
    }
}
