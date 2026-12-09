use axum::http::StatusCode;
use omz_core::Error;

pub(crate) fn invalid_secret() -> Error {
    Error::BadRequest {
        code: "invalid_secret",
        message: "secret cannot be empty".to_owned(),
    }
}

pub(crate) fn no_secret_auth() -> Error {
    Error::BadRequest {
        code: "secret_not_used",
        message: "this connection does not use an upstream secret".to_owned(),
    }
}

pub(crate) fn invalid_reason() -> Error {
    Error::BadRequest {
        code: "invalid_reason",
        message: "reason must contain 1 to 2000 characters".to_owned(),
    }
}

pub(crate) fn invalid_status() -> Error {
    Error::BadRequest {
        code: "invalid_status",
        message: "status is invalid".to_owned(),
    }
}

pub(crate) fn request_decided() -> Error {
    Error::Conflict {
        code: "request_already_decided",
        message: "access request is no longer pending".to_owned(),
    }
}

pub(crate) fn invalid_database_value(name: &'static str) -> Error {
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "invalid_connection_data",
        message: format!("stored {name} is invalid"),
        hint: "Check the database and server log.",
    }
}

pub(crate) fn missing_secret() -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "connection_secret_missing",
        message: "upstream secret is not configured".to_owned(),
        hint: "Ask a connections administrator to set the service secret.",
    }
}

pub(crate) fn proxy_failed(code: &'static str, status: StatusCode) -> Error {
    Error::Domain {
        status,
        code,
        message: "upstream request could not be completed".to_owned(),
        hint: "Check the upstream service and retry.",
    }
}

pub(crate) fn body_too_large() -> Error {
    Error::Domain {
        status: StatusCode::PAYLOAD_TOO_LARGE,
        code: "body_too_large",
        message: "request body is larger than 32 MiB or could not be read".to_owned(),
        hint: "Send a smaller body.",
    }
}
