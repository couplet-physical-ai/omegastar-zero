use std::fmt::Debug;
use std::time::Duration;

use axum::http::header::{AUTHORIZATION, CONTENT_TYPE, COOKIE, HOST, RETRY_AFTER};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::Response;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use omz_core::{AppState, Error, Result, settings};
use reqwest::{RequestBuilder, Url};

use crate::storage::Account;

const EXTERNAL_HOST_SETTING: &str = "chat.external_host";
const LONG_POLL_TIMEOUT: Duration = Duration::from_secs(90);

pub(super) struct ProxyRequest<'a> {
    pub(super) method: Method,
    pub(super) path: &'a str,
    pub(super) query: Option<&'a str>,
    pub(super) headers: &'a HeaderMap,
}

pub(super) async fn authenticated_request(
    state: &AppState,
    account: &Account,
    method: Method,
    path: &str,
    query: Option<&str>,
) -> Result<RequestBuilder> {
    let host = external_host(state).await?;
    let headers = proxy_headers(&HeaderMap::new(), &host, Some(account))?;
    request(state, method, path, query, headers)
}

pub(super) async fn proxy_request(
    state: &AppState,
    account: &Account,
    incoming: ProxyRequest<'_>,
) -> Result<RequestBuilder> {
    let host = external_host(state).await?;
    let headers = proxy_headers(incoming.headers, &host, Some(account))?;
    request(
        state,
        incoming.method,
        incoming.path,
        incoming.query,
        headers,
    )
}

pub(super) async fn unauthenticated_request(
    state: &AppState,
    method: Method,
    path: &str,
) -> Result<RequestBuilder> {
    let host = external_host(state).await?;
    let headers = proxy_headers(&HeaderMap::new(), &host, None)?;
    request(state, method, path, None, headers)
}

pub(super) fn proxy_headers(
    incoming: &HeaderMap,
    host: &str,
    account: Option<&Account>,
) -> Result<HeaderMap> {
    let mut headers = HeaderMap::new();
    for (name, value) in incoming {
        if is_hop_header(name.as_str()) || name == AUTHORIZATION || name == COOKIE {
            continue;
        }
        headers.append(name.clone(), value.clone());
    }
    headers.insert(HOST, header_value(host)?);
    if let Some(account) = account {
        let credentials = format!("{}:{}", account.delivery_email, account.api_key);
        let encoded = STANDARD.encode(credentials);
        let value = HeaderValue::from_str(&format!("Basic {encoded}")).map_err(invalid_header)?;
        headers.insert(AUTHORIZATION, value);
    }
    Ok(headers)
}

pub(super) async fn external_host(state: &AppState) -> Result<String> {
    if let Some(host) = settings::get::<String>(state.db()?.pool(), EXTERNAL_HOST_SETTING).await? {
        return Ok(host);
    }
    let url = zulip_url(state)?;
    let host = url.host_str().ok_or_else(missing_host_error)?;
    match url.port() {
        Some(port) => Ok(format!("{host}:{port}")),
        None => Ok(host.to_owned()),
    }
}

pub(super) fn zulip_url(state: &AppState) -> Result<Url> {
    let base = state.config().zulip.url.as_deref().ok_or(Error::NotReady)?;
    Url::parse(base).map_err(invalid_service_url)
}

pub(super) fn endpoint_url(base: &Url, path: &str, query: Option<&str>) -> Result<Url> {
    let base = base.as_str().trim_end_matches('/');
    let path = path.trim_start_matches('/');
    let mut url = Url::parse(&format!("{base}/{path}")).map_err(invalid_service_url)?;
    url.set_query(query);
    Ok(url)
}

fn request(
    state: &AppState,
    method: Method,
    path: &str,
    query: Option<&str>,
    headers: HeaderMap,
) -> Result<RequestBuilder> {
    let base = zulip_url(state)?;
    let url = endpoint_url(&base, path, query)?;
    let long_poll = is_long_poll(&method, path);
    let request = state.http().request(method, url).headers(headers);
    if long_poll {
        Ok(request.timeout(LONG_POLL_TIMEOUT))
    } else {
        Ok(request)
    }
}

fn is_long_poll(method: &Method, path: &str) -> bool {
    *method == Method::GET && path.ends_with("/events")
}

fn header_value(value: &str) -> Result<HeaderValue> {
    HeaderValue::from_str(value).map_err(invalid_header)
}

fn is_hop_header(name: &str) -> bool {
    matches!(
        name,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

/// Seconds a client waits before retrying while Zulip starts.
const RETRY_SECONDS: u16 = 5;

/// Zulip does not answer yet, as right after a reboot.
pub(super) fn starting() -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "chat_starting",
        message: "chat is starting".to_owned(),
        hint: "Chat is still starting; retry in a few seconds.",
    }
}

/// A request to Zulip that got no answer: Zulip is starting when it refused the connection or
/// timed out.
pub(super) fn upstream(source: reqwest::Error) -> Error {
    if source.is_connect() || source.is_timeout() {
        tracing::info!(error = %source, "chat is not answering yet");
        return starting();
    }
    Error::Upstream {
        service: "chat",
        source,
    }
}

/// Fails with [`starting`] when Zulip's web server answers that its application is not up yet:
/// a 502, 503 or 504 that is not one of Zulip's own JSON answers.
pub(super) fn ensure_up(response: reqwest::Response) -> Result<reqwest::Response> {
    let json = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/json"));
    let gateway = matches!(response.status().as_u16(), 502..=504);
    if gateway && !json {
        return Err(starting());
    }
    Ok(response)
}

/// Adds `Retry-After` to every 503 the chat routes answer.
pub(super) async fn retry_after(mut response: Response) -> Response {
    if response.status() == StatusCode::SERVICE_UNAVAILABLE {
        response
            .headers_mut()
            .insert(RETRY_AFTER, HeaderValue::from(RETRY_SECONDS));
    }
    response
}

fn invalid_header(source: impl Debug) -> Error {
    tracing::error!(error = ?source, "invalid chat upstream header");
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "chat_invalid_upstream_header",
        message: "chat proxy could not build an upstream header".to_owned(),
        hint: "Check the chat service host setting.",
    }
}

fn invalid_service_url(source: impl Debug) -> Error {
    tracing::error!(error = ?source, "invalid chat service URL");
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "chat_not_configured",
        message: "chat service URL is missing or invalid".to_owned(),
        hint: "Configure the bundled chat service URL, then retry.",
    }
}

fn missing_host_error() -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "chat_not_configured",
        message: "chat service URL does not contain a host".to_owned(),
        hint: "Configure the bundled chat service URL, then retry.",
    }
}

#[cfg(test)]
mod tests {
    use std::net;

    use axum::Router;
    use axum::http::header::{
        AUTHORIZATION, CONNECTION, CONTENT_TYPE, COOKIE, HOST, RETRY_AFTER, TE,
    };
    use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::get;
    use omz_core::Error;
    use omz_core::crypto::crypto_provider;
    use tokio::net::TcpListener;

    use super::{ensure_up, is_long_poll, proxy_headers, retry_after, starting, upstream};
    use crate::storage::Account;

    #[test]
    fn proxy_headers_replace_host_and_auth_and_drop_cookies() {
        let mut incoming = HeaderMap::new();
        incoming.insert(HOST, HeaderValue::from_static("browser.invalid"));
        incoming.insert(AUTHORIZATION, HeaderValue::from_static("Bearer caller"));
        incoming.insert(COOKIE, HeaderValue::from_static("session=caller"));
        incoming.insert(CONNECTION, HeaderValue::from_static("keep-alive"));
        incoming.insert(TE, HeaderValue::from_static("trailers"));
        incoming.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        let account = Account {
            zulip_user_id: 27,
            delivery_email: "person@example.test".to_owned(),
            api_key: "zulip-key".to_owned(),
        };

        let headers = proxy_headers(&incoming, "chat.example.test:7444", Some(&account)).unwrap();

        assert_eq!(headers[HOST], "chat.example.test:7444");
        assert_eq!(
            headers[AUTHORIZATION],
            "Basic cGVyc29uQGV4YW1wbGUudGVzdDp6dWxpcC1rZXk="
        );
        assert_eq!(headers[CONTENT_TYPE], "application/json");
        assert!(!headers.contains_key(COOKIE));
        assert!(!headers.contains_key(CONNECTION));
        assert!(!headers.contains_key(TE));
    }

    #[test]
    fn proxy_headers_leave_authorization_absent_for_server_settings() {
        let headers = proxy_headers(&HeaderMap::new(), "chat.example.test", None).unwrap();
        assert_eq!(headers[HOST], "chat.example.test");
        assert!(!headers.contains_key(AUTHORIZATION));
    }

    #[test]
    fn only_get_events_requests_use_the_long_poll_timeout() {
        assert!(is_long_poll(&Method::GET, "/api/v1/events"));
        assert!(is_long_poll(&Method::GET, "/events"));
        assert!(!is_long_poll(&Method::POST, "/api/v1/events"));
        assert!(!is_long_poll(&Method::GET, "/api/v1/messages"));
    }

    fn client() -> reqwest::Client {
        drop(crypto_provider().install_default());
        reqwest::Client::new()
    }

    async fn answer(status: u16, content_type: &'static str) -> reqwest::Response {
        let app = Router::new().route(
            "/",
            get(move || async move {
                (
                    StatusCode::from_u16(status).unwrap(),
                    [(CONTENT_TYPE, content_type)],
                    "x",
                )
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        client().get(url).send().await.unwrap()
    }

    fn code(error: &Error) -> String {
        error.body().error.code
    }

    #[tokio::test]
    async fn a_zulip_still_starting_answers_chat_starting() {
        for status in [502, 503, 504] {
            let error = ensure_up(answer(status, "text/html").await).unwrap_err();
            assert_eq!(code(&error), "chat_starting", "{status}");
            assert_eq!(error.status(), StatusCode::SERVICE_UNAVAILABLE);
        }
        for (status, kind) in [
            (502, "application/json"),
            (500, "text/html"),
            (200, "text/html"),
        ] {
            let response = ensure_up(answer(status, kind).await).unwrap();
            assert_eq!(response.status().as_u16(), status);
        }
        let closed = net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let refused = client()
            .get(format!("http://{closed}/"))
            .send()
            .await
            .unwrap_err();
        assert_eq!(code(&upstream(refused)), "chat_starting");
        let bad = reqwest::Client::new()
            .get("http://[::1")
            .send()
            .await
            .unwrap_err();
        assert_eq!(code(&upstream(bad)), "upstream_error");
    }

    #[tokio::test]
    async fn every_503_carries_retry_after() {
        let busy = retry_after(starting().into_response()).await;
        assert_eq!(busy.headers().get(RETRY_AFTER).unwrap(), "5");
        let other = retry_after(Error::NotFound { what: "x" }.into_response()).await;
        assert_eq!(other.headers().get(RETRY_AFTER), None);
    }
}
