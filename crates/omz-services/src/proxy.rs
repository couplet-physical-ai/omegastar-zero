//! The reverse proxy in front of every service.
//! `/api/v1/<id>/*` goes through as it is, and `/modules/<id>/ui/*` goes to the service's `/ui/*`.
//! Server credentials never reach a service; it learns the caller from `X-Omz-Actor`.

use std::io;
use std::net::SocketAddr;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::header::{
    AUTHORIZATION, CONNECTION, COOKIE, HOST, HeaderMap, HeaderName, HeaderValue,
    InvalidHeaderValue, UPGRADE,
};
use axum::http::{Error as HttpError, Request as HttpRequest, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use hyper::client::conn::http1;
use hyper::upgrade::{self, OnUpgrade};
use hyper_util::rt::TokioIo;
use omz_core::{Actor, AppState, Error, Result};
use tokio::io::copy_bidirectional;
use tokio::net::TcpStream;
use tokio::time::error::Elapsed;
use tokio::time::timeout;
use tracing::{debug, warn};
use uuid::Uuid;

use crate::manifest::Manifest;
use crate::runtime;
use crate::store::{self, Row};
use crate::token::{Who, claims, signer};
use crate::{AgentCall, ID};

/// The header that carries the actor token.
pub const ACTOR_HEADER: &str = "x-omz-actor";
const REQUEST_ID: &str = "x-request-id";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(300);
const SESSION_COOKIE: &str = "omz_session";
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

fn no_route() -> Response {
    Error::NotFound { what: "route" }.into_response()
}

fn disabled(id: &str) -> Response {
    Error::Domain {
        status: StatusCode::NOT_FOUND,
        code: "module_disabled",
        message: format!("the {id} module is disabled"),
        hint: "An admin can enable it under Settings, Modules.",
    }
    .into_response()
}

fn hosting_enabled(state: &AppState) -> bool {
    state.module(ID).is_some_and(|m| m.state().is_enabled())
}

/// `/api/*` paths no built-in module serves: the service whose prefix owns the path, else `404`.
pub async fn api(State(state): State<AppState>, actor: Actor, request: Request) -> Response {
    if !hosting_enabled(&state) {
        return no_route();
    }
    let path = request.uri().path().to_owned();
    let row = match state.db() {
        Ok(db) => store::owning(db.pool(), &path).await,
        Err(_not_ready) => return no_route(),
    };
    match row {
        Ok(Some(row)) if !row.enabled => disabled(&row.id),
        Ok(Some(row)) if row.manifest.is_public(&path) || actor.person().is_some() => {
            let target = path_and_query(request.uri(), &path);
            forward(&state, &row, &actor, request, &target).await
        }
        Ok(Some(_)) => Error::Unauthorized.into_response(),
        Ok(None) => no_route(),
        Err(error) => error.into_response(),
    }
}

/// `/modules/<id>/ui/*`: the service's static UI, anyone may load it.
pub(crate) async fn ui(
    State(state): State<AppState>,
    Path((id, rest)): Path<(String, String)>,
    actor: Actor,
    request: Request,
) -> Response {
    let row = match state.db() {
        Ok(db) => store::find(db.pool(), &id).await,
        Err(error) => return error.into_response(),
    };
    match row {
        Ok(Some(row)) if row.enabled && row.manifest.ui.is_some() => {
            let target = path_and_query(request.uri(), &format!("/ui/{rest}"));
            forward(&state, &row, &actor, request, &target).await
        }
        Ok(Some(row)) if !row.enabled => disabled(&row.id),
        Ok(Some(_) | None) => no_route(),
        Err(error) => error.into_response(),
    }
}

fn path_and_query(uri: &Uri, path: &str) -> String {
    match uri.query() {
        Some(query) => format!("{path}?{query}"),
        None => path.to_owned(),
    }
}

/// The caller's permissions of `manifest`'s module: everything for admins and module admins, `read`
/// with `write`, and otherwise the module's permissions the roles or scopes name.
pub(crate) fn module_permissions(roles: &[String], manifest: &Manifest) -> Vec<String> {
    let id = &manifest.id;
    let holds = |permission: &str| roles.iter().any(|r| r == "admin" || r == permission);
    let all = manifest.all_permissions();
    if holds(&format!("{id}:admin")) {
        return all;
    }
    let read = format!("{id}:read");
    let write = format!("{id}:write");
    all.into_iter()
        .filter(|p| holds(p) || (*p == read && holds(&write)))
        .collect()
}

/// The actor token for `actor` calling module `manifest`; `None` for anonymous callers.
async fn actor_token(
    state: &AppState,
    actor: &Actor,
    manifest: &Manifest,
    agent: Option<&AgentCall>,
) -> Result<Option<String>> {
    let key_id = match actor {
        Actor::User { .. } => None,
        Actor::ApiKey { key_id, .. } => Some(*key_id),
        Actor::Anonymous | Actor::Setup | Actor::LocalRoot => return Ok(None),
    };
    let me = omz_identity::me(state, actor).await?;
    let kind = match (agent, key_id) {
        (Some(_), _) => "agent",
        (None, Some(_)) => "api_key",
        (None, None) => "user",
    };
    let who = Who {
        id: me.id,
        email: me.email,
        name: me.name,
        kind,
        key_id,
    };
    let made = claims(&manifest.id, who, module_permissions(&me.roles, manifest));
    Ok(Some(signer(state).await?.sign(&made)?))
}

fn is_upgrade(headers: &HeaderMap) -> bool {
    headers.contains_key(UPGRADE)
        && headers
            .get(CONNECTION)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.to_ascii_lowercase().contains("upgrade"))
}

/// The headers a service receives.
/// Hop-by-hop headers, server credentials, the session cookie, `x-omz-*` and `x-forwarded-*` stay out.
/// The actor token and the forwarding headers go in.
pub(crate) fn service_headers(
    incoming: &HeaderMap,
    addr: SocketAddr,
    token: Option<&str>,
    client: Option<SocketAddr>,
) -> Result<HeaderMap, InvalidHeader> {
    let upgrade = is_upgrade(incoming);
    let mut headers = HeaderMap::new();
    for (name, value) in incoming {
        let text = name.as_str();
        let hop = HOP_BY_HOP.contains(&text) && !(upgrade && *name == UPGRADE);
        let ours = text.starts_with("x-omz-") || text.starts_with("x-forwarded-");
        if !hop && !ours && *name != AUTHORIZATION && *name != COOKIE && *name != HOST {
            headers.append(name, value.clone());
        }
    }
    let cookies: Vec<&str> = incoming
        .get_all(COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .map(str::trim)
        .filter(|pair| {
            !pair.is_empty()
                && pair
                    .split('=')
                    .next()
                    .is_some_and(|n| n.trim() != SESSION_COOKIE)
        })
        .collect();
    if !cookies.is_empty() {
        headers.insert(COOKIE, HeaderValue::from_str(&cookies.join("; "))?);
    }
    if upgrade {
        headers.insert(CONNECTION, HeaderValue::from_static("upgrade"));
    }
    if let Some(token) = token {
        headers.insert(ACTOR_HEADER, HeaderValue::from_str(token)?);
    }
    let request_id = incoming
        .get(REQUEST_ID)
        .cloned()
        .map_or_else(|| HeaderValue::from_str(&Uuid::now_v7().to_string()), Ok)?;
    headers.insert(REQUEST_ID, request_id);
    headers.insert(HOST, HeaderValue::from_str(&addr.to_string())?);
    headers.insert(
        HeaderName::from_static("x-forwarded-proto"),
        HeaderValue::from_static("https"),
    );
    if let Some(host) = incoming.get(HOST) {
        headers.insert(HeaderName::from_static("x-forwarded-host"), host.clone());
    }
    if let Some(client) = client {
        headers.insert(
            HeaderName::from_static("x-forwarded-for"),
            HeaderValue::from_str(&client.ip().to_string())?,
        );
    }
    Ok(headers)
}

#[derive(Debug, thiserror::Error)]
#[error("a header cannot be forwarded")]
pub(crate) struct InvalidHeader(#[from] InvalidHeaderValue);

#[derive(Debug, thiserror::Error)]
enum ProxyError {
    #[error(transparent)]
    Header(#[from] InvalidHeader),
    #[error("cannot build the request to the service")]
    Request(#[from] HttpError),
    #[error("cannot connect to the service at {addr}")]
    Connect {
        addr: SocketAddr,
        #[source]
        source: io::Error,
    },
    #[error("the service did not answer in time")]
    Timeout(#[from] Elapsed),
    #[error("HTTP exchange with the service failed")]
    Http(#[from] hyper::Error),
}

impl IntoResponse for ProxyError {
    fn into_response(self) -> Response {
        warn!(error = ?self, "service proxy failed");
        let (status, code, hint) = match self {
            Self::Header(_) | Self::Request(_) => (
                StatusCode::BAD_REQUEST,
                "bad_service_request",
                "Check the request path and headers.",
            ),
            Self::Connect { .. } | Self::Timeout(_) | Self::Http(_) => (
                StatusCode::BAD_GATEWAY,
                "service_unreachable",
                "Check that the service runs: services.get shows its status, services.logs its output.",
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

async fn forward(
    state: &AppState,
    row: &Row,
    actor: &Actor,
    request: Request,
    target: &str,
) -> Response {
    let agent = request.extensions().get::<AgentCall>().copied();
    let token = match actor_token(state, actor, &row.manifest, agent.as_ref()).await {
        Ok(token) => token,
        Err(error) => return error.into_response(),
    };
    let addr = match runtime::address(state, &row.manifest, row.port()).await {
        Ok(addr) => addr,
        Err(error) => return error.into_response(),
    };
    match send(addr, request, target, token.as_deref()).await {
        Ok(response) => response,
        Err(error) => error.into_response(),
    }
}

async fn send(
    addr: SocketAddr,
    mut request: Request,
    target: &str,
    token: Option<&str>,
) -> Result<Response, ProxyError> {
    let client = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0);
    let headers = service_headers(request.headers(), addr, token, client)?;
    let request_id = headers.get(REQUEST_ID).cloned();
    let downstream = is_upgrade(request.headers()).then(|| upgrade::on(&mut request));
    let mut outgoing = HttpRequest::builder()
        .method(request.method())
        .uri(target)
        .body(request.into_body())?;
    *outgoing.headers_mut() = headers;
    let stream = timeout(CONNECT_TIMEOUT, TcpStream::connect(addr))
        .await?
        .map_err(|source| ProxyError::Connect { addr, source })?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(async move {
        if let Err(error) = connection.with_upgrades().await {
            debug!(%error, "service connection closed");
        }
    });
    let mut response = timeout(RESPONSE_TIMEOUT, sender.send_request(outgoing)).await??;
    if let (Some(downstream), StatusCode::SWITCHING_PROTOCOLS) = (downstream, response.status()) {
        let upstream = upgrade::on(&mut response);
        tokio::spawn(tunnel(downstream, upstream));
        let (parts, _) = response.into_parts();
        return Ok(Response::from_parts(parts, Body::empty()));
    }
    let (mut parts, body) = response.into_parts();
    for name in HOP_BY_HOP {
        parts.headers.remove(name);
    }
    if let Some(id) = request_id {
        parts.headers.insert(REQUEST_ID, id);
    }
    Ok(Response::from_parts(parts, Body::new(body)))
}

async fn tunnel(downstream: OnUpgrade, upstream: OnUpgrade) {
    if let Err(error) = splice(downstream, upstream).await {
        debug!(%error, "service websocket closed");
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
    let (down, up) = tokio::try_join!(downstream, upstream)?;
    copy_bidirectional(&mut TokioIo::new(down), &mut TokioIo::new(up)).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};

    use std::io;

    use axum::http::{HeaderMap, HeaderName, Request, StatusCode};
    use axum::response::IntoResponse;
    use serde_json::json;

    use super::{ProxyError, module_permissions, service_headers};

    const LOCAL: SocketAddr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 17500);

    #[test]
    fn proxy_failures_answer_with_the_side_that_failed() {
        let down = ProxyError::Connect {
            addr: LOCAL,
            source: io::Error::other("refused"),
        };
        assert_eq!(down.into_response().status(), StatusCode::BAD_GATEWAY);
        let bad = Request::builder()
            .method("NOT A METHOD")
            .body(())
            .unwrap_err();
        let bad = ProxyError::Request(bad);
        assert_eq!(bad.into_response().status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn every_x_omz_and_x_forwarded_header_from_outside_is_dropped() {
        let headers = incoming(&[("x-omz-module", "forged"), ("x-forwarded-port", "1")]);
        let out = service_headers(&headers, LOCAL, None, None).unwrap();
        assert!(out.get("x-omz-module").is_none());
        assert!(out.get("x-forwarded-port").is_none());
    }
    use crate::manifest::Manifest;

    fn manifest() -> Manifest {
        serde_json::from_value(json!({
            "id": "hello", "name": "Hello", "version": "1",
            "runtime": {"image": "localhost/hello:1"},
            "permissions": {"hello:greet": "Greet"}
        }))
        .unwrap()
    }

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn permissions_are_the_module_s_own_with_levels_implied() {
        let all = strings(&["hello:read", "hello:write", "hello:admin", "hello:greet"]);
        let cases: [(&[&str], &[&str]); 6] = [
            (
                &["admin"],
                &["hello:read", "hello:write", "hello:admin", "hello:greet"],
            ),
            (
                &["hello:admin"],
                &["hello:read", "hello:write", "hello:admin", "hello:greet"],
            ),
            (&["hello:write"], &["hello:read", "hello:write"]),
            (&["member", "hello:read", "people:read"], &["hello:read"]),
            (&["hello:greet"], &["hello:greet"]),
            (&["people:admin"], &[]),
        ];
        assert_eq!(module_permissions(&strings(&["admin"]), &manifest()), all);
        for (roles, expected) in cases {
            assert_eq!(
                module_permissions(&strings(roles), &manifest()),
                strings(expected),
                "{roles:?}"
            );
        }
    }

    fn incoming(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.append(
                HeaderName::from_bytes(name.as_bytes()).unwrap(),
                value.parse().unwrap(),
            );
        }
        headers
    }

    #[test]
    fn server_credentials_and_spoofed_headers_never_reach_the_service() {
        let headers = incoming(&[
            ("authorization", "Bearer omz_k_secret"),
            ("cookie", "omz_session=abc; theme=dark"),
            ("cookie", "vendor=7"),
            ("x-omz-actor", "forged"),
            ("x-forwarded-for", "6.6.6.6"),
            ("connection", "keep-alive"),
            ("host", "work.example.com"),
            ("accept", "text/event-stream"),
        ]);
        let client: SocketAddr = "203.0.113.9:5000".parse().unwrap();
        let out = service_headers(&headers, LOCAL, Some("tok"), Some(client)).unwrap();
        assert!(out.get("authorization").is_none());
        assert!(out.get("connection").is_none());
        assert_eq!(out["cookie"], "theme=dark; vendor=7");
        assert_eq!(out["x-omz-actor"], "tok");
        assert_eq!(out["x-forwarded-for"], "203.0.113.9");
        assert_eq!(out["x-forwarded-host"], "work.example.com");
        assert_eq!(out["x-forwarded-proto"], "https");
        assert_eq!(out["host"], "127.0.0.1:17500");
        assert_eq!(out["accept"], "text/event-stream");
        assert_eq!(out["x-request-id"].len(), 36);
    }

    #[test]
    fn an_upgrade_header_without_connection_upgrade_is_dropped() {
        let headers = incoming(&[("upgrade", "h2c"), ("connection", "keep-alive")]);
        let out = service_headers(&headers, LOCAL, None, None).unwrap();
        assert!(out.get("upgrade").is_none());
        assert!(out.get("connection").is_none());
        let headers = incoming(&[("connection", "upgrade")]);
        let out = service_headers(&headers, LOCAL, None, None).unwrap();
        assert!(out.get("connection").is_none());
    }

    #[test]
    fn anonymous_calls_carry_no_actor_and_keep_their_request_id() {
        let headers = incoming(&[
            ("cookie", "omz_session=abc"),
            ("x-request-id", "req-1"),
            ("upgrade", "websocket"),
            ("connection", "Upgrade"),
            ("te", "trailers"),
        ]);
        let out = service_headers(&headers, LOCAL, None, None).unwrap();
        assert!(out.get("te").is_none());
        assert!(out.get("x-omz-actor").is_none());
        assert!(out.get("cookie").is_none());
        assert!(out.get("x-forwarded-for").is_none());
        assert_eq!(out["x-request-id"], "req-1");
        assert_eq!(out["upgrade"], "websocket");
        assert_eq!(out["connection"], "upgrade");
    }
}
