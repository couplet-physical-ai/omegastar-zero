//! Request rejections from axum's extractors come as plain text.
//! Examples are a body that is not the expected JSON, a wrong content type, a bad path or query.
//! This turns them into the JSON error shape every other API error has.

use std::collections::BTreeMap;

use axum::Json;
use axum::body::{Body, HttpBody, to_bytes};
use axum::extract::Request;
use axum::http::header::{CONTENT_TYPE, RETRY_AFTER};
use axum::http::{HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use omz_core::error::{ErrorBody, ErrorDetail};

/// Rejection texts are short; anything longer is not one.
const MAX_TEXT: usize = 4096;

/// How axum's extractor rejections start.
const PREFIXES: [&str; 10] = [
    "Failed to deserialize the JSON body",
    "Failed to parse the request body as JSON",
    "Expected request with `Content-Type: application/json`",
    "Failed to deserialize query string",
    "Failed to deserialize path",
    "Invalid URL",
    "Wrong number of path arguments",
    "Failed to buffer the request body",
    "Error parsing `multipart/form-data` request",
    "Invalid `boundary` for `multipart/form-data` request",
];

fn code_for(status: StatusCode) -> &'static str {
    match status {
        StatusCode::UNPROCESSABLE_ENTITY => "invalid_body",
        StatusCode::UNSUPPORTED_MEDIA_TYPE => "unsupported_media_type",
        StatusCode::PAYLOAD_TOO_LARGE => "body_too_large",
        _ => "bad_request",
    }
}

/// The JSON error body for a rejection `text` with `status`, or `None` when `text` is not one.
pub(crate) fn as_error(status: StatusCode, text: &str) -> Option<ErrorBody> {
    if !status.is_client_error() || !PREFIXES.iter().any(|p| text.starts_with(p)) {
        return None;
    }
    Some(ErrorBody {
        error: ErrorDetail {
            code: code_for(status).to_owned(),
            message: text.to_owned(),
            hint: "Check the request against the API reference.".to_owned(),
            fields: BTreeMap::new(),
        },
    })
}

fn is_plain_text(response: &Response) -> bool {
    response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("text/plain"))
}

/// Seconds a client waits before retrying a 503: a service starting, a busy database.
const RETRY_SECONDS: u16 = 5;

/// Rewrites plain-text rejections of `/api/` requests as JSON errors, and adds `Retry-After` to a 503;
/// other answers pass unchanged.
pub(crate) async fn json_rejections(request: Request, next: Next) -> Response {
    let api = request.uri().path().starts_with("/api/");
    let mut response = next.run(request).await;
    if api && response.status() == StatusCode::SERVICE_UNAVAILABLE {
        response
            .headers_mut()
            .insert(RETRY_AFTER, HeaderValue::from(RETRY_SECONDS));
    }
    let small = response
        .body()
        .size_hint()
        .exact()
        .is_some_and(|size| usize::try_from(size).is_ok_and(|size| size <= MAX_TEXT));
    if !api || !small || !is_plain_text(&response) {
        return response;
    }
    let (parts, body) = response.into_parts();
    let bytes = match to_bytes(body, MAX_TEXT).await {
        Ok(bytes) => bytes,
        Err(_unreadable) => return Response::from_parts(parts, Body::empty()),
    };
    match as_error(parts.status, &String::from_utf8_lossy(&bytes)) {
        Some(error) => (parts.status, Json(error)).into_response(),
        None => Response::from_parts(parts, Body::from(bytes)),
    }
}

#[cfg(test)]
mod tests {
    use axum::Router;
    use axum::body::{Body, to_bytes};
    use axum::http::header::{CONTENT_TYPE, RETRY_AFTER};
    use axum::http::{Request, StatusCode};
    use axum::middleware::from_fn;
    use axum::response::{IntoResponse, Response};
    use axum::routing::get;
    use tower::ServiceExt;

    use super::{as_error, json_rejections};

    const REJECTED: &str =
        "Failed to deserialize the JSON body into the target type: missing field `name`";

    fn answer(status: StatusCode, kind: &'static str) -> Response {
        (status, [(CONTENT_TYPE, kind)], REJECTED).into_response()
    }

    fn app() -> Router {
        let plain = "text/plain; charset=utf-8";
        Router::new()
            .route(
                "/api/plain",
                get(move || async move { answer(StatusCode::UNPROCESSABLE_ENTITY, plain) }),
            )
            .route(
                "/other/plain",
                get(move || async move { answer(StatusCode::UNPROCESSABLE_ENTITY, plain) }),
            )
            .route(
                "/api/html",
                get(|| async { answer(StatusCode::UNPROCESSABLE_ENTITY, "text/html") }),
            )
            .route(
                "/api/server",
                get(move || async move { answer(StatusCode::INTERNAL_SERVER_ERROR, plain) }),
            )
            .route(
                "/api/busy",
                get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
            )
            .route(
                "/other/busy",
                get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
            )
            .route("/api/ok", get(|| async { "fine" }))
            .layer(from_fn(json_rejections))
    }

    async fn call(uri: &str) -> (StatusCode, Option<String>, String) {
        let request = Request::builder().uri(uri).body(Body::empty()).unwrap();
        let response = app().oneshot(request).await.unwrap();
        let retry = response
            .headers()
            .get(RETRY_AFTER)
            .map(|v| v.to_str().unwrap().to_owned());
        let status = response.status();
        let body = to_bytes(response.into_body(), 1 << 16).await.unwrap();
        (status, retry, String::from_utf8(body.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn only_plain_text_client_errors_under_api_become_json() {
        let (status, _, body) = call("/api/plain").await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert!(
            body.starts_with(r#"{"error":{"code":"invalid_body""#),
            "{body}"
        );
        for uri in ["/other/plain", "/api/html", "/api/server"] {
            assert_eq!(call(uri).await.2, REJECTED, "{uri}");
        }
    }

    #[tokio::test]
    async fn api_503s_carry_retry_after() {
        assert_eq!(call("/api/busy").await.1.as_deref(), Some("5"));
        assert_eq!(call("/other/busy").await.1, None);
        assert_eq!(
            call("/api/ok").await,
            (StatusCode::OK, None, "fine".to_owned())
        );
    }

    #[test]
    fn rejections_get_a_code_for_their_status() {
        let text = "Failed to buffer the request body: length limit exceeded";
        for (status, code) in [
            (StatusCode::PAYLOAD_TOO_LARGE, "body_too_large"),
            (StatusCode::UNPROCESSABLE_ENTITY, "invalid_body"),
            (StatusCode::UNSUPPORTED_MEDIA_TYPE, "unsupported_media_type"),
            (StatusCode::BAD_REQUEST, "bad_request"),
        ] {
            let body = as_error(status, text).unwrap();
            assert_eq!(body.error.code, code);
            assert_eq!(body.error.message, text);
        }
        assert!(as_error(StatusCode::INTERNAL_SERVER_ERROR, text).is_none());
        assert!(as_error(StatusCode::BAD_REQUEST, "upstream says no").is_none());
    }
}
