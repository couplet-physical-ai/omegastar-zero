use std::fmt;

use anyhow::{Context, Result};
use omz_mcp::ops::{ApiRequest, Payload, multipart};
use omz_profile::{Overrides, Profile, Profiles, Resolved, Secret, pinned_client};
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
}

impl Client {
    pub(crate) fn new(profile: Profile) -> Result<Self> {
        let http = pinned_client(profile.fingerprint.as_deref())?;
        Ok(Self {
            base: profile.url.trim_end_matches('/').to_owned(),
            http,
            profile,
            local: None,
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
        Self::new(resolve()?.profile)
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
        let bytes = response.bytes().await.context("reading the answer")?;
        let value: Value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_text| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        };
        if status.is_success() {
            Ok(value)
        } else {
            Err(api_error(status.as_u16(), &value).into())
        }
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
