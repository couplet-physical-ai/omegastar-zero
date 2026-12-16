//! Service hosts: services that need a host of their own instead of a path under the server's.
//! With a domain, a service with prefix `chat` is served at `chat.<domain>` with its own certificate;
//! without one, at its dedicated port with the pinned certificate.
//! The daemon reverse-proxies either to the service's plain-HTTP upstream.
//! The registry lives in the `server.hostnames` setting.

use std::io;
use std::net::{IpAddr, SocketAddr};
use std::ops::RangeInclusive;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::header::{CONNECTION, HOST, UPGRADE};
use axum::http::uri::PathAndQuery;
use axum::http::{
    Error as HttpError, HeaderMap, HeaderName, HeaderValue, Request as HttpRequest, StatusCode,
    header::InvalidHeaderValue,
};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use hyper::client::conn::http1;
use hyper::upgrade::{self, OnUpgrade};
use hyper_util::rt::TokioIo;
use omz_core::{AppState, Error, settings};
use serde::{Deserialize, Serialize};
use tokio::io::copy_bidirectional;
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio::time::error::Elapsed;
use tokio::time::timeout;
use tracing::{debug, warn};
use url::Url;
use utoipa::ToSchema;

use crate::SetupError;
use crate::machine::Setup;
use crate::tls::CertStatus;

/// Settings key of the registry.
pub const SETTING: &str = "server.hostnames";
/// Dedicated ports handed out to services that name none. 7444 stays free for chat, 7445 is the push bouncer.
pub const PORTS: RangeInclusive<u16> = 7446..=7499;
/// Ports a service may not take: HTTPS, the server's default port, chat, the push bouncer and the default
/// internal listener. The server's own listen and internal ports are taken as well.
const RESERVED_PORTS: [u16; 5] = [443, 7443, 7444, 7445, 7480];
/// Prefixes that name the server itself in common setups.
const RESERVED_PREFIXES: [&str; 2] = ["www", "api"];
/// Serializes registry changes across requests and processes.
const LOCK_KEY: i64 = 0x6f6d_7a68_6f73_7473;
/// The response header that tells clients the server's address once its domain's certificate is active.
pub const PUBLIC_URL_HEADER: &str = "x-omz-public-url";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Long enough for long-polling services.
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(300);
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

/// A service asking for a host of its own.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Hostname {
    /// The service's id, e.g. `erp`; one entry per service.
    pub service: String,
    /// One DNS label: the service is served at `<prefix>.<domain>`.
    pub prefix: String,
    /// Where the service listens for plain HTTP: `host:port`, an address, a DNS name or a K3s Service name.
    pub upstream: String,
    /// Dedicated port when the server has no domain; one from 7446-7499 when absent.
    pub port: Option<u16>,
}

/// A registered service host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Entry {
    pub service: String,
    pub prefix: String,
    pub upstream: String,
    pub port: u16,
}

/// The certificate state of a service host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct HostCert {
    pub status: CertStatus,
    pub not_after: Option<String>,
}

/// A service host as the API shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct HostnameView {
    pub service: String,
    pub prefix: String,
    pub upstream: String,
    pub port: u16,
    /// `<prefix>.<domain>`, or null without a domain.
    pub host: Option<String>,
    /// Where people open the service.
    pub url: String,
    /// Null without a domain: the dedicated port serves the pinned certificate.
    pub certificate: Option<HostCert>,
}

/// The live copy of the registry that routing reads.
#[derive(Debug)]
pub struct Registry {
    entries: watch::Sender<Vec<Entry>>,
}

impl Default for Registry {
    fn default() -> Self {
        Self {
            entries: watch::channel(Vec::new()).0,
        }
    }
}

impl Registry {
    pub fn entries(&self) -> Vec<Entry> {
        self.entries.borrow().clone()
    }

    /// Changes of the registry, for the listeners on the dedicated ports.
    pub fn subscribe(&self) -> watch::Receiver<Vec<Entry>> {
        self.entries.subscribe()
    }

    pub(crate) fn replace(&self, entries: Vec<Entry>) {
        self.entries.send_if_modified(|current| {
            let changed = *current != entries;
            *current = entries;
            changed
        });
    }
}

fn invalid(field: &'static str, message: String) -> SetupError {
    SetupError::Field {
        code: "invalid_hostname",
        field,
        message,
    }
}

fn is_label(text: &str) -> bool {
    (1..=63).contains(&text.len())
        && !text.starts_with('-')
        && !text.ends_with('-')
        && text
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// `host:port` with a port, nothing else: what the proxy connects to.
fn valid_upstream(text: &str) -> Result<String, SetupError> {
    let bad = || invalid("upstream", format!("upstream {text} is not host:port"));
    let port: u16 = text
        .rsplit_once(':')
        .and_then(|(_, port)| port.parse().ok())
        .ok_or_else(bad)?;
    let url = Url::parse(&format!("http://{text}/")).map_err(|error| {
        invalid(
            "upstream",
            format!("upstream {text} is not host:port: {error}"),
        )
    })?;
    let plain = url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none();
    match url.host_str() {
        Some(host) if plain && !host.is_empty() => Ok(format!("{host}:{port}")),
        _ => Err(bad()),
    }
}

/// Checks `hostname` and places it among `others` (every other service), keeping its old port when it had one.
/// `own` are the server's own ports: where it listens, and its internal listener.
pub(crate) fn place(
    hostname: &Hostname,
    old: Option<&Entry>,
    others: &[Entry],
    own: [u16; 2],
) -> Result<Entry, SetupError> {
    let service = hostname.service.trim();
    if !is_label(service) {
        return Err(invalid(
            "service",
            format!("service {service} is not a lowercase id of letters, digits and dashes"),
        ));
    }
    let prefix = hostname.prefix.trim().to_ascii_lowercase();
    if !is_label(&prefix) || RESERVED_PREFIXES.contains(&prefix.as_str()) {
        return Err(invalid(
            "prefix",
            format!("prefix {prefix} is not one DNS label, or is reserved (www, api)"),
        ));
    }
    let upstream = valid_upstream(hostname.upstream.trim())?;
    if let Some(other) = others.iter().find(|other| other.prefix == prefix) {
        return Err(taken(format!(
            "prefix {prefix} is taken by {}",
            other.service
        )));
    }
    let free = |port: u16| {
        !own.contains(&port)
            && !RESERVED_PORTS.contains(&port)
            && others.iter().all(|other| other.port != port)
    };
    let port = match hostname.port.or(old.map(|old| old.port)) {
        Some(port) if port < 1024 => {
            return Err(invalid("port", format!("port {port} is below 1024")));
        }
        Some(port) if !free(port) => {
            return Err(taken(format!("port {port} is in use")));
        }
        Some(port) => port,
        None => PORTS
            .clone()
            .find(|port| free(*port))
            .ok_or_else(|| taken("every port from 7446 to 7499 is in use".to_owned()))?,
    };
    Ok(Entry {
        service: service.to_owned(),
        prefix,
        upstream,
        port,
    })
}

fn taken(message: String) -> SetupError {
    SetupError::Core(Error::Domain {
        status: StatusCode::CONFLICT,
        code: "hostname_taken",
        message,
        hint: "Pick another prefix or port, or remove the other service's host first.",
    })
}

/// The registry from the database, sorted by service.
pub async fn list(state: &AppState) -> Result<Vec<Entry>, Error> {
    let mut entries: Vec<Entry> = settings::get(state.db()?.pool(), SETTING)
        .await?
        .unwrap_or_default();
    entries.sort_by(|a, b| a.service.cmp(&b.service));
    Ok(entries)
}

/// Adds or changes the host of `hostname.service`, then routes and certificates follow.
/// Returns the entry and the whole registry.
pub(crate) async fn put(
    state: &AppState,
    hostname: &Hostname,
) -> Result<(Entry, Vec<Entry>), SetupError> {
    let mut tx = state.db()?.pool().begin().await.map_err(Error::from)?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(LOCK_KEY)
        .execute(&mut *tx)
        .await
        .map_err(Error::from)?;
    let mut entries: Vec<Entry> = settings::get(&mut *tx, SETTING).await?.unwrap_or_default();
    let service = hostname.service.trim();
    let old = entries.iter().position(|entry| entry.service == service);
    let old_entry = old.map(|index| entries.remove(index));
    let entry = place(
        hostname,
        old_entry.as_ref(),
        &entries,
        [
            state.config().listen.port(),
            state.config().services.internal_port,
        ],
    )?;
    entries.push(entry.clone());
    entries.sort_by(|a, b| a.service.cmp(&b.service));
    settings::set(&mut *tx, SETTING, &entries).await?;
    tx.commit().await.map_err(Error::from)?;
    Ok((entry, entries))
}

/// Removes the host of `service`; true when there was one. Returns the remaining registry.
pub(crate) async fn delete(
    state: &AppState,
    service: &str,
) -> Result<(bool, Vec<Entry>), SetupError> {
    let mut tx = state.db()?.pool().begin().await.map_err(Error::from)?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(LOCK_KEY)
        .execute(&mut *tx)
        .await
        .map_err(Error::from)?;
    let mut entries: Vec<Entry> = settings::get(&mut *tx, SETTING).await?.unwrap_or_default();
    let before = entries.len();
    entries.retain(|entry| entry.service != service);
    let removed = entries.len() != before;
    if removed {
        settings::set(&mut *tx, SETTING, &entries).await?;
    }
    tx.commit().await.map_err(Error::from)?;
    Ok((removed, entries))
}

/// Registers a service host from Rust (bundled services, add-ons); the same as `PUT /api/v1/server/hostnames/{service}`.
pub async fn register(state: &AppState, hostname: Hostname) -> Result<Entry, SetupError> {
    let (entry, entries) = put(state, &hostname).await?;
    if let Some(setup) = crate::running() {
        setup.set_hostnames(entries);
    }
    Ok(entry)
}

/// Removes the host of `service`; true when there was one.
pub async fn unregister(state: &AppState, service: &str) -> Result<bool, SetupError> {
    let (removed, entries) = delete(state, service).await?;
    if let Some(setup) = crate::running() {
        setup.set_hostnames(entries);
    }
    Ok(removed)
}

/// How `entry` is reached with `domain`, or at `address` without one.
pub(crate) fn view(
    entry: &Entry,
    domain: Option<&str>,
    address: IpAddr,
    cert: impl Fn(&str) -> HostCert,
) -> HostnameView {
    let host = domain.map(|domain| format!("{}.{domain}", entry.prefix));
    let url = match &host {
        Some(host) => format!("https://{host}"),
        None => format!("https://{}", SocketAddr::new(address, entry.port)),
    };
    HostnameView {
        service: entry.service.clone(),
        prefix: entry.prefix.clone(),
        upstream: entry.upstream.clone(),
        port: entry.port,
        certificate: host.as_deref().map(cert),
        host,
        url,
    }
}

/// The registered entry that `host` (a Host header, maybe with a port) names under `domain`.
pub(crate) fn matching<'a>(host: &str, domain: &str, entries: &'a [Entry]) -> Option<&'a Entry> {
    let name = host
        .rsplit_once(':')
        .filter(|(_, port)| port.chars().all(|c| c.is_ascii_digit()))
        .map_or(host, |(name, _)| name)
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let prefix = name.strip_suffix(domain)?.strip_suffix('.')?;
    entries.iter().find(|entry| entry.prefix == prefix)
}

fn request_host(request: &Request) -> Option<String> {
    request
        .headers()
        .get(HOST)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .or_else(|| request.uri().authority().map(ToString::to_string))
}

/// The outermost layer of the server: requests for a service host go to its upstream; every other
/// response says the server's address once the domain's certificate is active.
pub async fn front(State(setup): State<Setup>, request: Request, next: Next) -> Response {
    let domain = setup.current_domain();
    if let Some(domain) = &domain
        && let Some(host) = request_host(&request)
        && let Some(entry) = matching(&host, domain, &setup.hostnames().entries()).cloned()
    {
        return proxy(&entry, &host, request).await;
    }
    let mut response = next.run(request).await;
    if let Some(domain) = domain
        && setup.tls().resolver().name_cert(&domain).status == CertStatus::Active
        && let Ok(value) = HeaderValue::from_str(&format!("https://{domain}"))
    {
        response
            .headers_mut()
            .insert(HeaderName::from_static(PUBLIC_URL_HEADER), value);
    }
    response
}

/// What the dedicated port of `service` serves: every request goes to the service's upstream.
pub fn port_app(setup: Setup, service: String) -> Router {
    Router::new().fallback(move |request: Request| {
        let setup = setup.clone();
        let service = service.clone();
        async move {
            let entry = setup
                .hostnames()
                .entries()
                .into_iter()
                .find(|entry| entry.service == service);
            match entry {
                Some(entry) => {
                    let host = request_host(&request)
                        .unwrap_or_else(|| format!("{}:{}", setup.address(), entry.port));
                    proxy(&entry, &host, request).await
                }
                None => Error::NotFound {
                    what: "service host",
                }
                .into_response(),
            }
        }
    })
}

fn is_upgrade(headers: &HeaderMap) -> bool {
    headers
        .get(CONNECTION)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .split(',')
                .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
        })
}

/// The headers the upstream gets: the client's, without hop-by-hop and forwarding ones, with the original
/// host and `X-Forwarded-Proto/Host/For`.
pub(crate) fn upstream_headers(
    incoming: &HeaderMap,
    host: &str,
    client: Option<IpAddr>,
) -> Result<HeaderMap, ProxyError> {
    let upgrade = is_upgrade(incoming);
    let mut headers = HeaderMap::new();
    for (name, value) in incoming {
        let text = name.as_str();
        let hop = HOP_BY_HOP.contains(&text) && !(upgrade && *name == UPGRADE);
        if !hop && !text.starts_with("x-forwarded-") && *name != HOST {
            headers.append(name, value.clone());
        }
    }
    if upgrade {
        headers.insert(CONNECTION, HeaderValue::from_static("upgrade"));
    }
    let host = HeaderValue::from_str(host)?;
    headers.insert(HOST, host.clone());
    headers.insert(
        HeaderName::from_static("x-forwarded-proto"),
        HeaderValue::from_static("https"),
    );
    headers.insert(HeaderName::from_static("x-forwarded-host"), host);
    if let Some(client) = client
        && let Ok(value) = HeaderValue::from_str(&client.to_string())
    {
        headers.insert(HeaderName::from_static("x-forwarded-for"), value);
    }
    Ok(headers)
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum ProxyError {
    #[error("the Host header cannot be forwarded")]
    Header(#[from] InvalidHeaderValue),
    #[error("cannot build the request to the service")]
    Request(#[from] HttpError),
    #[error("cannot connect to the service at {upstream}")]
    Connect {
        upstream: String,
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
        warn!(error = ?self, "service host proxy failed");
        let (status, code, hint) = match self {
            Self::Header(_) | Self::Request(_) => (
                StatusCode::BAD_REQUEST,
                "bad_service_request",
                "Check the request path and headers.",
            ),
            Self::Connect { .. } | Self::Timeout(_) | Self::Http(_) => (
                StatusCode::BAD_GATEWAY,
                "service_unreachable",
                "Check that the service runs and listens at the upstream in GET /api/v1/server/hostnames.",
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

/// Sends `request` to `entry`'s upstream as HTTP/1.1, bridging websocket upgrades.
#[cfg_attr(test, mutants::skip)]
async fn proxy(entry: &Entry, host: &str, request: Request) -> Response {
    match send(&entry.upstream, host, request).await {
        Ok(response) => response,
        Err(error) => error.into_response(),
    }
}

async fn send(upstream: &str, host: &str, mut request: Request) -> Result<Response, ProxyError> {
    let client = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0.ip());
    let headers = upstream_headers(request.headers(), host, client)?;
    let downstream = is_upgrade(request.headers()).then(|| upgrade::on(&mut request));
    let target = request
        .uri()
        .path_and_query()
        .map_or("/", PathAndQuery::as_str)
        .to_owned();
    let mut outgoing = HttpRequest::builder()
        .method(request.method())
        .uri(target)
        .body(request.into_body())?;
    *outgoing.headers_mut() = headers;
    let stream = timeout(CONNECT_TIMEOUT, TcpStream::connect(upstream))
        .await?
        .map_err(|source| ProxyError::Connect {
            upstream: upstream.to_owned(),
            source,
        })?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(async move {
        if let Err(error) = connection.with_upgrades().await {
            debug!(%error, "service host connection closed");
        }
    });
    let mut response = timeout(RESPONSE_TIMEOUT, sender.send_request(outgoing)).await??;
    if let (Some(downstream), StatusCode::SWITCHING_PROTOCOLS) = (downstream, response.status()) {
        let upstream = upgrade::on(&mut response);
        tokio::spawn(bridge(downstream, upstream));
    }
    Ok(response.map(Body::new))
}

async fn bridge(downstream: OnUpgrade, upstream: OnUpgrade) {
    let (Ok(downstream), Ok(upstream)) = tokio::join!(downstream, upstream) else {
        return;
    };
    let mut downstream = TokioIo::new(downstream);
    let mut upstream = TokioIo::new(upstream);
    if let Err(error) = copy_bidirectional(&mut downstream, &mut upstream).await {
        debug!(%error, "service host upgrade closed");
    }
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, SocketAddr};
    use std::slice;
    use std::time::Duration;

    use axum::Router;
    use axum::body::{Body, to_bytes};
    use axum::extract::{ConnectInfo, Request};
    use axum::http::header::{AUTHORIZATION, CONNECTION, COOKIE, HOST, UPGRADE};
    use axum::http::{HeaderMap, HeaderValue, StatusCode};
    use axum::middleware::from_fn_with_state;
    use axum::response::Response;
    use axum::routing::get;
    use omz_core::Error;
    use serde_json::{Value, json};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::time::timeout;
    use tower::ServiceExt;

    use super::{
        Entry, HostCert, Hostname, PUBLIC_URL_HEADER, Registry, front, is_label, matching, place,
        port_app, upstream_headers, valid_upstream, view,
    };
    use crate::SetupError;
    use crate::testing::{fixture, fixture_with_db};
    use crate::tls::CertStatus;

    fn entry(service: &str, prefix: &str, port: u16) -> Entry {
        Entry {
            service: service.to_owned(),
            prefix: prefix.to_owned(),
            upstream: "10.0.0.5:8080".to_owned(),
            port,
        }
    }

    fn hostname(service: &str, prefix: &str, port: Option<u16>) -> Hostname {
        Hostname {
            service: service.to_owned(),
            prefix: prefix.to_owned(),
            upstream: "10.0.0.5:8080".to_owned(),
            port,
        }
    }

    fn code(error: SetupError) -> &'static str {
        match Error::from(error) {
            Error::Domain { code, .. }
            | Error::Conflict { code, .. }
            | Error::BadRequest { code, .. }
            | Error::Invalid { code, .. } => code,
            other @ (Error::Unauthorized
            | Error::Forbidden { .. }
            | Error::NotFound { .. }
            | Error::NotReady
            | Error::Upstream { .. }
            | Error::Db(_)
            | Error::Migrate(_)
            | Error::Json(_)
            | Error::HttpClient(_)) => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn labels_are_lowercase_dns_labels() {
        for good in ["a", "erp", "my-app2", &"x".repeat(63)] {
            assert!(is_label(good), "{good}");
        }
        for bad in ["", "-a", "a-", "A", "a.b", "a_b", &"x".repeat(64)] {
            assert!(!is_label(bad), "{bad}");
        }
    }

    #[test]
    fn upstreams_are_host_and_port_only() {
        assert_eq!(valid_upstream("10.0.0.5:8080").unwrap(), "10.0.0.5:8080");
        assert_eq!(
            valid_upstream("erp.apps.svc.cluster.local:80").unwrap(),
            "erp.apps.svc.cluster.local:80"
        );
        assert_eq!(valid_upstream("[fd00::5]:8080").unwrap(), "[fd00::5]:8080");
        assert_eq!(valid_upstream("Erp:81").unwrap(), "erp:81");
        assert_eq!(valid_upstream("erp:80").unwrap(), "erp:80");
        for bad in [
            "erp",
            "erp:",
            "erp:80/x",
            "u@erp:80",
            "erp:80?a",
            "erp:99999",
            ":80",
            "",
            "erp:+80",
        ] {
            assert!(valid_upstream(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn placing_checks_the_service_and_prefix_and_normalizes() {
        let placed = place(&hostname("erp", " ERP ", None), None, &[], [7443, 7480]).unwrap();
        assert_eq!(placed, entry("erp", "erp", 7446));
        let failed = |error: SetupError| {
            let body = Error::from(error).body().error;
            (body.code, body.fields.into_keys().collect::<Vec<_>>())
        };
        let wanted = |field: &str| ("invalid_hostname".to_owned(), vec![field.to_owned()]);
        assert_eq!(
            failed(place(&hostname("Erp", "erp", None), None, &[], [7443, 7480]).unwrap_err()),
            wanted("service")
        );
        for prefix in ["www", "api", "a.b", ""] {
            let error = place(&hostname("erp", prefix, None), None, &[], [7443, 7480]).unwrap_err();
            assert_eq!(failed(error), wanted("prefix"), "{prefix}");
        }
        let mut bad = hostname("erp", "erp", None);
        bad.upstream = "nope".to_owned();
        assert_eq!(
            failed(place(&bad, None, &[], [7443, 7480]).unwrap_err()),
            wanted("upstream")
        );
        assert_eq!(
            failed(place(&hostname("erp", "erp", Some(80)), None, &[], [7443, 7480]).unwrap_err()),
            wanted("port")
        );
    }

    #[test]
    fn ports_are_given_kept_or_the_lowest_free_one() {
        let others = [entry("crm", "crm", 7446), entry("wiki", "wiki", 7448)];
        let auto = place(&hostname("erp", "erp", None), None, &others, [7447, 7480]).unwrap();
        assert_eq!(auto.port, 7449);
        let old = entry("erp", "erp", 7460);
        let kept = place(
            &hostname("erp", "books", None),
            Some(&old),
            &others,
            [7443, 7480],
        )
        .unwrap();
        assert_eq!((kept.port, kept.prefix.as_str()), (7460, "books"));
        let given = place(
            &hostname("erp", "erp", Some(9000)),
            Some(&old),
            &others,
            [7443, 7480],
        )
        .unwrap();
        assert_eq!(given.port, 9000);
        for (port, wanted) in [
            (80, "invalid_hostname"),
            (7446, "hostname_taken"),
            (7443, "hostname_taken"),
            (7444, "hostname_taken"),
            (7445, "hostname_taken"),
            (7480, "hostname_taken"),
            (8443, "hostname_taken"),
        ] {
            let error = place(
                &hostname("erp", "erp", Some(port)),
                None,
                &others,
                [8443, 7480],
            )
            .unwrap_err();
            assert_eq!(code(error), wanted, "{port}");
        }
        let taken = place(&hostname("erp", "crm", None), None, &others, [7443, 7480]).unwrap_err();
        assert_eq!(code(taken), "hostname_taken");
        let internal = place(&hostname("erp", "erp", Some(7490)), None, &[], [7443, 7490]);
        assert_eq!(code(internal.unwrap_err()), "hostname_taken");
        let full: Vec<Entry> = (7446..=7499)
            .map(|port| entry(&format!("s{port}"), &format!("p{port}"), port))
            .collect();
        let error = place(&hostname("erp", "erp", None), None, &full, [7443, 7480]).unwrap_err();
        assert_eq!(code(error), "hostname_taken");
    }

    #[test]
    fn hosts_match_by_prefix_under_the_domain_only() {
        let entries = [entry("erp", "erp", 7446)];
        let found = |host: &str| matching(host, "work.example.com", &entries).map(|e| e.port);
        assert_eq!(found("erp.work.example.com"), Some(7446));
        assert_eq!(found("ERP.work.example.com:443"), Some(7446));
        assert_eq!(found("erp.work.example.com."), Some(7446));
        assert_eq!(found("x.erp.work.example.com"), None);
        assert_eq!(found("work.example.com"), None);
        assert_eq!(found("erpwork.example.com"), None);
        assert_eq!(found("crm.work.example.com"), None);
        assert_eq!(found("erp.other.example.com"), None);
    }

    #[test]
    fn views_use_the_domain_or_the_dedicated_port() {
        let address: IpAddr = "203.0.113.7".parse().unwrap();
        let cert = |name: &str| HostCert {
            status: CertStatus::Issuing,
            not_after: Some(name.to_owned()),
        };
        let with = view(
            &entry("erp", "erp", 7446),
            Some("work.example.com"),
            address,
            cert,
        );
        assert_eq!(with.host.as_deref(), Some("erp.work.example.com"));
        assert_eq!(with.url, "https://erp.work.example.com");
        assert_eq!(
            with.certificate.and_then(|c| c.not_after).as_deref(),
            Some("erp.work.example.com")
        );
        let without = view(&entry("erp", "erp", 7446), None, address, cert);
        assert_eq!(without.host, None);
        assert_eq!(without.url, "https://203.0.113.7:7446");
        assert_eq!(without.certificate, None);
        let v6 = view(
            &entry("erp", "erp", 7446),
            None,
            "2001:db8::1".parse().unwrap(),
            cert,
        );
        assert_eq!(v6.url, "https://[2001:db8::1]:7446");
    }

    #[test]
    fn upstreams_get_the_original_host_and_forwarding_headers() {
        let mut incoming = HeaderMap::new();
        incoming.insert(HOST, HeaderValue::from_static("evil"));
        incoming.insert(AUTHORIZATION, HeaderValue::from_static("Bearer x"));
        incoming.insert(COOKIE, HeaderValue::from_static("s=1"));
        incoming.insert("keep-alive", HeaderValue::from_static("5"));
        incoming.insert("x-forwarded-for", HeaderValue::from_static("1.2.3.4"));
        incoming.insert(UPGRADE, HeaderValue::from_static("websocket"));
        let client = Some("198.51.100.9".parse().unwrap());
        let plain = upstream_headers(&incoming, "erp.work.example.com", client).unwrap();
        assert_eq!(plain[HOST], "erp.work.example.com");
        assert_eq!(plain["x-forwarded-host"], "erp.work.example.com");
        assert_eq!(plain["x-forwarded-proto"], "https");
        assert_eq!(plain["x-forwarded-for"], "198.51.100.9");
        assert_eq!(plain[AUTHORIZATION], "Bearer x");
        assert_eq!(plain[COOKIE], "s=1");
        assert!(plain.get("keep-alive").is_none());
        assert!(plain.get(UPGRADE).is_none());
        assert!(plain.get(CONNECTION).is_none());
        incoming.insert(CONNECTION, HeaderValue::from_static("keep-alive, Upgrade"));
        let socket = upstream_headers(&incoming, "erp.work.example.com", None).unwrap();
        assert_eq!(socket[UPGRADE], "websocket");
        assert_eq!(socket[CONNECTION], "upgrade");
        assert!(socket.get("x-forwarded-for").is_none());
        assert!(upstream_headers(&incoming, "bad\nhost", None).is_err());
    }

    #[test]
    fn the_registry_tells_subscribers_about_changes_only() {
        let registry = Registry::default();
        let changes = registry.subscribe();
        registry.replace(Vec::new());
        assert!(!changes.has_changed().unwrap());
        registry.replace(vec![entry("erp", "erp", 7446)]);
        assert!(changes.has_changed().unwrap());
        assert_eq!(registry.entries(), [entry("erp", "erp", 7446)]);
    }

    /// An upstream that answers with the request's method, path and headers.
    async fn echo() -> String {
        let app = Router::new().fallback(|request: Request| async move {
            let headers: serde_json::Map<String, Value> = request
                .headers()
                .iter()
                .map(|(name, value)| (name.to_string(), json!(value.to_str().unwrap())))
                .collect();
            axum::Json(json!({
                "method": request.method().as_str(),
                "path": request.uri().to_string(),
                "headers": headers,
            }))
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        addr.to_string()
    }

    async fn body(response: Response) -> Value {
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    }

    #[tokio::test]
    async fn service_hosts_are_proxied_and_other_hosts_pass_through() {
        let fx = fixture(&[]);
        let upstream = echo().await;
        let mut erp = entry("erp", "erp", 7446);
        erp.upstream.clone_from(&upstream);
        fx.setup.set_hostnames(vec![erp]);
        fx.setup.announce_domain("work.example.com");
        let app = Router::new()
            .route("/", get(|| async { "daemon" }))
            .layer(from_fn_with_state(fx.setup.clone(), front));
        let mut request = Request::builder()
            .uri("/x?y=1")
            .method("POST")
            .header(HOST, "erp.work.example.com")
            .body(Body::empty())
            .unwrap();
        request
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([198, 51, 100, 9], 5000))));
        let proxied = body(app.clone().oneshot(request).await.unwrap()).await;
        assert_eq!(proxied["method"], "POST");
        assert_eq!(proxied["path"], "/x?y=1");
        assert_eq!(proxied["headers"]["host"], "erp.work.example.com");
        assert_eq!(proxied["headers"]["x-forwarded-for"], "198.51.100.9");
        let own = Request::builder()
            .uri("/")
            .header(HOST, "work.example.com")
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(own).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        // The domain's certificate is not active yet: clients keep the address.
        assert!(response.headers().get(PUBLIC_URL_HEADER).is_none());
        fx.setup.set_hostnames(vec![entry("erp", "erp", 7446)]);
        let mut dead = fx.setup.hostnames().entries();
        dead[0].upstream = "127.0.0.1:1".to_owned();
        fx.setup.set_hostnames(dead);
        let request = Request::builder()
            .uri("/")
            .header(HOST, "erp.work.example.com")
            .body(Body::empty())
            .unwrap();
        let failed = app.oneshot(request).await.unwrap();
        assert_eq!(failed.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(body(failed).await["error"]["code"], "service_unreachable");
    }

    /// An upstream that switches protocols, then answers `ping` with `pong`.
    async fn switching() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            read_head(&mut stream).await;
            let head =
                "HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: echo\r\n\r\n";
            stream.write_all(head.as_bytes()).await.unwrap();
            let mut ping = [0_u8; 4];
            stream.read_exact(&mut ping).await.unwrap();
            if &ping == b"ping" {
                stream.write_all(b"pong").await.unwrap();
            }
        });
        addr.to_string()
    }

    async fn read_head(stream: &mut TcpStream) -> String {
        let mut head = Vec::new();
        let mut byte = [0_u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).await.unwrap();
            head.extend_from_slice(&byte);
        }
        String::from_utf8(head).unwrap()
    }

    #[tokio::test]
    async fn upgrades_are_bridged_to_the_service() {
        let fx = fixture(&[]);
        let mut chat = entry("chat", "chat", 7446);
        chat.upstream = switching().await;
        fx.setup.set_hostnames(vec![chat]);
        let app = port_app(fx.setup.clone(), "chat".to_owned());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
        });
        let mut client = TcpStream::connect(addr).await.unwrap();
        let request =
            "GET /socket HTTP/1.1\r\nHost: chat\r\nConnection: upgrade\r\nUpgrade: echo\r\n\r\n";
        client.write_all(request.as_bytes()).await.unwrap();
        let head = read_head(&mut client).await;
        assert!(head.starts_with("HTTP/1.1 101"), "{head}");
        client.write_all(b"ping").await.unwrap();
        let mut pong = [0_u8; 4];
        timeout(Duration::from_secs(5), client.read_exact(&mut pong))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&pong, b"pong");
    }

    #[tokio::test]
    async fn dedicated_ports_proxy_their_service_only() {
        let fx = fixture(&[]);
        let mut erp = entry("erp", "erp", 7446);
        erp.upstream = echo().await;
        fx.setup.set_hostnames(vec![erp]);
        let request = Request::builder().uri("/a").body(Body::empty()).unwrap();
        let proxied = body(
            port_app(fx.setup.clone(), "erp".to_owned())
                .oneshot(request)
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(proxied["path"], "/a");
        assert_eq!(proxied["headers"]["host"], "203.0.113.7:7446");
        let request = Request::builder().uri("/a").body(Body::empty()).unwrap();
        let gone = port_app(fx.setup.clone(), "crm".to_owned())
            .oneshot(request)
            .await
            .unwrap();
        assert_eq!(gone.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn the_registry_is_stored_sorted_and_keeps_ports() {
        let Some((fx, _dsn)) = fixture_with_db(&[]).await else {
            return;
        };
        let app = fx.setup.app();
        assert_eq!(super::list(app).await.unwrap(), Vec::<Entry>::new());
        let (wiki, _) = super::put(app, &hostname("wiki", "wiki", None))
            .await
            .unwrap();
        let (erp, all) = super::put(app, &hostname("erp", "erp", None))
            .await
            .unwrap();
        assert_eq!((wiki.port, erp.port), (7446, 7447));
        assert_eq!(
            all.iter().map(|e| e.service.as_str()).collect::<Vec<_>>(),
            ["erp", "wiki"]
        );
        let (moved, _) = super::put(app, &hostname("erp", "books", None))
            .await
            .unwrap();
        assert_eq!((moved.port, moved.prefix.as_str()), (7447, "books"));
        let taken = super::put(app, &hostname("crm", "books", None))
            .await
            .unwrap_err();
        assert_eq!(code(taken), "hostname_taken");
        assert_eq!(super::list(app).await.unwrap().len(), 2);
        let (removed, rest) = super::delete(app, "erp").await.unwrap();
        assert!(removed);
        assert_eq!(rest, slice::from_ref(&wiki));
        let (again, _) = super::delete(app, "erp").await.unwrap();
        assert!(!again);
        assert_eq!(super::list(app).await.unwrap(), slice::from_ref(&wiki));
        let crm = super::register(app, hostname("crm", "crm", Some(1024)))
            .await
            .unwrap();
        assert_eq!(crm.port, 1024);
        assert!(super::unregister(app, "crm").await.unwrap());
        assert!(!super::unregister(app, "crm").await.unwrap());
        assert_eq!(fx.setup.hostnames().entries(), Vec::<Entry>::new());
        crate::load_hostnames(&fx.setup).await;
        assert_eq!(fx.setup.hostnames().entries(), [wiki]);
    }
}
