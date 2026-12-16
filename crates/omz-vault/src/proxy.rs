//! Reverse proxy from `/vault/*` to Vaultwarden, WebSocket upgrades included.

use std::io;
use std::net::SocketAddr;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::header::{
    AUTHORIZATION, CONNECTION, COOKIE, HOST, HeaderMap, HeaderName, HeaderValue,
    InvalidHeaderValue, UPGRADE,
};
use axum::http::uri::{Authority, InvalidUri};
use axum::http::{self, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use hyper::client::conn::http1;
use hyper::upgrade::{self, OnUpgrade};
use hyper_util::rt::TokioIo;
use omz_core::{Actor, AppState, Error};
use serde::Deserialize;
use tokio::io::copy_bidirectional;
use tokio::net::TcpStream;
use tokio::time::{error::Elapsed, timeout};
use tracing::{debug, warn};

use crate::notices::{self, Notice};

/// The path prefix of the proxy, kept when forwarding because Vaultwarden runs with `DOMAIN=https://<host>/vault`.
const PREFIX: &str = "/vault";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(60);
const REGISTER_BODY_LIMIT: usize = 64 * 1024;
/// The app sends its Vaultwarden token here, because `Authorization` carries the server session in the desktop app.
const VAULT_AUTHORIZATION: &str = "x-vault-authorization";
const FORWARDED_FOR: &str = "x-forwarded-for";
const FORWARDED_PROTO: &str = "x-forwarded-proto";
const FORWARDED_HOST: &str = "x-forwarded-host";
const HOP_BY_HOP: [&str; 8] = [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];
const SESSION_COOKIE: &str = "omz_session";

#[derive(Debug, thiserror::Error)]
enum ProxyError {
    #[error("vault.url is not set")]
    NotConfigured,
    #[error("vault.url {url} is not an http:// URL with a host")]
    BadUpstream { url: String },
    #[error("invalid upstream URI")]
    Uri(#[from] InvalidUri),
    #[error("invalid forwarded header")]
    Header(#[from] InvalidHeaderValue),
    #[error("cannot connect to Vaultwarden at {authority}")]
    Connect {
        authority: String,
        #[source]
        source: io::Error,
    },
    #[error("Vaultwarden did not answer in time")]
    Timeout(#[from] Elapsed),
    #[error("HTTP exchange with Vaultwarden failed")]
    Http(#[from] hyper::Error),
    #[error("cannot read the request body")]
    Body(#[source] axum::Error),
    #[error("cannot build the upstream request")]
    Request(#[from] http::Error),
}

impl IntoResponse for ProxyError {
    fn into_response(self) -> Response {
        warn!(error = ?self, "vault proxy failed");
        let (status, code, hint) = match self {
            Self::NotConfigured | Self::BadUpstream { .. } => (
                StatusCode::SERVICE_UNAVAILABLE,
                "vault_not_configured",
                "Finish setup, or set vault.url in server.toml.",
            ),
            Self::Connect { .. } | Self::Timeout(_) | Self::Http(_) => (
                StatusCode::BAD_GATEWAY,
                "vault_unreachable",
                "Check that the Vaultwarden container runs.",
            ),
            Self::Uri(_) | Self::Header(_) | Self::Body(_) | Self::Request(_) => (
                StatusCode::BAD_REQUEST,
                "bad_vault_request",
                "Check the request path and headers.",
            ),
        };
        Error::Domain {
            status,
            code,
            message: self.to_string(),
            hint,
        }
        .into_response()
    }
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(PREFIX, any(proxy))
        .route("/vault/{*rest}", any(proxy))
}

/// Vaultwarden's base URL split into what the proxy needs.
#[derive(Debug, PartialEq, Eq)]
struct Upstream {
    authority: Authority,
    base_path: String,
}

impl Upstream {
    fn parse(url: Option<&str>) -> Result<Self, ProxyError> {
        let url = url.ok_or(ProxyError::NotConfigured)?;
        let uri: Uri = url.parse()?;
        let authority = match (uri.scheme_str(), uri.authority()) {
            (Some("http"), Some(authority)) => authority.clone(),
            (_, _) => {
                return Err(ProxyError::BadUpstream {
                    url: url.to_owned(),
                });
            }
        };
        Ok(Self {
            authority,
            base_path: uri.path().trim_end_matches('/').to_owned(),
        })
    }

    /// Where `uri`, which starts with `/vault`, goes upstream.
    fn target(&self, uri: &Uri) -> Result<Uri, ProxyError> {
        let rest = uri.path().strip_prefix(PREFIX).unwrap_or_default();
        let query = uri
            .query()
            .map(|query| format!("?{query}"))
            .unwrap_or_default();
        Ok(format!("{}{rest}{query}", self.base_path).parse()?)
    }
}

/// What the proxy does with a request before it reaches Vaultwarden.
#[derive(Debug, PartialEq, Eq)]
enum Gate {
    Forward,
    /// Vaultwarden's admin pages stay on the loopback; the server reaches them directly.
    Hidden,
    /// Registration must come from the signed-in person the account belongs to.
    Registration,
}

fn gate(method: &Method, path: &str) -> Gate {
    let admin = path == "/vault/admin" || path.starts_with("/vault/admin/");
    let register = path.starts_with("/vault/identity/accounts/register")
        || path.starts_with("/vault/api/accounts/register");
    if admin {
        Gate::Hidden
    } else if register && method == Method::POST {
        Gate::Registration
    } else {
        Gate::Forward
    }
}

#[derive(Debug, Deserialize)]
struct RegisterBody {
    email: String,
}

/// Lets a registration through only when its email is the caller's own.
fn may_register(actor: &Actor, body: &[u8]) -> bool {
    let Ok(RegisterBody { email }) = serde_json::from_slice::<RegisterBody>(body) else {
        return false;
    };
    match actor {
        Actor::User { email: own, .. } => own.trim().eq_ignore_ascii_case(email.trim()),
        Actor::Anonymous | Actor::ApiKey { .. } | Actor::Setup | Actor::LocalRoot => false,
    }
}

fn denied(status: StatusCode, code: &'static str, message: &str, hint: &'static str) -> Response {
    Error::Domain {
        status,
        code,
        message: message.to_owned(),
        hint,
    }
    .into_response()
}

async fn proxy(State(state): State<AppState>, actor: Actor, request: Request) -> Response {
    let notice = Notice::of(request.method(), request.uri().path());
    let before = notices::before(&state, notice).await;
    let request = match gate(request.method(), request.uri().path()) {
        Gate::Forward => request,
        Gate::Hidden => {
            return denied(
                StatusCode::NOT_FOUND,
                "not_found",
                "the vault admin pages are not served here",
                "Admins manage vault accounts in the app.",
            );
        }
        Gate::Registration => match buffer(request).await {
            Ok((request, body)) if may_register(&actor, &body) => request,
            Ok(_) => {
                return denied(
                    StatusCode::FORBIDDEN,
                    "vault_register_forbidden",
                    "you can only set up the vault account of your own email",
                    "Sign in to the app as the person the vault belongs to.",
                );
            }
            Err(error) => return error.into_response(),
        },
    };
    match forward(&state, request).await {
        Ok(response) => {
            if response.status().is_success() {
                notices::after(&state, &actor, notice, &before).await;
            }
            response
        }
        Err(error) => error.into_response(),
    }
}

async fn buffer(request: Request) -> Result<(Request, Vec<u8>), ProxyError> {
    let (parts, body) = request.into_parts();
    let bytes = to_bytes(body, REGISTER_BODY_LIMIT)
        .await
        .map_err(ProxyError::Body)?;
    let copy = bytes.to_vec();
    Ok((Request::from_parts(parts, Body::from(bytes)), copy))
}

fn is_upgrade(headers: &HeaderMap) -> bool {
    headers
        .get(UPGRADE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
}

/// Headers for Vaultwarden: no hop-by-hop headers, no server credentials, and the X-Forwarded-* set.
fn upstream_headers(
    incoming: &HeaderMap,
    public_host: Option<&str>,
    client: Option<SocketAddr>,
    upstream: &Authority,
) -> Result<HeaderMap, ProxyError> {
    let upgrade = is_upgrade(incoming);
    let mut headers = HeaderMap::new();
    for (name, value) in incoming {
        let hop = HOP_BY_HOP.contains(&name.as_str());
        let keep = !hop || (upgrade && name == UPGRADE);
        if keep && !is_server_credential(name, value) && !name.as_str().starts_with("x-forwarded-")
        {
            headers.append(name, value.clone());
        }
    }
    if let Some(token) = incoming.get(VAULT_AUTHORIZATION) {
        headers.remove(VAULT_AUTHORIZATION);
        headers.insert(AUTHORIZATION, token.clone());
    }
    headers.remove(COOKIE);
    let cookies: Vec<&str> = incoming
        .get_all(COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .collect();
    let kept = without_session_cookie(&cookies.join("; "));
    if !kept.is_empty() {
        headers.insert(COOKIE, HeaderValue::from_str(&kept)?);
    }
    if upgrade {
        headers.insert(CONNECTION, HeaderValue::from_static("upgrade"));
    }
    headers.insert(HOST, HeaderValue::from_str(upstream.as_str())?);
    headers.insert(FORWARDED_PROTO, HeaderValue::from_static("https"));
    if let Some(host) = public_host {
        headers.insert(FORWARDED_HOST, HeaderValue::from_str(host)?);
    }
    if let Some(client) = client {
        headers.insert(
            FORWARDED_FOR,
            HeaderValue::from_str(&client.ip().to_string())?,
        );
    }
    Ok(headers)
}

/// `Authorization` that belongs to this server (a session, an API key or the setup token) never reaches Vaultwarden.
fn is_server_credential(name: &HeaderName, value: &HeaderValue) -> bool {
    *name == AUTHORIZATION
        && value
            .to_str()
            .is_ok_and(|value| value.starts_with("Bearer omz_") || value.starts_with("Setup "))
}

fn without_session_cookie(cookie: &str) -> String {
    cookie
        .split(';')
        .map(str::trim)
        .filter(|pair| {
            !pair.is_empty()
                && pair
                    .split_once('=')
                    .is_none_or(|(name, _)| name.trim() != SESSION_COOKIE)
        })
        .collect::<Vec<_>>()
        .join("; ")
}

fn public_host(request: &Request) -> Option<String> {
    request
        .uri()
        .authority()
        .map(|authority| authority.as_str().to_owned())
        .or_else(|| {
            request
                .headers()
                .get(HOST)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned)
        })
}

async fn forward(state: &AppState, mut request: Request) -> Result<Response, ProxyError> {
    let upstream = Upstream::parse(state.config().vault.url.as_deref())?;
    let client = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0);
    let headers = upstream_headers(
        request.headers(),
        public_host(&request).as_deref(),
        client,
        &upstream.authority,
    )?;
    let downstream = is_upgrade(request.headers()).then(|| upgrade::on(&mut request));
    let mut outgoing = Request::builder()
        .method(request.method())
        .uri(upstream.target(request.uri())?)
        .body(request.into_body())?;
    *outgoing.headers_mut() = headers;

    let address = upstream.authority.as_str();
    let stream = timeout(CONNECT_TIMEOUT, TcpStream::connect(address))
        .await?
        .map_err(|source| ProxyError::Connect {
            authority: address.to_owned(),
            source,
        })?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(async move {
        if let Err(error) = connection.with_upgrades().await {
            debug!(%error, "vault upstream connection closed");
        }
    });
    let mut response = timeout(RESPONSE_TIMEOUT, sender.send_request(outgoing)).await??;

    if let (Some(downstream), StatusCode::SWITCHING_PROTOCOLS) = (downstream, response.status()) {
        let upstream_side = upgrade::on(&mut response);
        tokio::spawn(tunnel(downstream, upstream_side));
        let (parts, _) = response.into_parts();
        return Ok(Response::from_parts(parts, Body::empty()));
    }
    let (mut parts, body) = response.into_parts();
    for name in HOP_BY_HOP {
        parts.headers.remove(name);
    }
    Ok(Response::from_parts(parts, Body::new(body)))
}

async fn tunnel(downstream: OnUpgrade, upstream: OnUpgrade) {
    if let Err(error) = splice(downstream, upstream).await {
        debug!(error = ?error, "vault websocket closed");
    }
}

#[derive(Debug, thiserror::Error)]
enum TunnelError {
    #[error("WebSocket upgrade failed")]
    Upgrade(#[from] hyper::Error),
    #[error("WebSocket copy failed")]
    Copy(#[from] io::Error),
}

async fn splice(downstream: OnUpgrade, upstream: OnUpgrade) -> Result<(), TunnelError> {
    let (downstream, upstream) = tokio::try_join!(downstream, upstream)?;
    copy_bidirectional(&mut TokioIo::new(downstream), &mut TokioIo::new(upstream)).await?;
    Ok(())
}
