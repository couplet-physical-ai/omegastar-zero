use std::error::Error as StdError;
use std::time::{Duration, Instant};

use axum::Json;
use axum::body::{Body, Bytes, to_bytes};
use axum::extract::{OriginalUri, Path, Request, State};
use axum::http::header::{
    ACCEPT_ENCODING, AUTHORIZATION, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, COOKIE, HOST, ORIGIN,
    PROXY_AUTHENTICATE, PROXY_AUTHORIZATION, TE, TRAILER, TRANSFER_ENCODING, UPGRADE,
};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use omz_core::{Actor, AppState, Result, audit};
use serde_json::json;
use uuid::Uuid;

use crate::access::{has_access, require_person};
use crate::crypto::decrypt_secret;
use crate::errors::{body_too_large, invalid_database_value, missing_secret, proxy_failed};
use crate::rows::ConnectionRow;
use crate::types::{AccessLevel, AuthKind, ProxyCallInput};
use crate::validation::invalid_path;

#[utoipa::path(
    get,
    path = "/api/v1/connections/{slug}/proxy",
    operation_id = "connections.proxy_root",
    tag = "connections",
    summary = "Proxy a request to a service root",
    params(("slug" = String, Path, description = "Service slug")),
    responses((status = 200, description = "Upstream response"))
)]
pub(crate) async fn proxy_root(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    OriginalUri(uri): OriginalUri,
    request: Request,
) -> Result<Response> {
    proxy_call(ProxyInput {
        state,
        actor,
        slug,
        path: String::new(),
        original_uri: uri,
        request,
    })
    .await
}

#[utoipa::path(
    get,
    path = "/api/v1/connections/{slug}/proxy/{path}",
    operation_id = "connections.proxy_path",
    tag = "connections",
    summary = "Proxy a request to a service path",
    params(
        ("slug" = String, Path, description = "Service slug"),
        ("path" = String, Path, description = "Path relative to the upstream base URL")
    ),
    responses((status = 200, description = "Upstream response"))
)]
pub(crate) async fn proxy_path(
    State(state): State<AppState>,
    actor: Actor,
    Path((slug, path)): Path<(String, String)>,
    OriginalUri(uri): OriginalUri,
    request: Request,
) -> Result<Response> {
    proxy_call(ProxyInput {
        state,
        actor,
        slug,
        path,
        original_uri: uri,
        request,
    })
    .await
}

#[utoipa::path(
    post,
    path = "/api/v1/connections/{slug}/proxy-call",
    operation_id = "connections.proxy",
    tag = "connections",
    summary = "Call a service with the requested method and path",
    params(("slug" = String, Path, description = "Service slug")),
    request_body = ProxyCallInput,
    responses((status = 200, description = "Upstream response"))
)]
pub(crate) async fn proxy_tool(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    Json(input): Json<ProxyCallInput>,
) -> Result<Response> {
    let method = Method::from_bytes(input.method.as_bytes()).map_err(|source| {
        tracing::debug!(error = ?source, "invalid proxy method");
        omz_core::Error::BadRequest {
            code: "invalid_method",
            message: "method is not a valid HTTP method".to_owned(),
        }
    })?;
    let path = if input.path.starts_with('/') {
        input.path
    } else {
        format!("/{}", input.path)
    };
    if !valid_path(&path) {
        return Err(invalid_path());
    }
    let path_and_query = match input.query {
        Some(query) if !query.is_empty() => format!("{path}?{query}"),
        Some(_) | None => path.clone(),
    };
    let uri = path_and_query.parse::<Uri>().map_err(|source| {
        tracing::debug!(error = ?source, "invalid proxy URI");
        invalid_path()
    })?;
    let mut builder = Request::builder().method(method).uri(uri.clone());
    if let Some(content_type) = input.content_type {
        let header = HeaderValue::from_str(&content_type).map_err(|source| {
            tracing::debug!(error = ?source, "invalid proxy content type");
            invalid_path()
        })?;
        builder = builder.header(CONTENT_TYPE, header);
    }
    let request = builder
        .body(Body::from(input.body.unwrap_or_default()))
        .map_err(|source| {
            tracing::debug!(error = ?source, "could not build proxy request");
            invalid_path()
        })?;
    proxy_call(ProxyInput {
        state,
        actor,
        slug,
        path,
        original_uri: uri,
        request,
    })
    .await
}

struct ProxyInput {
    state: AppState,
    actor: Actor,
    slug: String,
    path: String,
    original_uri: Uri,
    request: Request,
}

struct UpstreamCall {
    state: AppState,
    actor: Actor,
    connection: ConnectionRow,
    method: Method,
    path: String,
    original_uri: Uri,
    request: Request,
    started: Instant,
}

#[derive(Clone, Copy, Debug)]
struct CallDetails<'a> {
    state: &'a AppState,
    actor: &'a Actor,
    connection: &'a ConnectionRow,
    method: &'a Method,
    path: &'a str,
    started: Instant,
}

async fn proxy_call(input: ProxyInput) -> Result<Response> {
    let started = Instant::now();
    let ProxyInput {
        state,
        actor,
        slug,
        path,
        original_uri,
        request,
    } = input;
    require_person(&actor)?;
    if !valid_path(&path) {
        return Err(invalid_path());
    }
    let connection = connection(&state, &slug).await?;
    let method = request.method().clone();
    let required = match method.as_str() {
        "GET" | "HEAD" => AccessLevel::Read,
        _ => AccessLevel::Write,
    };
    let call = CallDetails {
        state: &state,
        actor: &actor,
        connection: &connection,
        method: &method,
        path: &path,
        started,
    };
    if !has_access(&state, &actor, connection.id, required).await? {
        log_call(call, 403).await?;
        return Err(omz_core::Error::Forbidden {
            permission: "connections:grant".to_owned(),
        });
    }
    proxy_upstream(UpstreamCall {
        state,
        actor,
        connection,
        method,
        path,
        original_uri,
        request,
        started,
    })
    .await
}

async fn proxy_upstream(call: UpstreamCall) -> Result<Response> {
    let UpstreamCall {
        state,
        actor,
        connection,
        method,
        path,
        original_uri,
        request,
        started,
    } = call;
    let mut upstream_url = make_url(&connection, &path, original_uri.query())?;
    let mut headers = request.headers().clone();
    strip_request_headers(&mut headers);
    let auth_kind = parse_auth_kind(&connection.auth_kind)?;
    let secret = match connection.secret_ciphertext.as_deref() {
        Some(ciphertext) => Some(decrypt_secret(&state, ciphertext).await?),
        None => None,
    };
    apply_auth(
        &mut headers,
        &mut upstream_url,
        auth_kind,
        secret.as_deref(),
        &connection,
    )?;
    let call = CallDetails {
        state: &state,
        actor: &actor,
        connection: &connection,
        method: &method,
        path: &path,
        started,
    };
    let response = send_upstream(call, upstream_url, headers, request).await?;
    log_call(call, response.status().as_u16()).await?;
    response_from_upstream(response)
}

/// Largest request body the proxy forwards. It is held in memory so a failed send can be replayed.
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;

async fn send_upstream(
    call: CallDetails<'_>,
    upstream_url: reqwest::Url,
    headers: HeaderMap,
    request: Request,
) -> Result<reqwest::Response> {
    let (parts, body) = request.into_parts();
    let body = to_bytes(body, MAX_BODY_BYTES).await.map_err(|source| {
        tracing::debug!(error = %error_chain(&source), "proxy request body was not read");
        body_too_large()
    })?;
    let send = || {
        send_once(
            call.state,
            &parts.method,
            &upstream_url,
            &headers,
            body.clone(),
        )
    };
    let result = match send().await {
        Err(error) if retryable(&error) => {
            warn_failure(
                call,
                error,
                "upstream connection failed before a response, retrying once",
            );
            send().await
        }
        other => other,
    };
    match result {
        Ok(response) => Ok(response),
        Err(error) => {
            let (status, code) = if error.is_timeout() {
                (StatusCode::GATEWAY_TIMEOUT, "upstream_timeout")
            } else {
                (StatusCode::BAD_GATEWAY, "upstream_error")
            };
            warn_failure(call, error, "upstream request failed");
            log_call(call, status.as_u16()).await?;
            Err(proxy_failed(code, status))
        }
    }
}

/// Logs a failed send with its whole cause chain. The URL is dropped: it can carry a query secret.
fn warn_failure(call: CallDetails<'_>, error: reqwest::Error, message: &str) {
    tracing::warn!(
        connection = %call.connection.slug,
        method = %call.method,
        path = call.path,
        error = %error_chain(&error.without_url()),
        "{message}"
    );
}

async fn send_once(
    state: &AppState,
    method: &Method,
    url: &reqwest::Url,
    headers: &HeaderMap,
    body: Bytes,
) -> reqwest::Result<reqwest::Response> {
    state
        .http()
        .request(method.clone(), url.clone())
        .headers(headers.clone())
        .timeout(Duration::from_secs(30))
        .body(body)
        .send()
        .await
}

/// A send that failed before any response arrived, such as on a pooled keep-alive
/// connection the upstream had already closed. The buffered body makes it safe to send again.
fn retryable(error: &reqwest::Error) -> bool {
    !error.is_timeout() && (error.is_connect() || error.is_request())
}

/// The error and every source under it, as `outer: inner: root`.
fn error_chain(error: &dyn StdError) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        let cause_text = cause.to_string();
        if !text.ends_with(&cause_text) {
            text.push_str(": ");
            text.push_str(&cause_text);
        }
        source = cause.source();
    }
    text
}

fn response_from_upstream(response: reqwest::Response) -> Result<Response> {
    let status = response.status();
    let mut response_headers = response.headers().clone();
    strip_hop_by_hop(&mut response_headers);
    let mut outgoing = Response::builder()
        .status(status)
        .body(Body::from_stream(response.bytes_stream()))
        .map_err(|source| {
            tracing::error!(error = ?source, "upstream response could not be built");
            proxy_failed("upstream_response_invalid", StatusCode::BAD_GATEWAY)
        })?;
    *outgoing.headers_mut() = response_headers;
    Ok(outgoing)
}

async fn connection(state: &AppState, slug: &str) -> Result<ConnectionRow> {
    sqlx::query_as::<_, ConnectionRow>(
        "SELECT id, name, slug, description, base_url, auth_kind, auth_parameter, secret_ciphertext \
         FROM omz.connections WHERE slug = $1",
    )
    .bind(slug)
    .fetch_optional(state.db()?.pool())
    .await?
    .ok_or(omz_core::Error::NotFound { what: "connection" })
}

fn valid_path(path: &str) -> bool {
    let normalized = path.to_ascii_lowercase();
    !path.contains('\\')
        && !path.bytes().any(|byte| byte.is_ascii_control())
        && path.split('/').all(|segment| segment != "..")
        && !normalized.contains("%2e")
        && !normalized.contains("%2f")
        && !normalized.contains("%5c")
}

fn make_url(connection: &ConnectionRow, path: &str, query: Option<&str>) -> Result<reqwest::Url> {
    let base = connection.base_url.trim_end_matches('/');
    let suffix = path.trim_start_matches('/');
    let target = if suffix.is_empty() {
        base.to_owned()
    } else {
        format!("{base}/{suffix}")
    };
    let mut url = reqwest::Url::parse(&target).map_err(|source| {
        tracing::error!(error = ?source, "invalid configured upstream URL");
        proxy_failed("upstream_url_invalid", StatusCode::BAD_GATEWAY)
    })?;
    url.set_query(query);
    Ok(url)
}

fn parse_auth_kind(value: &str) -> Result<AuthKind> {
    match value {
        "bearer" => Ok(AuthKind::Bearer),
        "header" => Ok(AuthKind::Header),
        "basic" => Ok(AuthKind::Basic),
        "query" => Ok(AuthKind::Query),
        "none" => Ok(AuthKind::None),
        _ => Err(invalid_database_value("authentication kind")),
    }
}

fn apply_auth(
    headers: &mut HeaderMap,
    url: &mut reqwest::Url,
    kind: AuthKind,
    secret: Option<&str>,
    connection: &ConnectionRow,
) -> Result<()> {
    let Some(secret) = secret else {
        if kind == AuthKind::None {
            return Ok(());
        }
        return Err(missing_secret());
    };
    match kind {
        AuthKind::Bearer => insert_auth(headers, AUTHORIZATION, &format!("Bearer {secret}")),
        AuthKind::Header => {
            let name = connection
                .auth_parameter
                .as_deref()
                .ok_or_else(|| invalid_database_value("header authentication name"))?;
            let name = HeaderName::from_bytes(name.as_bytes()).map_err(|source| {
                tracing::error!(error = ?source, "invalid stored authentication header name");
                invalid_database_value("header authentication name")
            })?;
            insert_auth(headers, name, secret)
        }
        AuthKind::Basic => {
            let encoded = STANDARD.encode(secret.as_bytes());
            insert_auth(headers, AUTHORIZATION, &format!("Basic {encoded}"))
        }
        AuthKind::Query => {
            let name = connection
                .auth_parameter
                .as_deref()
                .ok_or_else(|| invalid_database_value("query authentication name"))?;
            url.query_pairs_mut().append_pair(name, secret);
            Ok(())
        }
        AuthKind::None => Ok(()),
    }
}

fn insert_auth(headers: &mut HeaderMap, name: HeaderName, value: &str) -> Result<()> {
    let value = HeaderValue::from_str(value).map_err(|source| {
        tracing::error!(error = ?source, "invalid stored authentication secret header");
        invalid_database_value("authentication secret")
    })?;
    headers.insert(name, value);
    Ok(())
}

fn strip_request_headers(headers: &mut HeaderMap) {
    let connection_headers = connection_tokens(headers);
    for name in [
        ACCEPT_ENCODING,
        AUTHORIZATION,
        CONNECTION,
        CONTENT_LENGTH,
        COOKIE,
        HOST,
        ORIGIN,
        PROXY_AUTHENTICATE,
        PROXY_AUTHORIZATION,
        TE,
        TRAILER,
        TRANSFER_ENCODING,
        UPGRADE,
    ] {
        headers.remove(name);
    }
    headers.remove("keep-alive");
    for name in connection_headers {
        headers.remove(name);
    }
}

fn strip_hop_by_hop(headers: &mut HeaderMap) {
    let connection_headers = connection_tokens(headers);
    for name in [
        CONNECTION,
        CONTENT_LENGTH,
        HOST,
        PROXY_AUTHENTICATE,
        PROXY_AUTHORIZATION,
        TE,
        TRAILER,
        TRANSFER_ENCODING,
        UPGRADE,
    ] {
        headers.remove(name);
    }
    headers.remove("keep-alive");
    for name in connection_headers {
        headers.remove(name);
    }
}

fn connection_tokens(headers: &HeaderMap) -> Vec<HeaderName> {
    let mut names = Vec::new();
    for value in headers.get_all(CONNECTION) {
        let Ok(value) = value.to_str() else {
            continue;
        };
        for token in value.split(',') {
            if let Ok(name) = HeaderName::from_bytes(token.trim().as_bytes()) {
                names.push(name);
            }
        }
    }
    names
}

async fn log_call(call: CallDetails<'_>, status: u16) -> Result<()> {
    let actor_id = require_person(call.actor)?;
    let duration_ms = i64::try_from(call.started.elapsed().as_millis()).unwrap_or(i64::MAX);
    let id = Uuid::now_v7();
    let mut transaction = call.state.db()?.pool().begin().await?;
    sqlx::query(
        "INSERT INTO omz.connections_calls \
         (id, actor_id, connection_id, connection_slug, method, path, status, duration_ms) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(id)
    .bind(actor_id)
    .bind(call.connection.id)
    .bind(&call.connection.slug)
    .bind(call.method.as_str())
    .bind(call.path)
    .bind(i32::from(status))
    .bind(duration_ms)
    .execute(&mut *transaction)
    .await?;
    if call.method != Method::GET && call.method != Method::HEAD {
        audit::record(
            &mut *transaction,
            call.actor,
            "connections.proxy.write",
            &format!("connection:{}", call.connection.slug),
            &json!({"method": call.method.as_str(), "path": call.path, "status": status}),
        )
        .await?;
    }
    transaction.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::error::Error as StdError;
    use std::fmt;
    use std::time::Duration;

    use omz_core::crypto::install_crypto_provider;
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;
    use tokio::time::sleep;

    use super::{error_chain, retryable};

    #[derive(Debug)]
    struct Layer {
        text: &'static str,
        source: Option<Box<Layer>>,
    }

    impl fmt::Display for Layer {
        fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str(self.text)
        }
    }

    impl StdError for Layer {
        fn source(&self) -> Option<&(dyn StdError + 'static)> {
            let source: &(dyn StdError + 'static) = self.source.as_deref()?;
            Some(source)
        }
    }

    fn layers(texts: &[&'static str]) -> Layer {
        texts
            .iter()
            .rev()
            .fold(None, |source, text| {
                Some(Layer {
                    text,
                    source: source.map(Box::new),
                })
            })
            .unwrap()
    }

    #[test]
    fn error_chain_joins_every_source_once() {
        assert_eq!(error_chain(&layers(&["outer"])), "outer");
        assert_eq!(
            error_chain(&layers(&["outer", "inner", "root"])),
            "outer: inner: root"
        );
        assert_eq!(
            error_chain(&layers(&["send: io", "io", "reset"])),
            "send: io: reset"
        );
    }

    async fn failure(url: &str, timeout: Duration) -> reqwest::Error {
        reqwest::Client::builder()
            .timeout(timeout)
            .build()
            .unwrap()
            .get(url)
            .send()
            .await
            .unwrap_err()
    }

    #[tokio::test]
    async fn only_failures_before_a_response_are_retried() {
        install_crypto_provider();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed = listener.local_addr().unwrap();
        drop(listener);
        let refused = failure(&format!("http://{closed}/"), Duration::from_secs(5)).await;
        assert!(retryable(&refused), "{refused:?}");

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let hang_up = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut chunk = [0_u8; 1024];
            let _read = stream.read(&mut chunk).await.unwrap();
            drop(stream);
            let (mut stream, _) = listener.accept().await.unwrap();
            let _read = stream.read(&mut chunk).await.unwrap();
            sleep(Duration::from_secs(5)).await;
        });
        let closed_early = failure(&format!("http://{address}/"), Duration::from_secs(5)).await;
        assert!(!closed_early.is_connect(), "{closed_early:?}");
        assert!(retryable(&closed_early), "{closed_early:?}");
        let timed_out = failure(&format!("http://{address}/"), Duration::from_millis(100)).await;
        assert!(timed_out.is_timeout(), "{timed_out:?}");
        assert!(!retryable(&timed_out), "{timed_out:?}");
        hang_up.abort();

        let invalid = reqwest::Client::new()
            .get("http://")
            .send()
            .await
            .unwrap_err();
        assert!(!retryable(&invalid), "{invalid:?}");
    }
}
