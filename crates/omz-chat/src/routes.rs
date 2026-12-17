use std::collections::BTreeMap;
use std::fmt::Debug;

use crate::api::{
    ProxyRequest, authenticated_request, ensure_up, proxy_request, retry_after, upstream,
};
use crate::zulip::{json_response, send_form, send_json, server_realm_name};
use crate::{channels, storage};
use axum::body::{Body, Bytes, to_bytes};
use axum::extract::State;
use axum::http::header::{CONTENT_LENGTH, CONTENT_TYPE, LOCATION};
use axum::http::{HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::middleware::map_response;
use axum::response::Response;
use axum::routing::{any, delete, get, post};
use axum::{Json, Router};
use omz_core::{Actor, AppState, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::openapi::OpenApi;
use utoipa::{OpenApi as OpenApiDerive, ToSchema};

pub(super) fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/chat-info", get(chat_info))
        .route("/api/v1/chat-request", post(chat_request))
        .route("/api/v1/chat-send", post(chat_send))
        .route("/api/v1/chat-messages", post(chat_messages))
        .route("/api/v1/chat-channels", get(chat_channels))
        .route("/api/v1/chat-channels/archived", get(channels::archived))
        .route("/api/v1/chat-channels/{id}", delete(channels::archive))
        .route(
            "/api/v1/chat-channels/{id}/unarchive",
            post(channels::unarchive),
        )
        .route("/api/v1/chat/{*path}", any(proxy_api))
        .route("/chat/user_uploads/{*path}", get(proxy_media))
        .route("/chat/user_avatars/{*path}", get(proxy_media))
        .layer(map_response(retry_after))
        .with_state(state)
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct ChatInfo {
    pub zulip_user_id: i64,
    pub realm_name: String,
    pub email: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
pub(crate) struct ChatRequest {
    pub method: String,
    pub path: String,
    pub query: Option<String>,
    #[schema(value_type = Object)]
    pub body: Option<Value>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct ChatResponse {
    pub status: u16,
    #[schema(value_type = Object)]
    pub body: Value,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum ChatTarget {
    Channel { name: String },
    User { user_id: i64 },
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
pub(crate) struct ChatSend {
    pub to: ChatTarget,
    pub topic: Option<String>,
    pub content: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
pub(crate) struct ChatMessages {
    pub narrow: String,
    pub anchor: String,
    pub num: u32,
}

#[derive(OpenApiDerive)]
#[openapi(
    paths(
        chat_info,
        chat_request,
        chat_send,
        chat_messages,
        chat_channels,
        channels::archived,
        channels::archive,
        channels::unarchive
    ),
    components(schemas(
        ChatInfo,
        ChatRequest,
        ChatResponse,
        ChatTarget,
        ChatSend,
        ChatMessages,
        channels::ArchivedChannel
    )),
    tags((name = "chat", description = "Chat accounts and Zulip access"))
)]
struct ChatApi;

pub(super) fn openapi() -> OpenApi {
    ChatApi::openapi()
}

#[utoipa::path(
    get,
    path = "/api/v1/chat-info",
    operation_id = "chat.info",
    tag = "chat",
    summary = "Get the caller's chat account",
    responses((status = 200, description = "Chat account details", body = ChatInfo))
)]
async fn chat_info(State(state): State<AppState>, actor: Actor) -> Result<Json<ChatInfo>> {
    actor.require("chat:read")?;
    let person = actor.person().ok_or(Error::Unauthorized)?;
    let account = storage::account(&state, person).await?;
    let realm_name = server_realm_name(&state)
        .await?
        .or(storage::realm_name(&state).await?)
        .unwrap_or_else(|| "Workspace".to_owned());
    Ok(Json(ChatInfo {
        zulip_user_id: account.zulip_user_id,
        realm_name,
        email: account.delivery_email,
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/chat-request",
    operation_id = "chat.request",
    tag = "chat",
    summary = "Send a request to the caller's Zulip API",
    request_body = ChatRequest,
    responses((status = 200, description = "Zulip response", body = ChatResponse))
)]
async fn chat_request(
    State(state): State<AppState>,
    actor: Actor,
    Json(request): Json<ChatRequest>,
) -> Result<Json<ChatResponse>> {
    let method = Method::from_bytes(request.method.as_bytes()).map_err(invalid_method)?;
    actor.require(permission_for(&method))?;
    let person = actor.person().ok_or(Error::Unauthorized)?;
    let account = storage::account(&state, person).await?;
    let path = api_path(&request.path)?;
    let query = request
        .query
        .as_deref()
        .map(|query| query.strip_prefix('?').unwrap_or(query));
    let builder = authenticated_request(&state, &account, method, &path, query).await?;
    let (status, body) = match request.body {
        Some(body) => match json_object_to_form(&body)? {
            Some(fields) => send_form(builder, &fields).await?,
            None => send_json(builder, &body).await?,
        },
        None => json_response(builder.send().await.map_err(upstream)?).await?,
    };
    Ok(Json(ChatResponse {
        status: status.as_u16(),
        body,
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/chat-send",
    operation_id = "chat.send",
    tag = "chat",
    summary = "Send a Zulip channel or direct message",
    request_body = ChatSend,
    responses((status = 200, description = "Sent message result", body = ChatResponse))
)]
async fn chat_send(
    State(state): State<AppState>,
    actor: Actor,
    Json(message): Json<ChatSend>,
) -> Result<Json<ChatResponse>> {
    actor.require("chat:write")?;
    let person = actor.person().ok_or(Error::Unauthorized)?;
    let account = storage::account(&state, person).await?;
    let fields = message_fields(message)?;
    let request =
        authenticated_request(&state, &account, Method::POST, "/api/v1/messages", None).await?;
    let (status, body) = send_form(request, &fields).await?;
    Ok(Json(ChatResponse {
        status: status.as_u16(),
        body,
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/chat-messages",
    operation_id = "chat.messages",
    tag = "chat",
    summary = "Read messages matching a Zulip narrow",
    request_body = ChatMessages,
    responses((status = 200, description = "Messages matching the narrow", body = ChatResponse))
)]
async fn chat_messages(
    State(state): State<AppState>,
    actor: Actor,
    Json(messages): Json<ChatMessages>,
) -> Result<Json<ChatResponse>> {
    actor.require("chat:read")?;
    let person = actor.person().ok_or(Error::Unauthorized)?;
    let account = storage::account(&state, person).await?;
    let request =
        authenticated_request(&state, &account, Method::GET, "/api/v1/messages", None).await?;
    let count = messages.num.to_string();
    let query = [
        ("narrow", messages.narrow.as_str()),
        ("anchor", messages.anchor.as_str()),
        ("num_before", count.as_str()),
        ("num_after", "0"),
    ];
    let response = request.query(&query).send().await.map_err(upstream)?;
    let (status, body) = json_response(response).await?;
    Ok(Json(ChatResponse {
        status: status.as_u16(),
        body,
    }))
}

#[utoipa::path(
    get,
    path = "/api/v1/chat-channels",
    operation_id = "chat.channels",
    tag = "chat",
    summary = "List Zulip channels available to the caller",
    responses((status = 200, description = "Channel list", body = ChatResponse))
)]
async fn chat_channels(State(state): State<AppState>, actor: Actor) -> Result<Json<ChatResponse>> {
    actor.require("chat:read")?;
    let person = actor.person().ok_or(Error::Unauthorized)?;
    let account = storage::account(&state, person).await?;
    let request =
        authenticated_request(&state, &account, Method::GET, "/api/v1/streams", None).await?;
    let (status, body) = json_response(request.send().await.map_err(upstream)?).await?;
    Ok(Json(ChatResponse {
        status: status.as_u16(),
        body,
    }))
}

async fn proxy_api(
    State(state): State<AppState>,
    actor: Actor,
    request: Request<Body>,
) -> Result<Response> {
    let (parts, body) = request.into_parts();
    actor.require(permission_for(&parts.method))?;
    let person = actor.person().ok_or(Error::Unauthorized)?;
    let account = storage::account(&state, person).await?;
    let path = proxied_path(parts.uri.path(), "/api/v1/chat/", "/api/v1/")?;
    let query = parts.uri.query().map(ToOwned::to_owned);
    let mut headers = parts.headers;
    let body = prepare_proxy_body(&mut headers, body).await?;
    let builder = proxy_request(
        &state,
        &account,
        ProxyRequest {
            method: parts.method,
            path: &path,
            query: query.as_deref(),
            headers: &headers,
        },
    )
    .await?;
    let response = match body {
        ProxyBody::Form(fields) => builder.form(&fields).send().await,
        ProxyBody::Buffered(bytes) => builder.body(reqwest::Body::from(bytes)).send().await,
        ProxyBody::Stream(body) => {
            let body = reqwest::Body::wrap_stream(body.into_data_stream());
            builder.body(body).send().await
        }
    }
    .map_err(upstream)?;
    streamed_response(ensure_up(response)?, LocationMode::Preserve)
}

async fn proxy_media(
    State(state): State<AppState>,
    actor: Actor,
    request: Request<Body>,
) -> Result<Response> {
    actor.require("chat:read")?;
    let person = actor.person().ok_or(Error::Unauthorized)?;
    let account = storage::account(&state, person).await?;
    let (parts, body) = request.into_parts();
    let path = proxied_media_path(parts.uri.path())?;
    let query = parts.uri.query().map(ToOwned::to_owned);
    let builder = proxy_request(
        &state,
        &account,
        ProxyRequest {
            method: Method::GET,
            path: &path,
            query: query.as_deref(),
            headers: &parts.headers,
        },
    )
    .await?;
    let body = reqwest::Body::wrap_stream(body.into_data_stream());
    let response = builder.body(body).send().await.map_err(upstream)?;
    streamed_response(ensure_up(response)?, LocationMode::RewriteMedia)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LocationMode {
    Preserve,
    RewriteMedia,
}

fn streamed_response(response: reqwest::Response, mode: LocationMode) -> Result<Response> {
    let status = response.status();
    let headers = response.headers().clone();
    let stream = response.bytes_stream();
    let mut builder = Response::builder().status(status);
    for (name, value) in &headers {
        if is_hop_header(name.as_str()) {
            continue;
        }
        let value = if mode == LocationMode::RewriteMedia && name == LOCATION {
            rewrite_media_location(value).unwrap_or_else(|| value.clone())
        } else {
            value.clone()
        };
        let Some(headers) = builder.headers_mut() else {
            return Err(response_error("response builder has no headers"));
        };
        headers.append(name.clone(), value);
    }
    builder
        .body(Body::from_stream(stream))
        .map_err(response_error)
}

enum ProxyBody {
    Stream(Body),
    Buffered(Bytes),
    Form(BTreeMap<String, String>),
}

async fn prepare_proxy_body(headers: &mut HeaderMap, body: Body) -> Result<ProxyBody> {
    if !is_json_content_type(headers.get(CONTENT_TYPE)) {
        return Ok(ProxyBody::Stream(body));
    }
    let bytes = to_bytes(body, usize::MAX)
        .await
        .map_err(|source| request_body_error(&source))?;
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(ProxyBody::Buffered(bytes));
    };
    let Some(fields) = json_object_to_form(&value)? else {
        return Ok(ProxyBody::Buffered(bytes));
    };
    headers.remove(CONTENT_TYPE);
    headers.remove(CONTENT_LENGTH);
    Ok(ProxyBody::Form(fields))
}

fn is_json_content_type(value: Option<&HeaderValue>) -> bool {
    value
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value.split(';').next().is_some_and(|media_type| {
                media_type.trim().eq_ignore_ascii_case("application/json")
            })
        })
}

fn json_object_to_form(value: &Value) -> Result<Option<BTreeMap<String, String>>> {
    let Some(object) = value.as_object() else {
        return Ok(None);
    };
    let mut fields = BTreeMap::new();
    for (key, value) in object {
        let value = match value {
            Value::String(value) => value.clone(),
            value @ (Value::Null
            | Value::Bool(_)
            | Value::Number(_)
            | Value::Array(_)
            | Value::Object(_)) => serde_json::to_string(value)?,
        };
        fields.insert(key.clone(), value);
    }
    Ok(Some(fields))
}

fn message_fields(message: ChatSend) -> Result<BTreeMap<String, String>> {
    let mut fields = BTreeMap::new();
    fields.insert("content".to_owned(), message.content);
    match message.to {
        ChatTarget::Channel { name } => {
            fields.insert("type".to_owned(), "stream".to_owned());
            fields.insert("to".to_owned(), name);
            if let Some(topic) = message.topic {
                fields.insert("topic".to_owned(), topic);
            }
        }
        ChatTarget::User { user_id } => {
            fields.insert("type".to_owned(), "direct".to_owned());
            fields.insert("to".to_owned(), serde_json::to_string(&[user_id])?);
        }
    }
    Ok(fields)
}

fn permission_for(method: &Method) -> &'static str {
    match *method {
        Method::GET | Method::HEAD | Method::OPTIONS => "chat:read",
        _ => "chat:write",
    }
}

fn api_path(path: &str) -> Result<String> {
    let path = path.strip_prefix("/api/v1/").unwrap_or(path);
    let path = path.trim_start_matches('/');
    if path.is_empty() || path.split('/').any(|part| part == "..") {
        return Err(invalid_path());
    }
    Ok(format!("/api/v1/{path}"))
}

fn proxied_path(path: &str, prefix: &str, upstream_prefix: &str) -> Result<String> {
    let suffix = path.strip_prefix(prefix).ok_or_else(invalid_path)?;
    let suffix = suffix.trim_start_matches('/');
    if suffix.is_empty() || suffix.split('/').any(|part| part == "..") {
        return Err(invalid_path());
    }
    Ok(format!("{upstream_prefix}{suffix}"))
}

fn proxied_media_path(path: &str) -> Result<String> {
    if let Some(path) = path.strip_prefix("/chat/user_uploads/") {
        return Ok(format!("/user_uploads/{path}"));
    }
    if let Some(path) = path.strip_prefix("/chat/user_avatars/") {
        return Ok(format!("/user_avatars/{path}"));
    }
    Err(invalid_path())
}

fn rewrite_media_location(value: &HeaderValue) -> Option<HeaderValue> {
    let location = location_text(value)?;
    let (kind, path) = media_redirect_path(location)?;
    rewritten_header(kind, path)
}

fn location_text(value: &HeaderValue) -> Option<&str> {
    match value.to_str() {
        Ok(location) => Some(location),
        Err(source) => {
            tracing::debug!(error = ?source, "invalid Zulip media redirect");
            None
        }
    }
}

fn media_redirect_path(location: &str) -> Option<(&'static str, &str)> {
    if let Some((_, path)) = location.split_once("/user_uploads/") {
        return Some(("user_uploads", path));
    }
    location
        .split_once("/user_avatars/")
        .map(|(_, path)| ("user_avatars", path))
}

fn rewritten_header(kind: &str, path: &str) -> Option<HeaderValue> {
    match HeaderValue::from_str(&format!("/chat/{kind}/{path}")) {
        Ok(header) => Some(header),
        Err(source) => {
            tracing::debug!(error = ?source, "could not rewrite Zulip media redirect");
            None
        }
    }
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

fn invalid_method(source: impl Debug) -> Error {
    tracing::debug!(error = ?source, "invalid chat request method");
    Error::BadRequest {
        code: "invalid_chat_method",
        message: "the chat request method is invalid".to_owned(),
    }
}

fn invalid_path() -> Error {
    Error::BadRequest {
        code: "invalid_chat_path",
        message: "the chat request path is invalid".to_owned(),
    }
}

fn request_body_error(source: &axum::Error) -> Error {
    tracing::debug!(error = ?source, "chat proxy request body failed");
    Error::BadRequest {
        code: "invalid_chat_body",
        message: "the chat request body could not be read".to_owned(),
    }
}

fn response_error(source: impl Debug) -> Error {
    tracing::debug!(error = ?source, "chat proxy response failed");
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "chat_proxy_failed",
        message: "chat response could not be streamed".to_owned(),
        hint: "Check the chat service response and retry.",
    }
}

#[cfg(test)]
mod tests {
    use axum::body::{Body, to_bytes};
    use axum::http::header::{CONTENT_LENGTH, CONTENT_TYPE, HeaderValue};
    use axum::http::{HeaderMap, Method};

    use serde_json::json;

    use super::{
        ChatSend, ChatTarget, ProxyBody, api_path, is_hop_header, is_json_content_type,
        json_object_to_form, message_fields, openapi, permission_for, prepare_proxy_body,
        proxied_media_path, proxied_path, rewrite_media_location,
    };

    #[test]
    fn chat_paths_map_to_zulip_api_paths() {
        assert_eq!(api_path("/messages").unwrap(), "/api/v1/messages");
        assert_eq!(api_path("/api/v1/events").unwrap(), "/api/v1/events");
        assert_eq!(
            proxied_path("/api/v1/chat/messages", "/api/v1/chat/", "/api/v1/").unwrap(),
            "/api/v1/messages"
        );
        assert_eq!(
            proxied_media_path("/chat/user_uploads/a/b.png").unwrap(),
            "/user_uploads/a/b.png"
        );
        assert!(api_path("/../users").is_err());
        assert!(proxied_path("/api/v1/chat/", "/api/v1/chat/", "/api/v1/").is_err());
    }

    #[test]
    fn json_object_values_convert_to_zulip_form_values() {
        let cases = [
            (json!({"to": "newest"}), "to", "newest"),
            (json!({"num": 10}), "num", "10"),
            (json!({"is_private": true}), "is_private", "true"),
            (json!({"to": [1, 2]}), "to", "[1,2]"),
            (
                json!({"metadata": {"name": "chat", "id": 4}}),
                "metadata",
                "{\"id\":4,\"name\":\"chat\"}",
            ),
            (json!({"value": null}), "value", "null"),
        ];
        for (body, key, expected) in cases {
            let fields = json_object_to_form(&body).unwrap().unwrap();
            assert_eq!(fields.get(key).map(String::as_str), Some(expected));
        }
    }

    #[test]
    fn non_object_json_is_not_converted_to_form_fields() {
        assert!(json_object_to_form(&json!([1, 2])).unwrap().is_none());
        assert!(json_object_to_form(&json!("hello")).unwrap().is_none());
    }

    #[test]
    fn direct_and_channel_messages_map_to_zulip_fields() {
        let direct = message_fields(ChatSend {
            to: ChatTarget::User { user_id: 27 },
            topic: None,
            content: "direct body".to_owned(),
        })
        .unwrap();
        assert_eq!(direct.get("type").map(String::as_str), Some("direct"));
        assert_eq!(direct.get("to").map(String::as_str), Some("[27]"));
        assert_eq!(
            direct.get("content").map(String::as_str),
            Some("direct body")
        );
        assert!(!direct.contains_key("topic"));

        let channel = message_fields(ChatSend {
            to: ChatTarget::Channel {
                name: "general".to_owned(),
            },
            topic: Some("Updates".to_owned()),
            content: "channel body".to_owned(),
        })
        .unwrap();
        assert_eq!(channel.get("type").map(String::as_str), Some("stream"));
        assert_eq!(channel.get("to").map(String::as_str), Some("general"));
        assert_eq!(channel.get("topic").map(String::as_str), Some("Updates"));
        assert_eq!(
            channel.get("content").map(String::as_str),
            Some("channel body")
        );
    }

    #[test]
    fn hop_by_hop_headers_are_identified() {
        let cases = [
            ("connection", true),
            ("keep-alive", true),
            ("proxy-authenticate", true),
            ("proxy-authorization", true),
            ("te", true),
            ("trailer", true),
            ("transfer-encoding", true),
            ("upgrade", true),
            ("content-type", false),
        ];
        for (name, expected) in cases {
            assert_eq!(is_hop_header(name), expected);
        }
    }

    #[test]
    fn chat_openapi_exposes_all_supported_operations() {
        let document = serde_json::to_string(&openapi()).unwrap();
        for operation in [
            "chat.info",
            "chat.request",
            "chat.send",
            "chat.messages",
            "chat.channels",
            "chat.channels_archived",
            "chat.channel_archive",
            "chat.channel_unarchive",
        ] {
            assert!(document.contains(operation));
        }
    }

    #[test]
    fn json_content_type_accepts_parameters_but_not_other_media_types() {
        for value in ["application/json", "application/json; charset=utf-8"] {
            assert!(is_json_content_type(Some(
                &HeaderValue::from_str(value).unwrap()
            )));
        }
        for value in ["application/jsonp", "text/json", "text/plain"] {
            assert!(!is_json_content_type(Some(
                &HeaderValue::from_str(value).unwrap()
            )));
        }
        assert!(!is_json_content_type(None));
    }

    #[tokio::test]
    async fn json_proxy_body_replaces_content_headers_with_form_fields() {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(CONTENT_LENGTH, HeaderValue::from_static("27"));
        let body = Body::from(r#"{"to":[1,2],"anchor":"newest"}"#);
        let prepared = prepare_proxy_body(&mut headers, body).await.unwrap();
        let ProxyBody::Form(fields) = prepared else {
            panic!("JSON object was not converted to a form");
        };
        assert_eq!(fields.get("to").map(String::as_str), Some("[1,2]"));
        assert_eq!(fields.get("anchor").map(String::as_str), Some("newest"));
        assert!(!headers.contains_key(CONTENT_TYPE));
        assert!(!headers.contains_key(CONTENT_LENGTH));
    }

    #[tokio::test]
    async fn form_and_multipart_bodies_are_passed_through_unchanged() {
        let content_types = [
            "application/x-www-form-urlencoded",
            "multipart/form-data; boundary=chat-test",
        ];
        for content_type in content_types {
            let mut headers = HeaderMap::new();
            headers.insert(CONTENT_TYPE, HeaderValue::from_str(content_type).unwrap());
            headers.insert(CONTENT_LENGTH, HeaderValue::from_static("12"));
            let prepared = prepare_proxy_body(&mut headers, Body::from("raw payload"))
                .await
                .unwrap();
            let ProxyBody::Stream(body) = prepared else {
                panic!("non-JSON body was not streamed");
            };
            let bytes = to_bytes(body, 1024).await.unwrap();
            assert_eq!(&bytes[..], b"raw payload");
            assert_eq!(headers.get(CONTENT_TYPE).unwrap(), content_type);
            assert_eq!(headers.get(CONTENT_LENGTH).unwrap(), "12");
        }
    }

    #[test]
    fn permissions_follow_http_method() {
        assert_eq!(permission_for(&Method::GET), "chat:read");
        assert_eq!(permission_for(&Method::HEAD), "chat:read");
        assert_eq!(permission_for(&Method::POST), "chat:write");
        assert_eq!(permission_for(&Method::DELETE), "chat:write");
    }

    #[test]
    fn redirects_keep_only_the_local_chat_media_prefix() {
        let location =
            HeaderValue::from_static("https://chat.example.test:7444/user_avatars/1/a.png");
        assert_eq!(
            rewrite_media_location(&location).unwrap(),
            "/chat/user_avatars/1/a.png"
        );
        let other = HeaderValue::from_static("https://elsewhere.example.test/login");
        assert!(rewrite_media_location(&other).is_none());
    }
}
