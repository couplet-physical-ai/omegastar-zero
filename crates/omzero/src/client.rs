use std::env;
use std::fmt;
use std::io::{self, IsTerminal, Write};
use std::str;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Context, Result};
use omz_mcp::ops::{ApiRequest, Payload, multipart};
use omz_profile::{
    Overrides, PUBLIC_URL_HEADER, Profile, Profiles, Resolved, Secret, domain_switch, pinned_client,
};
use omz_setup::local_admin::SCHEME;
use omz_update::{CURRENT, VERSION_HEADER};
use reqwest::Method;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde_json::Value;

use crate::local;
use crate::render::{Output, render};
use crate::update_cmd::older_hint;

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

/// Where an answer is written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Sink {
    Terminal,
    /// A file or a pipe.
    Pipe,
}

/// An API answer: JSON (`null` when empty) or text, else the bytes of a file such as a zip.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Answer {
    Json(Value),
    File {
        content_type: String,
        bytes: Vec<u8>,
    },
}

impl Answer {
    /// Reads a body: JSON when it parses, text when the content type says text or none is given and it is UTF-8,
    /// else a file kept byte for byte.
    pub(crate) fn read(content_type: &str, bytes: &[u8]) -> Self {
        if bytes.is_empty() {
            return Self::Json(Value::Null);
        }
        if let Ok(value) = serde_json::from_slice(bytes) {
            return Self::Json(value);
        }
        let kind = content_type.to_ascii_lowercase();
        let textual = kind.is_empty()
            || kind.starts_with("text/")
            || ["json", "xml", "yaml", "markdown"]
                .iter()
                .any(|word| kind.contains(word));
        match str::from_utf8(bytes) {
            Ok(text) if textual => Self::Json(Value::String(text.to_owned())),
            Ok(_) | Err(_) => Self::File {
                content_type: content_type.to_owned(),
                bytes: bytes.to_vec(),
            },
        }
    }

    /// The answer as JSON, for callers that read fields; a file becomes its lossy text.
    pub(crate) fn into_value(self) -> Value {
        match self {
            Self::Json(value) => value,
            Self::File { bytes, .. } => Value::String(String::from_utf8_lossy(&bytes).into_owned()),
        }
    }

    /// Writes the answer to `out`: JSON and text rendered for `output`, a file as its exact bytes.
    /// A file is refused when `out` is a terminal.
    pub(crate) fn write(self, output: Output, out: &mut impl Write, sink: Sink) -> Result<()> {
        match self {
            Self::Json(value) => {
                let text = render(&value, output);
                if !text.is_empty() {
                    writeln!(out, "{text}")?;
                }
            }
            Self::File {
                content_type,
                bytes,
            } => {
                if sink == Sink::Terminal {
                    return Err(usage(format!(
                        "the answer is a file ({content_type}, {} bytes): send it to a file, as in `> export.zip`",
                        bytes.len()
                    ))
                    .into());
                }
                out.write_all(&bytes)?;
            }
        }
        out.flush()?;
        Ok(())
    }

    /// [`Answer::write`] to standard output.
    #[cfg_attr(test, mutants::skip)]
    pub(crate) fn print(self, output: Output) -> Result<()> {
        let stdout = io::stdout();
        let sink = if stdout.is_terminal() {
            Sink::Terminal
        } else {
            Sink::Pipe
        };
        self.write(output, &mut stdout.lock(), sink)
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
        self.send_answer(request, auth)
            .await
            .map(Answer::into_value)
    }

    /// Sends `request` and returns the answer, a file kept as bytes.
    pub(crate) async fn send_answer(&self, request: &ApiRequest, auth: Auth) -> Result<Answer> {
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
        if let Some(version) = response
            .headers()
            .get(VERSION_HEADER)
            .and_then(|value| value.to_str().ok())
        {
            hint_if_older(version);
        }
        let public_url = response
            .headers()
            .get(PUBLIC_URL_HEADER)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned();
        let bytes = response.bytes().await.context("reading the answer")?;
        let answer = Answer::read(&content_type, &bytes);
        if status.is_success() {
            if let Some(public_url) = public_url {
                self.follow_domain(&public_url).await;
            }
            Ok(answer)
        } else {
            Err(api_error(status.as_u16(), &answer.into_value()).into())
        }
    }
}

/// Whether this process already said the server is newer.
static HINTED: AtomicBool = AtomicBool::new(false);

/// Says once per run, on standard error, when the server is newer than this command.
#[cfg_attr(test, mutants::skip)]
fn hint_if_older(server: &str) {
    if HINTED.swap(true, Ordering::Relaxed) {
        return;
    }
    let exe = env::current_exe().unwrap_or_default();
    if let Some(hint) = older_hint(&exe, CURRENT, server) {
        eprintln!("{hint}");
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
    use serde_json::{Value, json};

    use super::{Answer, Client, Sink, follow, repin};
    use crate::render::Output;

    /// A zip archive with one stored file `a.txt`, holding bytes that are not UTF-8.
    fn zip() -> Vec<u8> {
        let mut bytes = b"PK\x03\x04\x14\x00\x00\x00\x00\x00".to_vec();
        bytes.extend_from_slice(&[0xff, 0xfe, 0x9c, 0x00, 0x80]);
        bytes.extend_from_slice(b"a.txt\xc3\x28PK\x05\x06");
        bytes.extend_from_slice(&[0; 18]);
        bytes
    }

    #[test]
    fn a_file_answer_is_written_byte_for_byte() {
        let zip = zip();
        let answer = Answer::read("application/zip", &zip);
        assert_eq!(
            answer,
            Answer::File {
                content_type: "application/zip".into(),
                bytes: zip.clone()
            }
        );
        let mut out = Vec::new();
        answer
            .clone()
            .write(Output::Human, &mut out, Sink::Pipe)
            .unwrap();
        assert_eq!(out, zip);
        let refused = answer
            .clone()
            .write(Output::Json, &mut Vec::new(), Sink::Terminal);
        assert_eq!(
            refused.unwrap_err().to_string(),
            format!(
                "the answer is a file (application/zip, {} bytes): send it to a file, as in `> export.zip`",
                zip.len()
            )
        );
        assert!(matches!(answer.into_value(), Value::String(text) if text.contains('\u{fffd}')));
        assert!(matches!(Answer::read("", b"\xff\xfe"), Answer::File { .. }));
        assert!(matches!(
            Answer::read("application/octet-stream", b"plain ascii"),
            Answer::File { .. }
        ));
    }

    #[test]
    fn json_and_text_answers_print_as_before() {
        assert_eq!(
            Answer::read("application/zip", b""),
            Answer::Json(Value::Null)
        );
        assert_eq!(
            Answer::read("application/octet-stream", br#"{"a": 1}"#),
            Answer::Json(json!({"a": 1}))
        );
        for kind in [
            "",
            "text/markdown; charset=utf-8",
            "application/xml",
            "application/problem+json",
        ] {
            assert_eq!(
                Answer::read(kind, "# Café".as_bytes()),
                Answer::Json(Value::String("# Café".into())),
                "{kind}"
            );
        }
        let mut out = Vec::new();
        Answer::Json(json!({"a": 1}))
            .write(Output::Json, &mut out, Sink::Terminal)
            .unwrap();
        assert_eq!(out, b"{\n  \"a\": 1\n}\n");
        let mut nothing = Vec::new();
        Answer::Json(Value::Null)
            .write(Output::Human, &mut nothing, Sink::Terminal)
            .unwrap();
        assert_eq!(nothing, b"");
    }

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
