use std::collections::BTreeMap;
use std::fmt::Debug;

use crate::api::{authenticated_request, unauthenticated_request};
use crate::storage::Account;
use axum::http::{Method, StatusCode};
use omz_core::{AppState, Error, Result};
use reqwest::multipart::{Form, Part};
use serde_json::Value;

#[derive(Debug)]
pub(super) struct FetchedKey {
    pub(super) email: String,
    pub(super) api_key: String,
}

pub(super) async fn server_realm_name(state: &AppState) -> Result<Option<String>> {
    let response = unauthenticated_request(state, Method::GET, "/api/v1/server_settings")
        .await?
        .send()
        .await
        .map_err(upstream)?;
    if response.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    let (status, value) = response_value(response).await?;
    ensure_success(status, &value)?;
    Ok(value
        .get("realm_name")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned))
}

pub(super) async fn fetch_api_key(
    state: &AppState,
    email: &str,
    password: &str,
) -> Result<FetchedKey> {
    let mut fields = BTreeMap::new();
    fields.insert("username", email);
    fields.insert("password", password);
    let response = unauthenticated_request(state, Method::POST, "/api/v1/fetch_api_key")
        .await?
        .form(&fields)
        .send()
        .await
        .map_err(upstream)?;
    let (_, value) = json_response(response).await?;
    let api_key = value
        .get("api_key")
        .and_then(Value::as_str)
        .ok_or_else(|| api_error("Zulip did not return an API key"))?;
    Ok(FetchedKey {
        email: value
            .get("email")
            .and_then(Value::as_str)
            .unwrap_or(email)
            .to_owned(),
        api_key: api_key.to_owned(),
    })
}

pub(super) async fn create_user(
    state: &AppState,
    owner: &Account,
    email: &str,
    name: &str,
    password: &str,
) -> Result<i64> {
    let mut fields = BTreeMap::new();
    fields.insert("email", email.to_owned());
    fields.insert("full_name", name.to_owned());
    fields.insert("password", password.to_owned());
    let request = authenticated_request(state, owner, Method::POST, "/api/v1/users", None).await?;
    let (_, value) = json_response(request.form(&fields).send().await.map_err(upstream)?).await?;
    value
        .get("user_id")
        .and_then(Value::as_i64)
        .ok_or_else(|| api_error("Zulip did not return the new user id"))
}

pub(super) async fn set_role(
    state: &AppState,
    owner: &Account,
    user_id: i64,
    role: u16,
) -> Result<()> {
    let mut fields = BTreeMap::new();
    fields.insert("role", role.to_string());
    let path = format!("/api/v1/users/{user_id}");
    let request = authenticated_request(state, owner, Method::PATCH, &path, None).await?;
    json_response(request.form(&fields).send().await.map_err(upstream)?)
        .await
        .map(|_| ())
}

pub(super) async fn deactivate_user(state: &AppState, owner: &Account, user_id: i64) -> Result<()> {
    let path = format!("/api/v1/users/{user_id}");
    let request = authenticated_request(state, owner, Method::DELETE, &path, None).await?;
    json_response(request.send().await.map_err(upstream)?)
        .await
        .map(|_| ())
}

pub(super) async fn set_current_avatar(
    state: &AppState,
    account: &Account,
    bytes: Vec<u8>,
    content_type: &str,
) -> Result<()> {
    let part = Part::bytes(bytes)
        .file_name(avatar_file_name(content_type))
        .mime_str(content_type)
        .map_err(upstream)?;
    let form = Form::new().part("file", part);
    let request = authenticated_request(
        state,
        account,
        Method::POST,
        "/api/v1/users/me/avatar",
        None,
    )
    .await?;
    json_response(request.multipart(form).send().await.map_err(upstream)?)
        .await
        .map(|_| ())
}

fn avatar_file_name(content_type: &str) -> &'static str {
    match content_type {
        "image/png" => "avatar.png",
        "image/jpeg" => "avatar.jpg",
        "image/gif" => "avatar.gif",
        "image/webp" => "avatar.webp",
        _ => "avatar",
    }
}

pub(super) async fn send_json(
    request: reqwest::RequestBuilder,
    body: &Value,
) -> Result<(StatusCode, Value)> {
    json_response(request.json(body).send().await.map_err(upstream)?).await
}

pub(super) async fn send_form(
    request: reqwest::RequestBuilder,
    fields: &BTreeMap<String, String>,
) -> Result<(StatusCode, Value)> {
    json_response(request.form(fields).send().await.map_err(upstream)?).await
}

pub(super) async fn response_value(response: reqwest::Response) -> Result<(StatusCode, Value)> {
    let status = response.status();
    let bytes = response.bytes().await.map_err(upstream)?;
    let value = serde_json::from_slice(&bytes)?;
    Ok((status, value))
}

pub(super) async fn json_response(response: reqwest::Response) -> Result<(StatusCode, Value)> {
    let (status, value) = response_value(response).await?;
    ensure_success(status, &value)?;
    Ok((status, value))
}

pub(super) fn ensure_success(status: StatusCode, value: &Value) -> Result<()> {
    if status.is_success() && value.get("result").and_then(Value::as_str) != Some("error") {
        return Ok(());
    }
    let message = value
        .get("msg")
        .and_then(Value::as_str)
        .unwrap_or("Zulip rejected the request");
    Err(api_error(message))
}

pub(super) fn api_error(message: &str) -> Error {
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "chat_upstream_rejected",
        message: message.to_owned(),
        hint: "Check the chat service response and retry.",
    }
}

pub(super) fn random_password() -> Result<String> {
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use rand::TryRng;
    use rand::rngs::SysRng;

    let mut bytes = [0_u8; 32];
    SysRng
        .try_fill_bytes(&mut bytes)
        .map_err(randomness_error)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn randomness_error(source: impl Debug) -> Error {
    tracing::error!(error = ?source, "chat account password generation failed");
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "chat_randomness_failed",
        message: "could not create a chat account password".to_owned(),
        hint: "Check the server's operating system randomness source.",
    }
}

fn upstream(source: reqwest::Error) -> Error {
    Error::Upstream {
        service: "chat",
        source,
    }
}

#[cfg(test)]
mod tests {
    use super::avatar_file_name;

    #[test]
    fn avatar_filenames_match_supported_image_types() {
        let cases = [
            ("image/png", "avatar.png"),
            ("image/jpeg", "avatar.jpg"),
            ("image/gif", "avatar.gif"),
            ("image/webp", "avatar.webp"),
            ("image/avif", "avatar"),
        ];
        for (content_type, expected) in cases {
            assert_eq!(avatar_file_name(content_type), expected);
        }
    }
}
