use std::collections::BTreeMap;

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

/// `400 invalid_input`: a value does not fit its declared type. The message is `<path>: <reason>`,
/// and `error.fields` maps the path, with `lines[0].qty` written `lines.0.qty`, to the reason.
pub(crate) fn invalid_input(path: &str, reason: &str) -> Error {
    Error::Invalid {
        code: "invalid_input",
        message: format!("{path}: {reason}"),
        fields: BTreeMap::from([(field_name(path), reason.to_owned())]),
    }
}

/// `lines[0].qty` as `lines.0.qty`, the way `error.fields` names nested body fields.
fn field_name(path: &str) -> String {
    path.replace('[', ".").replace(']', "")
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

#[cfg(test)]
mod tests {
    use super::invalid_input;

    #[test]
    fn invalid_input_names_the_body_field_with_dotted_indexes() {
        let body = invalid_input("lines[0].qty", "must be a number")
            .body()
            .error;
        assert_eq!(body.code, "invalid_input");
        assert_eq!(body.message, "lines[0].qty: must be a number");
        assert_eq!(
            body.fields.get("lines.0.qty").map(String::as_str),
            Some("must be a number")
        );
    }
}
