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
        return Err(Error::field(
            "invalid_name",
            "name",
            "Use 1 to 200 characters",
        ));
    }
    if input.slug.is_empty()
        || input.slug.len() > 68
        || !input
            .slug
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        return Err(Error::field(
            "invalid_slug",
            "slug",
            "Use 1 to 68 lowercase letters, digits and hyphens",
        ));
    }
    Ok(())
}

fn validate_description(description: &str) -> Result<()> {
    if description.len() > 4000 {
        return Err(Error::field(
            "invalid_description",
            "description",
            "Use at most 4000 characters",
        ));
    }
    Ok(())
}

fn validate_base_url(base_url: &str) -> Result<()> {
    let url = match Url::parse(base_url) {
        Ok(url) => url,
        Err(source) => {
            tracing::debug!(error = ?source, "invalid connection base URL");
            return Err(bad_url());
        }
    };
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(bad_url());
    }
    Ok(())
}

fn validate_auth(input: &ConnectionInput) -> Result<()> {
    match (input.auth_kind, input.auth_parameter.as_deref()) {
        (AuthKind::Header, Some(name)) => {
            if let Err(source) = HeaderName::from_bytes(name.as_bytes()) {
                tracing::debug!(error = ?source, "invalid connection authentication header");
                return Err(bad_parameter("Use a valid HTTP header name"));
            }
        }
        (AuthKind::Query, Some(name)) if !name.trim().is_empty() => {}
        (AuthKind::Header | AuthKind::Query, _) => {
            return Err(bad_parameter(
                "Header and query sign-in need the header or parameter name",
            ));
        }
        (_, None) => {}
        (_, Some(_)) => {
            return Err(bad_parameter(
                "Only header and query sign-in take a parameter name",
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

fn bad_url() -> Error {
    Error::field(
        "invalid_base_url",
        "base_url",
        "Use an http or https URL without credentials, query or fragment",
    )
}

fn bad_parameter(message: &str) -> Error {
    Error::field("invalid_auth_parameter", "auth_parameter", message)
}

#[cfg(test)]
mod tests {
    use omz_core::Error;

    use super::validate_connection;
    use crate::types::{AuthKind, ConnectionInput};

    fn input() -> ConnectionInput {
        ConnectionInput {
            name: "Billing".to_owned(),
            slug: "billing".to_owned(),
            description: String::new(),
            base_url: "https://billing.example.com/api".to_owned(),
            auth_kind: AuthKind::Header,
            auth_parameter: Some("X-Api-Key".to_owned()),
        }
    }

    /// A change that breaks the input, the code and the field it fails on.
    type Case = (fn(&mut ConnectionInput), &'static str, &'static str);

    fn failed(input: &ConnectionInput) -> (&'static str, Vec<String>) {
        match validate_connection(input) {
            Err(Error::Invalid { code, fields, .. }) => (code, fields.into_keys().collect()),
            other => panic!("expected an invalid field, got {other:?}"),
        }
    }

    #[test]
    fn each_refused_value_names_its_field() {
        assert!(validate_connection(&input()).is_ok());
        let cases: [Case; 6] = [
            (|i| i.name = " ".to_owned(), "invalid_name", "name"),
            (|i| i.slug = "Bad Slug".to_owned(), "invalid_slug", "slug"),
            (
                |i| i.description = "d".repeat(4001),
                "invalid_description",
                "description",
            ),
            (
                |i| i.base_url = "ftp://x".to_owned(),
                "invalid_base_url",
                "base_url",
            ),
            (
                |i| i.base_url = "nope".to_owned(),
                "invalid_base_url",
                "base_url",
            ),
            (
                |i| i.auth_parameter = None,
                "invalid_auth_parameter",
                "auth_parameter",
            ),
        ];
        for (change, code, field) in cases {
            let mut bad = input();
            change(&mut bad);
            assert_eq!(failed(&bad), (code, vec![field.to_owned()]), "{field}");
        }
    }
}
