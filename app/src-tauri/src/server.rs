use std::collections::BTreeMap;
use std::error::Error as _;
use std::str;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use omz_profile::{Profile, ProfileError, Secret, pinned_client};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Client, Method, RequestBuilder, Response};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;

/// The header that carries the server's version on every answer.
const VERSION_HEADER: &str = "x-omz-version";

/// Why a command failed; the web view receives the message as a string.
#[derive(Debug, thiserror::Error)]
pub(crate) enum AppError {
    #[error(transparent)]
    Profile(#[from] ProfileError),
    #[error("the request failed")]
    Http(#[from] reqwest::Error),
    #[error("the request body is not base64")]
    Body(#[from] base64::DecodeError),
    #[error("unsupported HTTP method {name}")]
    Method { name: String },
    #[error("the path {path} does not start with /")]
    Path { path: String },
    #[error("no server is paired yet")]
    NoServer,
    #[error("{path} answered {status}")]
    Status { path: String, status: u16 },
    #[error("the app cannot find its data directory")]
    AppDir(#[from] tauri::Error),
}

impl AppError {
    /// The message followed by every cause, as the web view and the smoke check show it.
    pub(crate) fn chain(&self) -> String {
        let mut message = self.to_string();
        let mut source = self.source();
        while let Some(cause) = source {
            message = format!("{message}: {cause}");
            source = cause.source();
        }
        message
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.chain())
    }
}

/// One request from the web view: `body` is base64 so binary uploads survive the bridge.
#[derive(Debug, Deserialize)]
pub(crate) struct RequestIn {
    pub(crate) method: String,
    pub(crate) path: String,
    #[serde(default)]
    pub(crate) headers: BTreeMap<String, String>,
    pub(crate) body: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub(crate) struct ResponseOut {
    pub(crate) status: u16,
    pub(crate) content_type: String,
    pub(crate) body: String,
    /// The server's version (`x-omz-version`), so the app notices an update of its server.
    pub(crate) version: Option<String>,
}

/// The paired server: its base URL, the client pinned to its certificate and the session to send.
#[derive(Debug, Clone)]
pub(crate) struct Server {
    url: String,
    session: Option<Secret>,
    fingerprint: Option<String>,
    client: Client,
}

fn method(name: &str) -> Result<Method, AppError> {
    match name.to_ascii_uppercase().as_str() {
        "GET" => Ok(Method::GET),
        "POST" => Ok(Method::POST),
        "PUT" => Ok(Method::PUT),
        "PATCH" => Ok(Method::PATCH),
        "DELETE" => Ok(Method::DELETE),
        "HEAD" => Ok(Method::HEAD),
        other => Err(AppError::Method {
            name: other.to_owned(),
        }),
    }
}

impl Server {
    pub(crate) fn new(profile: &Profile) -> Result<Self, AppError> {
        if profile.url.is_empty() {
            return Err(AppError::NoServer);
        }
        Ok(Self {
            url: profile.url.trim_end_matches('/').to_owned(),
            session: profile.session.clone(),
            fingerprint: profile.fingerprint.clone(),
            client: pinned_client(profile.fingerprint.as_deref())?,
        })
    }

    /// What a WebSocket to this server needs: the base URL, the session and the pinned fingerprint.
    pub(crate) fn socket_parts(&self) -> (&str, Option<&Secret>, Option<&str>) {
        (
            &self.url,
            self.session.as_ref(),
            self.fingerprint.as_deref(),
        )
    }

    /// A request to `path` on this server; the session goes along unless `headers` carry their own authorization.
    fn build(
        &self,
        method: Method,
        path: &str,
        headers: &BTreeMap<String, String>,
    ) -> Result<RequestBuilder, AppError> {
        if !path.starts_with('/') {
            return Err(AppError::Path {
                path: path.to_owned(),
            });
        }
        let mut request = self.client.request(method, format!("{}{path}", self.url));
        for (name, value) in headers {
            request = request.header(name.as_str(), value.as_str());
        }
        let authorized = headers
            .keys()
            .any(|name| name.eq_ignore_ascii_case(AUTHORIZATION.as_str()));
        if let (false, Some(session)) = (authorized, &self.session) {
            request = request.bearer_auth(session.expose());
        }
        Ok(request)
    }

    pub(crate) async fn request(&self, input: RequestIn) -> Result<ResponseOut, AppError> {
        let mut request = self.build(method(&input.method)?, &input.path, &input.headers)?;
        if let Some(body) = input.body {
            request = request.body(STANDARD.decode(body)?);
        }
        let response = request.send().await?;
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned();
        let version = response
            .headers()
            .get(VERSION_HEADER)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let body = STANDARD.encode(response.bytes().await?);
        Ok(ResponseOut {
            status,
            content_type,
            body,
            version,
        })
    }

    /// `GET path` (with its query) for the `omzserver` scheme: the status, the headers a module import needs and the body.
    pub(crate) async fn asset(&self, path: &str) -> Result<AssetOut, AppError> {
        let response = self
            .build(Method::GET, path, &BTreeMap::new())?
            .send()
            .await?;
        let status = response.status().as_u16();
        let headers = ASSET_HEADERS
            .iter()
            .filter_map(|name| {
                let value = response.headers().get(*name)?.to_str().ok()?;
                Some(((*name).to_owned(), value.to_owned()))
            })
            .collect();
        let body = response.bytes().await?.to_vec();
        Ok(AssetOut {
            status,
            headers,
            body,
        })
    }

    /// Opens a server-sent event stream; non-success statuses are errors.
    pub(crate) async fn stream(
        &self,
        path: &str,
        headers: &BTreeMap<String, String>,
    ) -> Result<Response, AppError> {
        let request = self
            .build(Method::GET, path, headers)?
            .header("accept", "text/event-stream");
        Ok(request.send().await?.error_for_status()?)
    }
}

/// The headers of a server asset the `omzserver` scheme passes on.
const ASSET_HEADERS: [&str; 5] = [
    "content-type",
    "cache-control",
    "etag",
    "last-modified",
    "x-omz-version",
];

/// One server asset for the `omzserver` scheme.
#[derive(Debug)]
pub(crate) struct AssetOut {
    pub(crate) status: u16,
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) body: Vec<u8>,
}

/// Whether the `omzserver` scheme may fetch `path`: plugin and module files only, never a way out of them.
pub(crate) fn asset_allowed(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    (lower.starts_with("/modules/") || lower.starts_with("/plugins/"))
        && !lower.contains('\\')
        && !lower.contains("%2e")
        && !lower.contains("%2f")
        && !lower.contains("%5c")
        && !lower
            .split('/')
            .any(|segment| segment == "." || segment == "..")
}

/// `GET <url>/healthz` over TLS pinned to `fingerprint`. A server with the Google-only lock on answers a bare 401
/// to anyone signed out. The pinned TLS already proved it is this server, so it is ready to sign in to (no version
/// shown).
pub(crate) async fn probe(url: &str, fingerprint: &str) -> Result<Value, AppError> {
    let client = pinned_client(Some(fingerprint))?;
    let response = client
        .get(format!("{}/healthz", url.trim_end_matches('/')))
        .send()
        .await?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        return Ok(serde_json::json!({"ok": true, "mode": "ready", "version": "", "locked": true}));
    }
    Ok(response.error_for_status()?.json().await?)
}

/// Turns network chunks into text without splitting a UTF-8 character across two chunks.
#[derive(Debug, Default)]
pub(crate) struct Utf8Carry(Vec<u8>);

impl Utf8Carry {
    pub(crate) fn push(&mut self, bytes: &[u8]) -> String {
        self.0.extend_from_slice(bytes);
        let valid = match str::from_utf8(&self.0) {
            Ok(text) => text.len(),
            Err(error) if error.error_len().is_none() => error.valid_up_to(),
            Err(_) => return String::from_utf8_lossy(&self.0.split_off(0)).into_owned(),
        };
        let rest = self.0.split_off(valid);
        let text = String::from_utf8_lossy(&self.0).into_owned();
        self.0 = rest;
        text
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum StreamMessage {
    Text { text: String },
    End { error: Option<String> },
}

/// Forwards the body of `response` as text messages, then one `End`; stops early when `send` returns false.
pub(crate) async fn pump(mut response: Response, mut send: impl FnMut(StreamMessage) -> bool) {
    let mut carry = Utf8Carry::default();
    loop {
        match response.chunk().await {
            Ok(Some(bytes)) => {
                let text = carry.push(&bytes);
                if !text.is_empty() && !send(StreamMessage::Text { text }) {
                    return;
                }
            }
            Ok(None) => {
                send(StreamMessage::End { error: None });
                return;
            }
            Err(error) => {
                send(StreamMessage::End {
                    error: Some(error.to_string()),
                });
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::time::Duration;

    use axum::body::Bytes;
    use axum::http::{HeaderMap, Method as HttpMethod, StatusCode, Uri};
    use axum::routing::{any, get};
    use axum::{Json, Router};
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use omz_profile::{Profile, Secret};
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::time::sleep;

    use super::{
        AppError, RequestIn, Server, StreamMessage, Utf8Carry, asset_allowed, method, probe, pump,
    };

    async fn echo(
        method: HttpMethod,
        uri: Uri,
        headers: HeaderMap,
        body: Bytes,
    ) -> (StatusCode, [(&'static str, &'static str); 1], String) {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let status = if uri.path() == "/missing" {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::OK
        };
        let text = json!({
            "method": method.as_str(),
            "uri": uri.to_string(),
            "auth": auth,
            "body": String::from_utf8_lossy(&body),
        });
        (
            status,
            [("content-type", "application/json")],
            text.to_string(),
        )
    }

    /// A raw HTTP/1.1 server whose one response arrives in chunks that split a character.
    async fn serve_events() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0_u8; 1024];
            let _read = socket.read(&mut buf).await.unwrap();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n")
                .await
                .unwrap();
            for chunk in [&b"data: caf\xc3"[..], b"\xa9\n\n", b"data: 2\n\n"] {
                socket
                    .write_all(format!("{:x}\r\n", chunk.len()).as_bytes())
                    .await
                    .unwrap();
                socket.write_all(chunk).await.unwrap();
                socket.write_all(b"\r\n").await.unwrap();
                socket.flush().await.unwrap();
                sleep(Duration::from_millis(30)).await;
            }
            socket.write_all(b"0\r\n\r\n").await.unwrap();
        });
        format!("http://{addr}")
    }

    async fn serve() -> String {
        let app = Router::new()
            .route(
                "/healthz",
                get(|| async { Json(json!({"ok": true, "mode": "setup"})) }),
            )
            .route(
                "/broken/healthz",
                get(|| async { StatusCode::INTERNAL_SERVER_ERROR }),
            )
            .route(
                "/locked/healthz",
                get(|| async { StatusCode::UNAUTHORIZED }),
            )
            .route("/{*rest}", any(echo));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{addr}")
    }

    fn server(url: &str, session: Option<&str>) -> Server {
        Server::new(&Profile {
            url: format!("{url}/"),
            session: session.map(Secret::new),
            ..Profile::default()
        })
        .unwrap()
    }

    fn request(
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<&[u8]>,
    ) -> RequestIn {
        RequestIn {
            method: method.to_owned(),
            path: path.to_owned(),
            headers: headers
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect(),
            body: body.map(|b| STANDARD.encode(b)),
        }
    }

    fn decoded(body: &str) -> serde_json::Value {
        serde_json::from_slice(&STANDARD.decode(body).unwrap()).unwrap()
    }

    #[test]
    fn only_plugin_and_module_files_pass_the_asset_scheme() {
        assert!(asset_allowed("/modules/procure/ui/remoteEntry.js?v=0.2.4"));
        assert!(asset_allowed("/plugins/board/1.0.0/assets/index-x1.js"));
        for path in [
            "/api/v1/me",
            "/",
            "modules/procure/ui/remoteEntry.js",
            "/modules/../api/v1/me",
            "/modules/%2e%2e/api/v1/me",
            "/modules/.%2E/api",
            "/modules/x%2F..%2Fapi",
            "/modules/..\\api",
            "/plugins/./x",
        ] {
            assert!(!asset_allowed(path), "{path}");
        }
    }

    #[tokio::test]
    async fn an_asset_keeps_its_status_type_and_cache_headers() {
        let app = Router::new().route(
            "/modules/m/ui/remoteEntry.js",
            get(|headers: HeaderMap| async move {
                let auth = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default()
                    .to_owned();
                (
                    [
                        ("content-type", "text/javascript"),
                        ("cache-control", "max-age=60"),
                        ("set-cookie", "a=b"),
                    ],
                    auth,
                )
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let server = server(&format!("http://{addr}"), Some("s1"));
        let out = server
            .asset("/modules/m/ui/remoteEntry.js?v=1")
            .await
            .unwrap();
        assert_eq!(out.status, 200);
        assert_eq!(out.body, b"Bearer s1");
        assert!(
            out.headers
                .contains(&("content-type".to_owned(), "text/javascript".to_owned()))
        );
        assert!(
            out.headers
                .contains(&("cache-control".to_owned(), "max-age=60".to_owned()))
        );
        assert!(!out.headers.iter().any(|(name, _)| name == "set-cookie"));
        let missing = server.asset("/modules/m/ui/nope.js").await.unwrap();
        assert_eq!(missing.status, 404);
    }

    #[test]
    fn methods_parse_case_insensitively_and_reject_the_rest() {
        for (name, expected) in [
            ("get", "GET"),
            ("POST", "POST"),
            ("put", "PUT"),
            ("Patch", "PATCH"),
            ("delete", "DELETE"),
            ("head", "HEAD"),
        ] {
            assert_eq!(method(name).unwrap().as_str(), expected);
        }
        assert!(matches!(method("TRACE"), Err(AppError::Method { name }) if name == "TRACE"));
    }

    #[test]
    fn a_profile_without_url_is_no_server() {
        assert!(matches!(
            Server::new(&Profile::default()),
            Err(AppError::NoServer)
        ));
    }

    #[tokio::test]
    async fn requests_carry_method_path_body_and_the_session() {
        let url = serve().await;
        let out = server(&url, Some("omz_s_1"))
            .request(request(
                "post",
                "/api/keys?x=1",
                &[("content-type", "application/json")],
                Some(b"{\"a\":1}"),
            ))
            .await
            .unwrap();
        assert_eq!(out.status, 200);
        assert_eq!(out.content_type, "application/json");
        assert_eq!(
            decoded(&out.body),
            json!({"method": "POST", "uri": "/api/keys?x=1", "auth": "Bearer omz_s_1", "body": "{\"a\":1}"})
        );
    }

    #[tokio::test]
    async fn an_explicit_authorization_wins_over_the_session() {
        let url = serve().await;
        let out = server(&url, Some("omz_s_1"))
            .request(request(
                "GET",
                "/api/setup/state",
                &[("Authorization", "Setup tok")],
                None,
            ))
            .await
            .unwrap();
        assert_eq!(decoded(&out.body)["auth"], "Setup tok");
    }

    #[tokio::test]
    async fn no_session_sends_no_authorization_and_errors_pass_through() {
        let url = serve().await;
        let out = server(&url, None)
            .request(request("GET", "/missing", &[], None))
            .await
            .unwrap();
        assert_eq!(out.status, 404);
        assert_eq!(decoded(&out.body)["auth"], "");
    }

    #[tokio::test]
    async fn bad_paths_and_bodies_are_refused() {
        let url = serve().await;
        let server = server(&url, None);
        assert!(
            matches!(server.request(request("GET", "api/me", &[], None)).await, Err(AppError::Path { path }) if path == "api/me")
        );
        let mut bad = request("POST", "/x", &[], None);
        bad.body = Some("***".to_owned());
        assert!(matches!(server.request(bad).await, Err(AppError::Body(_))));
    }

    #[tokio::test]
    async fn streams_arrive_as_whole_characters_then_end() {
        let url = serve_events().await;
        let response = server(&url, None)
            .stream("/events", &BTreeMap::new())
            .await
            .unwrap();
        let mut seen = Vec::new();
        pump(response, |message| {
            seen.push(message);
            true
        })
        .await;
        let text: String = seen
            .iter()
            .filter_map(|m| match m {
                StreamMessage::Text { text } => Some(text.as_str()),
                StreamMessage::End { .. } => None,
            })
            .collect();
        assert_eq!(text, "data: café\n\ndata: 2\n\n");
        assert_eq!(seen.last(), Some(&StreamMessage::End { error: None }));
    }

    #[tokio::test]
    async fn pump_stops_when_the_receiver_is_gone() {
        let url = serve_events().await;
        let response = server(&url, None)
            .stream("/events", &BTreeMap::new())
            .await
            .unwrap();
        let mut count = 0;
        pump(response, |_| {
            count += 1;
            false
        })
        .await;
        assert_eq!(count, 1);
    }

    #[tokio::test]
    async fn a_failed_stream_status_is_an_error() {
        let url = serve().await;
        assert!(matches!(
            server(&url, None)
                .stream("/missing", &BTreeMap::new())
                .await,
            Err(AppError::Http(_))
        ));
    }

    #[tokio::test]
    async fn probe_reads_health_and_rejects_failures() {
        let url = serve().await;
        let fingerprint = "ab".repeat(32);
        assert_eq!(
            probe(&format!("{url}/"), &fingerprint).await.unwrap()["mode"],
            "setup"
        );
        assert!(probe(&format!("{url}/broken"), &fingerprint).await.is_err());
        // The Google-only lock answers 401 to anyone signed out: the app goes on to its sign-in screen.
        let locked = probe(&format!("{url}/locked"), &fingerprint).await.unwrap();
        assert_eq!(locked["mode"], "ready");
        assert_eq!(locked["locked"], true);
    }

    #[test]
    fn utf8_carry_holds_back_a_split_character() {
        let mut carry = Utf8Carry::default();
        assert_eq!(carry.push(b"ab\xe2\x82"), "ab");
        assert_eq!(carry.push(b"\xacc"), "€c");
        assert_eq!(carry.push(b"\xffz"), "\u{fffd}z");
        assert_eq!(carry.push(b""), "");
    }

    #[test]
    fn errors_serialize_with_their_causes() {
        let error = AppError::Body(STANDARD.decode("***").unwrap_err());
        let text = serde_json::to_string(&error).unwrap();
        assert!(
            text.starts_with("\"the request body is not base64: "),
            "{text}"
        );
        assert!(text.len() > "\"the request body is not base64: \"".len());
    }
}
