use axum::http::{HeaderName, StatusCode};
use omz_core::{Error, Result};
use reqwest::Url;

use crate::types::{AuthKind, ConnectionInput};

pub(crate) fn validate_connection(input: &ConnectionInput) -> Result<()> {
    validate_name_and_slug(input)?;
    validate_description(&input.description)?;
    validate_base_url(&input.base_url)?;
    validate_auth(input)
}

fn validate_name_and_slug(input: &ConnectionInput) -> Result<()> {
    if input.name.trim().is_empty() || input.name.len() > 200 {
        return Err(bad_request(
            "invalid_name",
            "name must contain 1 to 200 characters",
        ));
    }
    if input.slug.is_empty()
        || input.slug.len() > 68
        || !input
            .slug
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        return Err(bad_request(
            "invalid_slug",
            "slug must use lowercase letters, digits, and hyphens",
        ));
    }
    Ok(())
}

fn validate_description(description: &str) -> Result<()> {
    if description.len() > 4000 {
        return Err(bad_request(
            "invalid_description",
            "description must be no longer than 4000 characters",
        ));
    }
    Ok(())
}

fn validate_base_url(base_url: &str) -> Result<()> {
    let url = match Url::parse(base_url) {
        Ok(url) => url,
        Err(source) => {
            tracing::debug!(error = ?source, "invalid connection base URL");
            return Err(bad_request(
                "invalid_base_url",
                "base_url must be an absolute HTTP URL",
            ));
        }
    };
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(bad_request(
            "invalid_base_url",
            "base_url must be an HTTP URL without credentials, query, or fragment",
        ));
    }
    Ok(())
}

fn validate_auth(input: &ConnectionInput) -> Result<()> {
    match (input.auth_kind, input.auth_parameter.as_deref()) {
        (AuthKind::Header, Some(name)) => {
            if let Err(source) = HeaderName::from_bytes(name.as_bytes()) {
                tracing::debug!(error = ?source, "invalid connection authentication header");
                return Err(bad_request(
                    "invalid_auth_parameter",
                    "header name is invalid",
                ));
            }
        }
        (AuthKind::Query, Some(name)) if !name.trim().is_empty() => {}
        (AuthKind::Header | AuthKind::Query, _) => {
            return Err(bad_request(
                "invalid_auth_parameter",
                "header and query authentication require auth_parameter",
            ));
        }
        (_, None) => {}
        (_, Some(_)) => {
            return Err(bad_request(
                "invalid_auth_parameter",
                "auth_parameter is only valid for header or query authentication",
            ));
        }
    }
    Ok(())
}

pub(crate) fn invalid_path() -> Error {
    Error::Domain {
        status: StatusCode::BAD_REQUEST,
        code: "invalid_path",
        message: "proxy path is invalid".to_owned(),
        hint: "Use a path relative to the upstream base URL.",
    }
}

fn bad_request(code: &'static str, message: &'static str) -> Error {
    Error::BadRequest {
        code,
        message: message.to_owned(),
    }
}
