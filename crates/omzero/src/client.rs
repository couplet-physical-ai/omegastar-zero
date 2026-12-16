use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Context, Result};
use omz_mcp::ops::{ApiRequest, Payload, multipart};
use omz_profile::{
    Overrides, PUBLIC_URL_HEADER, Profile, Profiles, Resolved, Secret, domain_switch, pinned_client,
};
use omz_setup::local_admin::SCHEME;
use reqwest::Method;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde_json::Value;

use crate::local;

/// A failed API call, shown as code, message and hint; exits 1.
#[derive(Debug, thiserror::Error)]
pub(crate) struct ApiError {
    pub(crate) status: u16,
    pub(crate) code: String,
    pub(crate) message: String,
    pub(crate) hint: String,
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}: {}", self.status, self.code, self.message)?;
        if !self.hint.is_empty() {
            write!(f, "\nhint: {}", self.hint)?;
        }
        Ok(())
    }
}

/// Wrong arguments; exits 2.
#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub(crate) struct UsageError {
    pub(crate) message: String,
}

pub(crate) fn usage(message: impl Into<String>) -> UsageError {
    UsageError {
        message: message.into(),
    }
}

/// Set once this process tried moving its profile to the server's domain.
static FOLLOWED: AtomicBool = AtomicBool::new(false);

/// Which credential a request carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Auth {
    /// The API key, else the session, else the setup token.
    Best,
    /// The setup token, else the best other one.
    Setup,
}

/// A server and the credentials to call it.
#[derive(Debug, Clone)]
pub(crate) struct Client {
    pub(crate) base: String,
    http: reqwest::Client,
    profile: Profile,
    /// The local admin token, which replaces every other credential.
    local: Option<Secret>,
    /// The saved profile this client came from, which follows the server to its domain.
    saved_as: Option<String>,
}

impl Client {
    pub(crate) fn new(profile: Profile) -> Result<Self> {
        let http = pinned_client(profile.fingerprint.as_deref())?;
        Ok(Self {
            base: profile.url.trim_end_matches('/').to_owned(),
            http,
            profile,
            local: None,
            saved_as: None,
        })
    }

    /// A client that sends the local admin `token` to the server `profile` points at.
    pub(crate) fn local(profile: Profile, token: Secret) -> Result<Self> {
        Ok(Self {
            local: Some(token),
            ..Self::new(profile)?
        })
    }

    /// Local root access when wanted (see [`crate::local::wanted`]), else the profile in use after `OMZ_*` overrides.
    pub(crate) fn from_env() -> Result<Self> {
        if local::wanted() {
            return local::client();
        }
        let overrides = Overrides::from_env();
        let resolved = Profiles::load()?.resolve(&overrides)?;
        Self::resolved(resolved, &overrides)
    }

    /// The client for `resolved`. Only a saved profile used as saved follows the server to its domain.
    fn resolved(resolved: Resolved, overrides: &Overrides) -> Result<Self> {
        let from_file = overrides.url.is_none() && overrides.fingerprint.is_none();
        Ok(Self {
            saved_as: from_file.then_some(resolved.name),
            ..Self::new(resolved.profile)?
        })
    }

    /// The pinned certificate fingerprint, if any.
    #[cfg(test)]
    pub(crate) fn pinned(&self) -> Option<&str> {
        self.profile.fingerprint.as_deref()
    }

    /// The `Authorization` header of local root access, if this client uses it.
    pub(crate) fn local_header(&self) -> Option<String> {
        self.local
            .as_ref()
            .map(|token| format!("{SCHEME}{}", token.expose()))
    }

    /// Sends `request` and returns the JSON answer; `null` for an empty one.
    pub(crate) async fn send(&self, request: &ApiRequest, auth: Auth) -> Result<Value> {
        let method = Method::from_bytes(request.method.as_bytes())
            .map_err(|error| usage(format!("{error}: {}", request.method)))?;
        let url = format!("{}{}", self.base, request.uri);
        let mut builder = self
            .http
            .request(method, &url)
            .header(ACCEPT, "application/json");
        if let Some(value) = self
            .local_header()
            .or_else(|| authorization(&self.profile, auth))
        {
            builder = builder.header(AUTHORIZATION, value);
        }
        match &request.body {
            Some(Payload::Json(body)) => builder = builder.json(body),
            Some(Payload::Form(parts)) => {
                let (kind, bytes) = multipart(parts);
                builder = builder.header(CONTENT_TYPE, kind).body(bytes);
            }
            None => {}
        }
        let response = builder
            .send()
            .await
            .with_context(|| format!("cannot reach {url}"))?;
        let status = response.status();
        let public_url = response
            .headers()
            .get(PUBLIC_URL_HEADER)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let bytes = response.bytes().await.context("reading the answer")?;
        let value: Value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_text| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        };
        if status.is_success() {
            if let Some(public_url) = public_url {
                self.follow_domain(&public_url).await;
            }
            Ok(value)
        } else {
            Err(api_error(status.as_u16(), &value).into())
        }
    }
}

impl Client {
    /// Moves the saved profile from the server's address to its domain, once per process,
    /// when the server names the domain and its certificate verifies (`contract/profile.md`).
    #[cfg_attr(test, mutants::skip)]
    async fn follow_domain(&self, public_url: &str) {
        let Some(name) = self.saved_as.as_deref() else {
            return;
        };
        if self.local.is_some() || FOLLOWED.swap(true, Ordering::Relaxed) {
            return;
        }
        let Some(moved) = domain_switch(&self.profile, public_url).await else {
            return;
        };
        let saved = Profiles::load().and_then(|mut profiles| {
            if follow(&mut profiles, name, &self.profile.url, &moved.url) {
                profiles.save()?;
            }
            Ok(())
        });
        match saved {
            Ok(()) => eprintln!(
                "profile {name} now uses {}: the server's domain has a trusted certificate",
                moved.url
            ),
            Err(error) => eprintln!("warning: cannot update profile {name}: {error}"),
        }
    }
}

impl Client {
    /// Pins `fingerprint` in the saved profile this client came from,
    /// when that profile pinned the certificate the server just replaced.
    /// Returns the profile's name when it changed.
    #[cfg_attr(test, mutants::skip)]
    pub(crate) fn repin(&self, fingerprint: &str) -> Result<Option<String>> {
        let (Some(name), Some(old)) = (
            self.saved_as.as_deref(),
            self.profile.fingerprint.as_deref(),
        ) else {
            return Ok(None);
        };
        let mut profiles = Profiles::load()?;
        if !repin(&mut profiles, name, old, fingerprint) {
            return Ok(None);
        }
        profiles.save()?;
        Ok(Some(name.to_owned()))
    }
}

/// Plain lowercase hex, as a fingerprint is written with or without openssl's colons.
fn plain_hex(fingerprint: &str) -> String {
    fingerprint
        .chars()
        .filter(|c| *c != ':')
        .collect::<String>()
        .trim()
        .to_lowercase()
}

/// Changes the pin of profile `name` to `new` when it still pins `old`.
fn repin(profiles: &mut Profiles, name: &str, old: &str, new: &str) -> bool {
    match profiles.profiles.get_mut(name) {
        Some(profile)
            if profile
                .fingerprint
                .as_deref()
                .is_some_and(|pinned| plain_hex(pinned) == plain_hex(old)) =>
        {
            profile.fingerprint = Some(new.to_owned());
            true
        }
        Some(_) | None => false,
    }
}

/// Points profile `name` at `to` without a pinned certificate when it still points at `from`.
fn follow(profiles: &mut Profiles, name: &str, from: &str, to: &str) -> bool {
    match profiles.profiles.get_mut(name) {
        Some(profile) if profile.url == from => {
            to.clone_into(&mut profile.url);
            profile.fingerprint = None;
            true
        }
        Some(_) | None => false,
    }
}

/// The `Authorization` header value for `profile`.
pub(crate) fn authorization(profile: &Profile, auth: Auth) -> Option<String> {
    let setup = profile
        .setup_token
        .as_ref()
        .map(|t| format!("Setup {}", t.expose()));
    let bearer = profile
        .api_key
        .as_ref()
        .or(profile.session.as_ref())
        .map(|t| format!("Bearer {}", t.expose()));
    match auth {
        Auth::Best => bearer.or(setup),
        Auth::Setup => setup.or(bearer),
    }
}

fn api_error(status: u16, value: &Value) -> ApiError {
    let field = |key: &str| {
        value
            .pointer(&format!("/error/{key}"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    ApiError {
        status,
        code: field("code").unwrap_or_else(|| "http_error".to_owned()),
        message: field("message").unwrap_or_else(|| match value {
            Value::String(text) => text.clone(),
            Value::Null
            | Value::Bool(_)
            | Value::Number(_)
            | Value::Array(_)
            | Value::Object(_) => value.to_string(),
        }),
        hint: field("hint").unwrap_or_default(),
    }
}

/// The profile in use, from the profile file and the `OMZ_*` overrides.
pub(crate) fn resolve() -> Result<Resolved> {
    Ok(Profiles::load()?.resolve(&Overrides::from_env())?)
}

pub(crate) fn request(method: &str, uri: &str, body: Option<Value>) -> ApiRequest {
    ApiRequest {
        method: method.to_ascii_uppercase(),
        uri: uri.to_owned(),
        body: body.map(Payload::Json),
    }
}

#[cfg(test)]
mod tests {
    use omz_profile::{Overrides, Profile, Profiles, Resolved, Secret};

    use super::{Client, follow, repin};

    #[test]
    fn a_saved_profile_pins_the_new_certificate_only_when_it_pinned_the_old_one() {
        let mut profiles = Profiles::default();
        let old = "ab".repeat(32);
        let new = "cd".repeat(32);
        let pinned = |fingerprint: Option<String>| Profile {
            url: "https://203.0.113.7:7443".into(),
            fingerprint,
            ..Profile::default()
        };
        profiles.upsert("work", pinned(Some(format!("{}AB", "AB:".repeat(31)))));
        profiles.upsert("domain", pinned(None));
        assert!(!repin(&mut profiles, "other", &old, &new));
        assert!(!repin(&mut profiles, "domain", &old, &new));
        assert_eq!(profiles.profiles["domain"].fingerprint, None);
        assert!(!repin(&mut profiles, "work", &"ef".repeat(32), &new));
        assert!(repin(&mut profiles, "work", &old, &new));
        assert_eq!(profiles.profiles["work"].fingerprint, Some(new.clone()));
        assert!(!repin(&mut profiles, "work", &old, &new));
    }

    #[test]
    fn only_a_saved_profile_used_as_saved_follows_the_domain() {
        let resolved = || Resolved {
            name: "work".into(),
            profile: Profile {
                url: "https://203.0.113.7:7443".into(),
                ..Profile::default()
            },
        };
        let saved = Client::resolved(resolved(), &Overrides::default()).unwrap();
        assert_eq!(saved.saved_as.as_deref(), Some("work"));
        let url = Overrides {
            url: Some("https://203.0.113.8:7443".into()),
            ..Overrides::default()
        };
        assert_eq!(Client::resolved(resolved(), &url).unwrap().saved_as, None);
        let pin = Overrides {
            fingerprint: Some("ab".repeat(32)),
            ..Overrides::default()
        };
        assert_eq!(Client::resolved(resolved(), &pin).unwrap().saved_as, None);
    }

    #[test]
    fn a_saved_profile_follows_the_server_to_its_domain_once() {
        let mut profiles = Profiles::default();
        profiles.upsert(
            "work",
            Profile {
                url: "https://203.0.113.7:7443".into(),
                fingerprint: Some("ab".repeat(32)),
                api_key: Some(Secret::new("omz_k")),
                ..Profile::default()
            },
        );
        let from = "https://203.0.113.7:7443";
        let to = "https://work.example.com";
        assert!(!follow(&mut profiles, "other", from, to));
        assert!(follow(&mut profiles, "work", from, to));
        let work = &profiles.profiles["work"];
        assert_eq!(work.url, to);
        assert_eq!(work.fingerprint, None);
        assert_eq!(work.api_key, Some(Secret::new("omz_k")));
        assert!(!follow(
            &mut profiles,
            "work",
            from,
            "https://elsewhere.example.com"
        ));
        assert_eq!(profiles.profiles["work"].url, to);
    }
}
