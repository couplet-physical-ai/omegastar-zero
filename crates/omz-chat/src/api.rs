use std::fmt::Debug;
use std::time::Duration;

use axum::http::header::{AUTHORIZATION, COOKIE, HOST};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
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
    use axum::http::header::{AUTHORIZATION, CONNECTION, CONTENT_TYPE, COOKIE, HOST, TE};
    use axum::http::{HeaderMap, HeaderValue, Method};

    use super::{is_long_poll, proxy_headers};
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
}
