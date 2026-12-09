use std::net::{IpAddr, SocketAddr};
use std::sync::OnceLock;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::header::{AUTHORIZATION, HOST};
use axum::http::{HeaderMap, HeaderName, HeaderValue};
use axum::response::{IntoResponse, Response};
use omz_core::{AppState, Error, Result};
use reqwest::Client;
use reqwest::redirect::Policy;

use crate::kc::{base_url, upstream};

static CLIENT: OnceLock<Client> = OnceLock::new();

const HOP_BY_HOP: [&str; 9] = [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];
const FORWARDED_FOR: &str = "x-forwarded-for";
const FORWARDED_HOST: &str = "x-forwarded-host";
const FORWARDED_PROTO: &str = "x-forwarded-proto";

/// Passes `/kc/*` to Keycloak unchanged, streaming both bodies and never following redirects,
/// so browsers can reach the sign-in pages through the server.
pub(crate) async fn proxy(State(state): State<AppState>, request: Request) -> Response {
    forward(&state, request)
        .await
        .unwrap_or_else(IntoResponse::into_response)
}

async fn forward(state: &AppState, request: Request) -> Result<Response> {
    let base = base_url(state)?;
    let (parts, body) = request.into_parts();
    let target = parts.uri.path_and_query().map_or("/", |path| path.as_str());
    let url = base.join(target).map_err(|source| Error::BadRequest {
        code: "invalid_path",
        message: format!("cannot proxy {target}: {source}"),
    })?;
    let peer = parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| addr.ip());
    let authority = parts.uri.authority().map(|a| a.as_str().to_owned());
    let headers = forward_headers(&parts.headers, peer, authority.as_deref());
    let response = client()?
        .request(parts.method, url)
        .headers(headers)
        .body(reqwest::Body::wrap_stream(body.into_data_stream()))
        .send()
        .await
        .map_err(upstream)?;
    let status = response.status();
    let headers = without_hop_by_hop(response.headers());
    let mut answer = Response::new(Body::from_stream(response.bytes_stream()));
    *answer.status_mut() = status;
    *answer.headers_mut() = headers;
    Ok(answer)
}

fn client() -> Result<Client> {
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = Client::builder()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(Error::HttpClient)?;
    Ok(CLIENT.get_or_init(|| client).clone())
}

fn without_hop_by_hop(headers: &HeaderMap) -> HeaderMap {
    headers
        .iter()
        .filter(|(name, _)| !HOP_BY_HOP.contains(&name.as_str()))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect()
}

/// The request headers for Keycloak: hop-by-hop headers and the server's own credentials dropped,
/// `X-Forwarded-For` extended with the peer, `X-Forwarded-Host` set to the host the browser used
/// (port included) and `X-Forwarded-Proto: https`.
pub(crate) fn forward_headers(
    incoming: &HeaderMap,
    peer: Option<IpAddr>,
    authority: Option<&str>,
) -> HeaderMap {
    let mut headers = without_hop_by_hop(incoming);
    headers.remove(HOST);
    let ours = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("Setup ") || value.starts_with("Bearer omz_"));
    if ours {
        headers.remove(AUTHORIZATION);
    }
    let earlier = incoming
        .get(FORWARDED_FOR)
        .and_then(|value| value.to_str().ok());
    let chain = match (earlier, peer) {
        (Some(earlier), Some(peer)) => Some(format!("{earlier}, {peer}")),
        (None, Some(peer)) => Some(peer.to_string()),
        (Some(earlier), None) => Some(earlier.to_owned()),
        (None, None) => None,
    };
    let host = incoming
        .get(HOST)
        .and_then(|value| value.to_str().ok())
        .or(authority);
    for (name, value) in [
        (FORWARDED_FOR, chain.as_deref()),
        (FORWARDED_HOST, host),
        (FORWARDED_PROTO, Some("https")),
    ] {
        if let Some(value) = value.and_then(|v| HeaderValue::from_str(v).ok()) {
            headers.insert(HeaderName::from_static(name), value);
        }
    }
    headers
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, Ipv4Addr};

    use axum::Router;
    use axum::extract::RawQuery;
    use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
    use axum::routing::{any, post};
    use omz_core::config::Service;
    use omz_core::{AppState, Config};
    use serde_json::json;

    use super::{forward_headers, proxy};
    use crate::authenticator;
    use crate::testing::{call, serve};

    #[tokio::test]
    async fn requests_pass_through_and_redirects_come_back_unfollowed() {
        let upstream = Router::new().route(
            "/kc/realms/r/echo",
            post(
                |headers: HeaderMap, RawQuery(query): RawQuery, body: String| async move {
                    let seen =
                        |name: &str| headers.get(name).map(|v| v.to_str().unwrap().to_owned());
                    let echo = json!({
                        "host": seen("x-forwarded-host"),
                        "proto": seen("x-forwarded-proto"),
                    "authorization": seen("authorization"),
                        "query": query,
                        "body": body,
                    });
                    (
                        StatusCode::FOUND,
                        [
                            ("location", "/kc/next"),
                            ("content-type", "application/json"),
                        ],
                        echo.to_string(),
                    )
                },
            ),
        );
        let config = Config {
            keycloak: Service {
                url: Some(format!("{}/kc", serve(upstream).await)),
                ..Service::default()
            },
            ..Config::default()
        };
        let state = AppState::new(config, Vec::new(), authenticator()).unwrap();
        let app = Router::new()
            .route("/kc/{*rest}", any(proxy))
            .with_state(state);
        let (status, headers, body) = call(
            &app,
            Method::POST,
            "/kc/realms/r/echo?a=1&b=2",
            &[
                ("host", "work.example.com:7443"),
                ("authorization", "Bearer eyJhbGciOi.x.y"),
            ],
            Some(json!({"k": "v"})),
        )
        .await;
        assert_eq!(status, StatusCode::FOUND);
        assert_eq!(headers["location"], "/kc/next");
        assert_eq!(headers["content-type"], "application/json");
        assert_eq!(
            body,
            json!({
                "host": "work.example.com:7443",
                "proto": "https",
                "authorization": "Bearer eyJhbGciOi.x.y",
                "query": "a=1&b=2",
                "body": "{\"k\":\"v\"}",
            })
        );
        let (status, _, _) = call(&app, Method::GET, "/kc/realms/r/missing", &[], None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        pairs
            .iter()
            .map(|(name, value)| (name.parse().unwrap(), HeaderValue::from_static(value)))
            .collect()
    }

    fn get<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
        headers.get(name).map(|value| value.to_str().unwrap())
    }

    #[test]
    fn forwarded_headers_name_the_browser_host_and_peer() {
        let peer = Some(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 7)));
        let incoming = headers(&[
            ("host", "198.51.100.1:7443"),
            ("connection", "keep-alive"),
            ("cookie", "KC_RESTART=x"),
            ("authorization", "Bearer eyJkc"),
            ("x-forwarded-proto", "http"),
        ]);
        let out = forward_headers(&incoming, peer, None);
        assert_eq!(get(&out, "x-forwarded-host"), Some("198.51.100.1:7443"));
        assert_eq!(get(&out, "x-forwarded-for"), Some("203.0.113.7"));
        assert_eq!(get(&out, "x-forwarded-proto"), Some("https"));
        assert_eq!(get(&out, "cookie"), Some("KC_RESTART=x"));
        assert_eq!(get(&out, "authorization"), Some("Bearer eyJkc"));
        assert_eq!(get(&out, "host"), None);
        assert_eq!(get(&out, "connection"), None);
    }

    #[test]
    fn earlier_proxies_and_http2_authority_are_kept() {
        let peer = Some(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let incoming = headers(&[("x-forwarded-for", "192.0.2.1")]);
        let out = forward_headers(&incoming, peer, Some("work.example.com"));
        assert_eq!(get(&out, "x-forwarded-for"), Some("192.0.2.1, 127.0.0.1"));
        assert_eq!(get(&out, "x-forwarded-host"), Some("work.example.com"));
        let out = forward_headers(&incoming, None, None);
        assert_eq!(get(&out, "x-forwarded-for"), Some("192.0.2.1"));
        assert_eq!(get(&out, "x-forwarded-host"), None);
        assert_eq!(
            get(
                &forward_headers(&HeaderMap::new(), None, None),
                "x-forwarded-for"
            ),
            None
        );
    }

    #[test]
    fn the_servers_own_credentials_stay_here() {
        for value in ["Bearer omz_s_abc", "Bearer omz_k_abc", "Setup tok"] {
            let mut incoming = HeaderMap::new();
            incoming.insert("authorization", HeaderValue::from_static(value));
            assert_eq!(
                get(&forward_headers(&incoming, None, None), "authorization"),
                None,
                "{value}"
            );
        }
    }
}
