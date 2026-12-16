//! The pinned fetcher: one deadline over DNS, connect, TLS and reads; every answer address-checked and the socket
//! pinned to it; at most 3 redirects, each re-checked; the type checked before the body; a capped body; no URL
//! logged.

use std::mem;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use reqwest::header::{self, HeaderMap, HeaderValue};
use reqwest::{Client, Response, redirect};
use tokio::net::lookup_host;
use tokio::time::{Instant, timeout_at};

use super::html;
use super::policy::{self, SafeUrl};

pub const USER_AGENT: &str = "Mozilla/5.0 (compatible; OmegaStarZeroLinkPreview/1.0)";
pub const MAX_REDIRECTS: usize = 3;
/// Page bytes read at most (reading also stops at `</head>` or `<body`).
pub const MAX_PAGE_BYTES: usize = 1 << 20;
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const PAGE_ACCEPT: &str = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1";

/// Where answers may point. Routes always use `Public`; nothing in config or a request can pick another.
#[derive(Clone, Copy, Debug)]
pub enum Policy {
    /// System DNS; every answer must pass the address policy.
    Public,
    /// Tests only: `resolve` answers for every host, only 127.0.0.1 answers pass, connections go to `port`.
    LoopbackForTests {
        port: u16,
        resolve: fn(&str) -> Vec<IpAddr>,
    },
}

/// Why a fetch was refused or failed (short codes; never the URL).
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum FetchError {
    #[error("the URL policy refused the link")]
    Url,
    #[error("the host did not resolve")]
    Dns,
    #[error("the host lookup timed out")]
    DnsTimeout,
    #[error("the host resolves to a non-public address")]
    PrivateAddress,
    #[error("the connection failed")]
    Connect,
    #[error("the fetch timed out")]
    Timeout,
    #[error("the response broke the protocol")]
    Protocol,
    #[error("the page answered status {0}")]
    Status(u16),
    #[error("a redirect named no location")]
    RedirectWithoutLocation,
    #[error("the URL policy refused a redirect")]
    RedirectRefused,
    #[error("more than 3 redirects")]
    TooManyRedirects,
    #[error("the page is not HTML")]
    ContentType,
    #[error("the page is compressed")]
    Encoding,
}

/// A 200 page's head bytes (cut when `truncated`), read from `url` (the final hop).
#[derive(Clone, Debug)]
pub struct Fetched {
    pub url: SafeUrl,
    pub body: Vec<u8>,
    pub truncated: bool,
}

enum Hop {
    Done(Box<Fetched>),
    Redirect(String),
}

/// The page at `url`, fetched under `policy` before `deadline`. At most 3 redirects, each checked anew.
pub async fn page(
    policy: Policy,
    url: &str,
    blocked: &[&str],
    deadline: Instant,
) -> Result<Fetched, FetchError> {
    let mut current = policy::check(url, blocked).ok_or(FetchError::Url)?;
    for _ in 0..=MAX_REDIRECTS {
        match hop(policy, &current, deadline).await? {
            Hop::Done(fetched) => return Ok(*fetched),
            Hop::Redirect(location) => {
                current = policy::resolve(&location, &current.url, blocked)
                    .ok_or(FetchError::RedirectRefused)?;
            }
        }
    }
    Err(FetchError::TooManyRedirects)
}

async fn hop(policy: Policy, url: &SafeUrl, deadline: Instant) -> Result<Hop, FetchError> {
    let addrs = resolve(policy, url, deadline).await?;
    let client = client(url, &addrs, deadline)?;
    let request = client.get(url.url.clone()).headers(request_headers());
    let mut response = match timeout_at(deadline, request.send()).await {
        Ok(sent) => sent.map_err(|error| classify(&error))?,
        Err(_) => return Err(FetchError::Timeout),
    };
    let status = response.status().as_u16();
    if matches!(status, 301 | 302 | 303 | 307 | 308) {
        return location(response.headers()).map(Hop::Redirect);
    }
    if status != 200 {
        return Err(FetchError::Status(status));
    }
    gate(response.headers())?;
    let (body, truncated) = read_body(&mut response, deadline).await?;
    Ok(Hop::Done(Box::new(Fetched {
        url: url.clone(),
        body,
        truncated,
    })))
}

// Decided before a body byte is read: the type and the encoding.
fn gate(headers: &HeaderMap) -> Result<(), FetchError> {
    let mime = content_type(headers);
    if mime != "text/html" && mime != "application/xhtml+xml" {
        return Err(FetchError::ContentType);
    }
    let encoding = headers
        .get(header::CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("identity");
    if !encoding.trim().eq_ignore_ascii_case("identity") {
        return Err(FetchError::Encoding);
    }
    Ok(())
}

/// `text/html; charset=UTF-8` gives `text/html`.
pub fn content_type(headers: &HeaderMap) -> String {
    let raw = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    raw.split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

async fn resolve(
    policy: Policy,
    url: &SafeUrl,
    deadline: Instant,
) -> Result<Vec<SocketAddr>, FetchError> {
    let answers = match policy {
        Policy::Public => {
            match timeout_at(deadline, lookup_host((url.host.as_str(), url.port))).await {
                Ok(Ok(found)) => found.collect(),
                Ok(Err(_)) => return Err(FetchError::Dns),
                Err(_) => return Err(FetchError::DnsTimeout),
            }
        }
        Policy::LoopbackForTests { port, resolve } => resolve(&url.host)
            .into_iter()
            .map(|ip| SocketAddr::new(ip, port))
            .collect(),
    };
    validated(policy, answers)
}

// One answer the policy refuses rejects the whole host (DNS rebinding cannot pick the good one); IPv4 first.
fn validated(policy: Policy, mut answers: Vec<SocketAddr>) -> Result<Vec<SocketAddr>, FetchError> {
    answers.sort_by_key(|addr| (addr.is_ipv6(), *addr));
    answers.dedup();
    if answers.is_empty() {
        return Err(FetchError::Dns);
    }
    let allowed = |addr: &SocketAddr| match policy {
        Policy::Public => policy::public_addr(addr),
        Policy::LoopbackForTests { .. } => addr.ip() == IpAddr::V4(Ipv4Addr::LOCALHOST),
    };
    if !answers.iter().all(allowed) {
        return Err(FetchError::PrivateAddress);
    }
    Ok(answers)
}

// One client per hop: it reaches only this host, only at the validated addresses, never through a proxy.
fn client(url: &SafeUrl, addrs: &[SocketAddr], deadline: Instant) -> Result<Client, FetchError> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(FetchError::Timeout);
    }
    Client::builder()
        .redirect(redirect::Policy::none())
        .http1_only()
        .no_proxy()
        .referer(false)
        .pool_max_idle_per_host(0)
        .user_agent(USER_AGENT)
        .resolve_to_addrs(&url.host, addrs)
        .connect_timeout(left.min(CONNECT_TIMEOUT))
        .timeout(left)
        .build()
        .map_err(|error| {
            tracing::debug!(%error, "docs: unfurl client");
            FetchError::Connect
        })
}

fn request_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::ACCEPT, HeaderValue::from_static(PAGE_ACCEPT));
    headers.insert(
        header::ACCEPT_LANGUAGE,
        HeaderValue::from_static("en-US,en;q=0.8"),
    );
    headers.insert(
        header::ACCEPT_ENCODING,
        HeaderValue::from_static("identity"),
    );
    headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
    headers
}

fn classify(error: &reqwest::Error) -> FetchError {
    if error.is_timeout() {
        FetchError::Timeout
    } else if error.is_connect() {
        FetchError::Connect
    } else {
        FetchError::Protocol
    }
}

fn location(headers: &HeaderMap) -> Result<String, FetchError> {
    let value = headers
        .get(header::LOCATION)
        .and_then(|value| value.to_str().ok())
        .map_or("", str::trim);
    if value.is_empty() {
        Err(FetchError::RedirectWithoutLocation)
    } else {
        Ok(value.to_owned())
    }
}

type Body = Result<(Vec<u8>, bool), FetchError>;

async fn read_body(response: &mut Response, deadline: Instant) -> Body {
    let mut body = Vec::new();
    loop {
        let chunk = match timeout_at(deadline, response.chunk()).await {
            Ok(Ok(Some(chunk))) => chunk,
            Ok(Ok(None)) => return Ok((body, false)),
            Ok(Err(_)) => return cut(body, FetchError::Protocol),
            Err(_) => return cut(body, FetchError::Timeout),
        };
        if let Some(done) = take(&mut body, &chunk) {
            return done;
        }
    }
}

// Appends a chunk; `Some` ends the read: the cap was passed, or the head ended.
fn take(body: &mut Vec<u8>, chunk: &[u8]) -> Option<Body> {
    let from = body.len().saturating_sub(8);
    let room = MAX_PAGE_BYTES.saturating_sub(body.len());
    body.extend_from_slice(chunk.get(..chunk.len().min(room)).unwrap_or_default());
    if chunk.len() > room || html::head_ended(body, from) {
        return Some(Ok((mem::take(body), true)));
    }
    None
}

// A cut page is still an answer when something arrived.
fn cut(body: Vec<u8>, error: FetchError) -> Body {
    if body.is_empty() {
        Err(error)
    } else {
        Ok((body, true))
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_PAGE_BYTES, request_headers, take};

    #[test]
    fn bodies_stop_past_the_cap_not_at_it() {
        assert!(take(&mut Vec::new(), &vec![b'a'; MAX_PAGE_BYTES]).is_none());
        let mut body = Vec::new();
        let cut = take(&mut body, &vec![b'a'; MAX_PAGE_BYTES + 1])
            .unwrap()
            .unwrap();
        assert_eq!((cut.0.len(), cut.1), (MAX_PAGE_BYTES, true));
        assert!(take(&mut b"<head>".to_vec(), b"<title>").is_none());
        assert!(
            take(&mut b"<title>x".to_vec(), b"</head>")
                .unwrap()
                .unwrap()
                .1
        );
    }

    #[test]
    fn requests_ask_for_plain_html() {
        let headers = request_headers();
        assert_eq!(headers["accept-encoding"], "identity");
        assert!(headers["accept"].to_str().unwrap().starts_with("text/html"));
        assert_eq!(headers["connection"], "close");
        assert_eq!(headers["accept-language"], "en-US,en;q=0.8");
    }
}
