use axum::http::StatusCode;
use omz_core::Error;

/// `400 invalid_spec`: a spec, layout or plugin document is malformed; the message is `<path>: <reason>`.
pub(crate) fn invalid_spec(path: &str, reason: &str) -> Error {
    Error::Domain {
        status: StatusCode::BAD_REQUEST,
        code: "invalid_spec",
        message: format!("{path}: {reason}"),
        hint: "Fix the document at the path the message names, then send it again.",
    }
}

/// `400 invalid_input`: a value does not fit its declared type; the message is `<path>: <reason>`.
pub(crate) fn invalid_input(path: &str, reason: &str) -> Error {
    Error::Domain {
        status: StatusCode::BAD_REQUEST,
        code: "invalid_input",
        message: format!("{path}: {reason}"),
        hint: "Fix the value at the path the message names; GET the API's openapi.json for the types.",
    }
}

/// `409 <code>`: a rule of the API refuses the write.
pub(crate) fn refused(code: &'static str, message: String) -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code,
        message,
        hint: "The API's rules refuse this write; the message names the rule. Nothing was written.",
    }
}

/// The caller's person id, or `401` for callers that are nobody (anonymous, setup).
pub(crate) fn signed_in(actor: &omz_core::Actor) -> omz_core::Result<uuid::Uuid> {
    actor.person().ok_or(Error::Unauthorized)
}
