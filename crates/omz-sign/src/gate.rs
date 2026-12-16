//! The Sign host: what recipients reach at `sign.<domain>` (or Sign's dedicated port). The server's host proxy
//! sends that host here, a listener on the loopback, which passes recipients' pages to the engine and answers
//! 404 for the engine's own accounts, settings, admin and API pages: nobody signs in to the engine.

use std::net::{Ipv4Addr, SocketAddr};
use std::result::Result as StdResult;
use std::sync::{PoisonError, RwLock};
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::Request;
use axum::http::header::{CONTENT_TYPE, HOST, ORIGIN};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use omz_core::{AppState, Error, Result};
use reqwest::Client;
use reqwest::redirect::Policy;
use tokio::net::TcpListener;
use tokio::sync::OnceCell;
use tracing::warn;
use url::Url;

static ADDRESS: OnceCell<SocketAddr> = OnceCell::const_new();
static UPSTREAM: RwLock<Option<Upstream>> = RwLock::new(None);

/// Where the gate sends recipients, and the origin the engine expects of its own pages.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Upstream {
    addr: SocketAddr,
    /// `https://sign.example.com`: the engine's `NEXT_PUBLIC_WEBAPP_URL`, which its CSRF check compares with `Origin`.
    origin: String,
}
/// The largest request body passed on, such as a signature image.
const MAX_BODY: usize = 64 << 20;
const TIMEOUT: Duration = Duration::from_secs(300);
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

/// Path prefixes of the engine that recipients never need.
const CLOSED: [&str; 22] = [
    "/signin",
    "/signup",
    "/forgot-password",
    "/reset-password",
    "/verify-email",
    "/unverified-account",
    "/check-email",
    "/admin",
    "/settings",
    "/inbox",
    "/dashboard",
    "/t/",
    "/o/",
    "/embed",
    "/team",
    "/organisation",
    "/api/v1/",
    "/api/v2/",
    "/api/v2-beta/",
    "/api/auth/email-password",
    "/api/auth/oauth",
    "/api/auth/passkey",
];

/// Whether recipients may reach `path` of the engine.
pub(crate) fn open(path: &str) -> bool {
    path != "/" && !CLOSED.iter().any(|prefix| path.starts_with(prefix))
}

/// Points the gate at the engine's address; `public_url` is where the engine thinks its pages are.
pub(crate) fn point_at(addr: SocketAddr, public_url: &str) {
    let origin = Url::parse(public_url).map_or_else(
        |_bad| String::new(),
        |url| url.origin().ascii_serialization(),
    );
    *UPSTREAM.write().unwrap_or_else(PoisonError::into_inner) = Some(Upstream { addr, origin });
}

fn upstream() -> Option<Upstream> {
    UPSTREAM
        .read()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
}

/// The `Origin` to pass on. The engine accepts changes only from its own origin, the Sign host's canonical
/// address. A page the browser opened under another name of the same host, such as its IP address and port
/// next to `sign.<domain>`, sends that name as its origin; the request is still same-origin, so it passes on
/// as the canonical origin. Any other origin passes on unchanged and the engine refuses it.
pub(crate) fn origin_for(
    origin: Option<&str>,
    host: Option<&str>,
    canonical: &str,
) -> Option<String> {
    let origin = origin?;
    let same_site = host.is_some_and(|host| {
        origin
            .strip_prefix("https://")
            .or_else(|| origin.strip_prefix("http://"))
            .is_some_and(|rest| rest.eq_ignore_ascii_case(host))
    });
    Some(if same_site && !canonical.is_empty() {
        canonical.to_owned()
    } else {
        origin.to_owned()
    })
}

/// Starts the gate once and answers its loopback address.
pub(crate) async fn start(_app: AppState) -> Result<SocketAddr> {
    ADDRESS
        .get_or_try_init(|| async {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                .await
                .map_err(|error| unavailable(&format!("cannot open the Sign host: {error}")))?;
            let addr = listener
                .local_addr()
                .map_err(|error| unavailable(&format!("cannot open the Sign host: {error}")))?;
            let client = Client::builder()
                .redirect(Policy::none())
                .timeout(TIMEOUT)
                .build()
                .map_err(Error::HttpClient)?;
            let router = Router::new().fallback(move |request: Request| {
                let client = client.clone();
                async move { pass(&client, request).await }
            });
            tokio::spawn(async move {
                if let Err(error) = axum::serve(listener, router).await {
                    warn!(%error, "the Sign host stopped");
                }
            });
            Ok(addr)
        })
        .await
        .copied()
}

fn unavailable(message: &str) -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "sign_not_ready",
        message: message.to_owned(),
        hint: "sign.admin_status shows the engine.",
    }
}

fn closed() -> Response {
    (
        StatusCode::NOT_FOUND,
        [(CONTENT_TYPE, "text/plain; charset=utf-8")],
        "Nothing here. Open the signing link you were sent.\n",
    )
        .into_response()
}

fn passed(headers: &HeaderMap) -> impl Iterator<Item = (&HeaderName, &HeaderValue)> {
    headers
        .iter()
        .filter(|(name, _)| !HOP_BY_HOP.contains(&name.as_str()) && *name != HOST)
}

/// Sends `request` on to the engine and its answer back.
#[cfg_attr(test, mutants::skip)]
async fn pass(client: &Client, request: Request) -> Response {
    if !open(request.uri().path()) {
        return closed();
    }
    let Some(upstream) = upstream() else {
        return unavailable("the signing engine is not running").into_response();
    };
    match forward(client, &upstream, request).await {
        Ok(response) => response,
        Err(response) => *response,
    }
}

#[cfg_attr(test, mutants::skip)]
async fn forward(
    client: &Client,
    upstream: &Upstream,
    request: Request,
) -> StdResult<Response, Box<Response>> {
    let target = format!(
        "http://{}{}",
        upstream.addr,
        request.uri().path_and_query().map_or("/", |pq| pq.as_str())
    );
    let (parts, body) = request.into_parts();
    let bytes = to_bytes(body, MAX_BODY).await.map_err(|_too_large| {
        Box::new((StatusCode::PAYLOAD_TOO_LARGE, "too large\n").into_response())
    })?;
    let mut outgoing = client.request(parts.method, target).body(bytes);
    for (name, value) in passed(&parts.headers).filter(|(name, _)| **name != ORIGIN) {
        outgoing = outgoing.header(name, value);
    }
    let text = |name| {
        parts
            .headers
            .get(name)
            .and_then(|value: &HeaderValue| value.to_str().ok())
    };
    if let Some(origin) = origin_for(text(ORIGIN), text(HOST), &upstream.origin) {
        outgoing = outgoing.header(ORIGIN, origin);
    }
    if let Some(host) = parts.headers.get(HOST) {
        outgoing = outgoing.header("x-forwarded-host", host);
    }
    let answer = outgoing.send().await.map_err(|error| {
        warn!(%error, "the signing engine did not answer through the Sign host");
        Box::new(unavailable("the signing engine does not answer").into_response())
    })?;
    let status = answer.status();
    let headers = answer.headers().clone();
    let body = answer.bytes().await.map_err(|error| {
        warn!(%error, "the signing engine's answer broke off");
        Box::new(unavailable("the signing engine's answer broke off").into_response())
    })?;
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    for (name, value) in passed(&headers) {
        response.headers_mut().append(name.clone(), value.clone());
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::{open, origin_for};

    #[test]
    fn same_origin_pages_under_another_name_pass_as_the_canonical_origin() {
        let canonical = "https://sign.example.com";
        assert_eq!(
            origin_for(
                Some("https://192.0.2.4:7446"),
                Some("192.0.2.4:7446"),
                canonical
            )
            .as_deref(),
            Some(canonical)
        );
        assert_eq!(
            origin_for(
                Some("https://sign.example.com"),
                Some("sign.example.com"),
                canonical
            )
            .as_deref(),
            Some(canonical)
        );
        assert_eq!(
            origin_for(
                Some("https://evil.example.net"),
                Some("sign.example.com"),
                canonical
            )
            .as_deref(),
            Some("https://evil.example.net"),
            "a cross-site origin stays, so the engine refuses it"
        );
        assert_eq!(origin_for(None, Some("sign.example.com"), canonical), None);
    }

    #[test]
    fn recipients_reach_signing_pages_and_nothing_else() {
        for path in [
            "/sign/n7nUoxt-rmllWvnqYD6QB",
            "/sign/n7nUoxt-rmllWvnqYD6QB/complete",
            "/d/dl1",
            "/api/trpc/field.signFieldWithToken",
            "/assets/app.css",
            "/api/health",
            "/api/files/presigned-get-url",
        ] {
            assert!(open(path), "{path}");
        }
        for path in [
            "/",
            "/signin",
            "/signup",
            "/forgot-password",
            "/admin/users",
            "/t/personal_x/documents",
            "/settings/profile",
            "/api/v2/document",
            "/api/v1/documents",
            "/api/auth/email-password/signup",
            "/api/auth/email-password/authorize",
            "/embed/sign/x",
        ] {
            assert!(!open(path), "{path}");
        }
    }
}
