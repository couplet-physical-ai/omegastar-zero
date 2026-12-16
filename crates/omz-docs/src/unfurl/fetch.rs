//! The pinned fetcher: one deadline over DNS, connect, TLS and reads; every answer address-checked and the socket
//! pinned to it; at most 3 redirects, each re-checked; the type checked before the body; a capped body; no URL
//! logged.

use std::mem;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use axum::body::Bytes;
use omz_docmodel::sniff::{self, ImageKind};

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
/// The largest image the proxy serves.
pub const MAX_IMAGE_BYTES: usize = 5 << 20;
/// Image bytes a size probe reads.
pub const MAX_PROBE_BYTES: usize = 64 << 10;
const PAGE_ACCEPT: &str = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1";
const IMAGE_ACCEPT: &str = "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9,*/*;q=0.1";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Page,
    Image,
}

/// What a fetch reads: a page head, a whole image, or an image's first bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Want {
    kind: Kind,
    max_bytes: usize,
    /// A body cut at `max_bytes` (or by a slow host) is still an answer
    partial_ok: bool,
}

impl Want {
    pub const PAGE: Self = Self {
        kind: Kind::Page,
        max_bytes: MAX_PAGE_BYTES,
        partial_ok: true,
    };
    pub const IMAGE: Self = Self {
        kind: Kind::Image,
        max_bytes: MAX_IMAGE_BYTES,
        partial_ok: false,
    };
    pub const PROBE: Self = Self {
        kind: Kind::Image,
        max_bytes: MAX_PROBE_BYTES,
        partial_ok: true,
    };
}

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
    #[error("the body is larger than allowed")]
    TooLarge,
    #[error("the body is not a raster image")]
    NotImage,
}

impl FetchError {
    /// The host was slow to answer, so trying again later may work.
    pub fn is_timeout(self) -> bool {
        matches!(self, Self::Timeout | Self::DnsTimeout)
    }
}

/// Image bytes whose magic names a raster kind (never SVG or anything scriptable).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Image {
    pub kind: ImageKind,
    pub bytes: Bytes,
}

impl Image {
    pub fn sniff(bytes: Vec<u8>) -> Option<Self> {
        let kind = sniff::image_kind(&bytes);
        (kind != ImageKind::None).then(|| Self {
            kind,
            bytes: bytes.into(),
        })
    }

    pub fn mime(&self) -> &'static str {
        sniff::mime(self.kind)
    }
}

/// A 200 answer's bytes (a page's head, cut when `truncated`), read from `url` (the final hop).
#[derive(Clone, Debug)]
pub struct Fetched {
    pub url: SafeUrl,
    pub body: Vec<u8>,
    pub truncated: bool,
    /// The declared `Content-Length`
    pub content_length: Option<u64>,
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
    fetch(policy, url, blocked, Want::PAGE, deadline).await
}

/// The whole image at `url` (at most 5 MiB), sniffed: anything but PNG, JPEG, GIF, WebP, AVIF or ICO is refused.
pub async fn image(
    policy: Policy,
    url: &str,
    blocked: &[&str],
    deadline: Instant,
) -> Result<Image, FetchError> {
    let fetched = fetch(policy, url, blocked, Want::IMAGE, deadline).await?;
    Image::sniff(fetched.body).ok_or(FetchError::NotImage)
}

/// What `want` asks of `url`, under the same policy, redirects and deadline as [`page`].
pub async fn fetch(
    policy: Policy,
    url: &str,
    blocked: &[&str],
    want: Want,
    deadline: Instant,
) -> Result<Fetched, FetchError> {
    let mut current = policy::check(url, blocked).ok_or(FetchError::Url)?;
    for _ in 0..=MAX_REDIRECTS {
        match hop(policy, &current, want, deadline).await? {
            Hop::Done(fetched) => return Ok(*fetched),
            Hop::Redirect(location) => {
                current = policy::resolve(&location, &current.url, blocked)
                    .ok_or(FetchError::RedirectRefused)?;
            }
        }
    }
    Err(FetchError::TooManyRedirects)
}

async fn hop(
    policy: Policy,
    url: &SafeUrl,
    want: Want,
    deadline: Instant,
) -> Result<Hop, FetchError> {
    let addrs = resolve(policy, url, deadline).await?;
    let client = client(url, &addrs, deadline)?;
    let request = client.get(url.url.clone()).headers(request_headers(want));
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
    let content_length = response.content_length();
    gate(response.headers(), content_length, want)?;
    let (body, truncated) = read_body(&mut response, want, deadline).await?;
    Ok(Hop::Done(Box::new(Fetched {
        url: url.clone(),
        body,
        truncated,
        content_length,
    })))
}

// Decided before a body byte is read: the type, the encoding and a declared length.
fn gate(headers: &HeaderMap, length: Option<u64>, want: Want) -> Result<(), FetchError> {
    let mime = content_type(headers);
    let typed = match want.kind {
        Kind::Page => mime == "text/html" || mime == "application/xhtml+xml",
        Kind::Image => image_type_ok(&mime),
    };
    if !typed {
        return Err(FetchError::ContentType);
    }
    let over = length.is_some_and(|n| usize::try_from(n).map_or(true, |n| n > want.max_bytes));
    if over && !want.partial_ok {
        return Err(FetchError::TooLarge);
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

/// Before reading an image body: `image/*` but never SVG, or an unlabeled blob (CDNs mislabel images).
pub fn image_type_ok(mime: &str) -> bool {
    if mime.contains("svg") || mime.contains("xml") {
        return false;
    }
    mime.starts_with("image/")
        || matches!(
            mime,
            "" | "application/octet-stream" | "binary/octet-stream"
        )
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

fn request_headers(want: Want) -> HeaderMap {
    let mut headers = HeaderMap::new();
    let accept = match want.kind {
        Kind::Page => PAGE_ACCEPT,
        Kind::Image => IMAGE_ACCEPT,
    };
    headers.insert(header::ACCEPT, HeaderValue::from_static(accept));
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

async fn read_body(response: &mut Response, want: Want, deadline: Instant) -> Body {
    let mut body = Vec::new();
    loop {
        let chunk = match timeout_at(deadline, response.chunk()).await {
            Ok(Ok(Some(chunk))) => chunk,
            Ok(Ok(None)) => return Ok((body, false)),
            Ok(Err(_)) => return cut(body, want, FetchError::Protocol),
            Err(_) => return cut(body, want, FetchError::Timeout),
        };
        if let Some(done) = take(&mut body, &chunk, want) {
            return done;
        }
    }
}

// Appends a chunk; `Some` ends the read: the cap was passed, or a page's head ended.
fn take(body: &mut Vec<u8>, chunk: &[u8], want: Want) -> Option<Body> {
    let from = body.len().saturating_sub(8);
    let room = want.max_bytes.saturating_sub(body.len());
    body.extend_from_slice(chunk.get(..chunk.len().min(room)).unwrap_or_default());
    if chunk.len() > room {
        return Some(if want.partial_ok {
            Ok((mem::take(body), true))
        } else {
            Err(FetchError::TooLarge)
        });
    }
    if want.kind == Kind::Page && html::head_ended(body, from) {
        return Some(Ok((mem::take(body), true)));
    }
    None
}

// A cut page or probe is still an answer when something arrived; a cut image is not.
fn cut(body: Vec<u8>, want: Want, error: FetchError) -> Body {
    if body.is_empty() || !want.partial_ok {
        Err(error)
    } else {
        Ok((body, true))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        FetchError, MAX_IMAGE_BYTES, MAX_PAGE_BYTES, MAX_PROBE_BYTES, Want, cut, gate,
        image_type_ok, request_headers, take,
    };
    use reqwest::header::{self, HeaderMap, HeaderValue};

    #[test]
    fn bodies_stop_past_the_cap_not_at_it() {
        assert!(take(&mut Vec::new(), &vec![b'a'; MAX_PAGE_BYTES], Want::PAGE).is_none());
        let mut body = Vec::new();
        let cut = take(&mut body, &vec![b'a'; MAX_PAGE_BYTES + 1], Want::PAGE)
            .unwrap()
            .unwrap();
        assert_eq!((cut.0.len(), cut.1), (MAX_PAGE_BYTES, true));
        assert!(take(&mut b"<head>".to_vec(), b"<title>", Want::PAGE).is_none());
        assert!(
            take(&mut b"<title>x".to_vec(), b"</head>", Want::PAGE)
                .unwrap()
                .unwrap()
                .1
        );
    }

    #[test]
    fn requests_ask_for_plain_html() {
        let headers = request_headers(Want::PAGE);
        assert_eq!(headers["accept-encoding"], "identity");
        assert!(headers["accept"].to_str().unwrap().starts_with("text/html"));
        assert_eq!(headers["connection"], "close");
        assert_eq!(headers["accept-language"], "en-US,en;q=0.8");
    }

    #[test]
    fn images_ask_for_raster_types_and_are_never_cut() {
        let headers = request_headers(Want::IMAGE);
        assert!(
            headers["accept"]
                .to_str()
                .unwrap()
                .starts_with("image/avif")
        );
        let mut body = Vec::new();
        assert!(take(&mut body, &vec![0; MAX_IMAGE_BYTES], Want::IMAGE).is_none());
        assert_eq!(
            take(&mut body, &[0], Want::IMAGE).unwrap().unwrap_err(),
            FetchError::TooLarge
        );
        let mut probe = Vec::new();
        let cut_probe = take(&mut probe, &vec![0; MAX_PROBE_BYTES + 1], Want::PROBE)
            .unwrap()
            .unwrap();
        assert_eq!((cut_probe.0.len(), cut_probe.1), (MAX_PROBE_BYTES, true));
        assert!(take(&mut b"x".to_vec(), b"</head>", Want::PROBE).is_none());
        assert_eq!(
            cut(vec![1], Want::IMAGE, FetchError::Timeout).unwrap_err(),
            FetchError::Timeout
        );
        assert_eq!(
            cut(vec![1], Want::PROBE, FetchError::Timeout).unwrap(),
            (vec![1], true)
        );
        assert_eq!(
            cut(Vec::new(), Want::PROBE, FetchError::Protocol).unwrap_err(),
            FetchError::Protocol
        );
    }

    #[test]
    fn the_gate_checks_type_and_declared_length_per_want() {
        let typed = |mime: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_str(mime).unwrap());
            headers
        };
        assert_eq!(gate(&typed("text/html"), None, Want::PAGE), Ok(()));
        assert_eq!(
            gate(&typed("image/png"), None, Want::PAGE),
            Err(FetchError::ContentType)
        );
        assert_eq!(gate(&typed("image/png"), None, Want::IMAGE), Ok(()));
        assert_eq!(
            gate(&typed("text/html"), None, Want::IMAGE),
            Err(FetchError::ContentType)
        );
        let big = Some(u64::try_from(MAX_IMAGE_BYTES).unwrap() + 1);
        assert_eq!(
            gate(&typed("image/png"), big, Want::IMAGE),
            Err(FetchError::TooLarge)
        );
        assert_eq!(gate(&typed("image/png"), big, Want::PROBE), Ok(()));
        let exact = Some(u64::try_from(MAX_IMAGE_BYTES).unwrap());
        assert_eq!(gate(&typed("image/png"), exact, Want::IMAGE), Ok(()));
        for (mime, ok) in [
            ("image/webp", true),
            ("", true),
            ("application/octet-stream", true),
            ("binary/octet-stream", true),
            ("image/svg+xml", false),
            ("text/xml", false),
            ("application/json", false),
        ] {
            assert_eq!(image_type_ok(mime), ok, "{mime}");
        }
        assert!(FetchError::Timeout.is_timeout());
        assert!(FetchError::DnsTimeout.is_timeout());
        assert!(!FetchError::Status(404).is_timeout());
    }
}
