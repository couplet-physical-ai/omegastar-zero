//! The docs refusals, each with its code and hint. They are `omz_core::Error::Domain` values, so every route
//! answers `{"error":{"code","message","hint"}}`.

use axum::http::StatusCode;
use omz_core::Error;

use crate::caller::Level;

/// The caller carries no principals: anonymous, the setup token, or a person People does not list as active.
pub fn verified_required() -> Error {
    Error::Domain {
        status: StatusCode::FORBIDDEN,
        code: "docs_verified_required",
        message: "docs need a signed-in, active person".to_owned(),
        hint: "Sign in, or use an API key made by an active person; the setup token carries no docs access.",
    }
}

/// The caller can see the target but the action needs `needed`.
pub fn level_required(needed: Level) -> Error {
    Error::Domain {
        status: StatusCode::FORBIDDEN,
        code: "docs_level_required",
        message: format!("this needs {} access", needed.name()),
        hint: "Ask a page or space admin for more access (Share, then Request access).",
    }
}

/// A page that does not exist, is hidden from the caller or is in the trash: one answer for all three.
pub fn page_not_found() -> Error {
    Error::NotFound { what: "page" }
}

/// A space that does not exist or that the caller cannot see.
pub fn space_not_found() -> Error {
    Error::NotFound { what: "space" }
}

/// A client-supplied id that is already used, visible or not: one body for every case.
pub fn id_taken() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_id_taken",
        message: "that id is already used".to_owned(),
        hint: "Generate a fresh UUIDv7 for the new record, or leave `id` out and use the one the server returns.",
    }
}

/// A page with this id was deleted forever; the id is never used again.
pub fn id_retired() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_id_retired",
        message: "that id belonged to a page deleted forever and is never used again".to_owned(),
        hint: "Mint a new UUIDv7 for the page, or leave `id` out and use the one the server returns.",
    }
}

/// A change in an archived space by someone below admin.
pub fn archived() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_archived",
        message: "this space is archived".to_owned(),
        hint: "Ask a space admin to unarchive it (PATCH /api/v1/docs/spaces/{key} {\"archived\": false}).",
    }
}

/// Access in a personal space names its owner and nobody else.
pub fn personal_private() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_personal_space_private",
        message: "personal spaces are yours alone: nobody else can be given access".to_owned(),
        hint: "Move the page to a team space to share it.",
    }
}

/// Principals in no accepted form (an address, a name, garbage), all named in the message.
pub fn principal_form(bad: &[String]) -> Error {
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code: "docs_principal_form",
        message: format!(
            "principals must be everyone, kind:<uuid> or role:<name>: {}",
            listed(bad)
        ),
        hint: "Name people as person:<uuid>, units as department:<uuid>, team:<uuid> or group:<uuid>, roles as \
               role:<name>; GET /api/v1/docs/principals returns ready-made keys.",
    }
}

/// Principals naming no active person, no current department or team, or no group.
pub fn unknown_principals(bad: &[String]) -> Error {
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code: "docs_unknown_principals",
        message: format!(
            "principals name no active person, current department, team or group: {}",
            listed(bad)
        ),
        hint: "Pick people and units from GET /api/v1/docs/principals; nothing was written.",
    }
}

fn listed(keys: &[String]) -> String {
    let mut keys = keys.to_vec();
    keys.sort();
    keys.dedup();
    keys.join(", ")
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;

    use super::{
        archived, id_retired, id_taken, level_required, page_not_found, personal_private,
        principal_form, space_not_found, unknown_principals, verified_required,
    };
    use crate::caller::Level;

    #[test]
    fn every_refusal_has_its_status_and_code() {
        let cases = [
            (
                verified_required(),
                StatusCode::FORBIDDEN,
                "docs_verified_required",
            ),
            (
                level_required(Level::Edit),
                StatusCode::FORBIDDEN,
                "docs_level_required",
            ),
            (page_not_found(), StatusCode::NOT_FOUND, "not_found"),
            (space_not_found(), StatusCode::NOT_FOUND, "not_found"),
            (id_taken(), StatusCode::CONFLICT, "docs_id_taken"),
            (id_retired(), StatusCode::CONFLICT, "docs_id_retired"),
            (archived(), StatusCode::CONFLICT, "docs_archived"),
            (
                personal_private(),
                StatusCode::CONFLICT,
                "docs_personal_space_private",
            ),
            (
                principal_form(&[]),
                StatusCode::UNPROCESSABLE_ENTITY,
                "docs_principal_form",
            ),
            (
                unknown_principals(&[]),
                StatusCode::UNPROCESSABLE_ENTITY,
                "docs_unknown_principals",
            ),
        ];
        for (error, status, code) in cases {
            assert_eq!(error.status(), status, "{code}");
            assert_eq!(error.body().error.code, code);
        }
    }

    #[test]
    fn messages_name_the_level_and_every_bad_principal_once_sorted() {
        assert_eq!(
            level_required(Level::Comment).to_string(),
            "this needs comment access"
        );
        let bad = [
            "b@example.com".to_owned(),
            "a".to_owned(),
            "b@example.com".to_owned(),
        ];
        assert!(
            principal_form(&bad)
                .to_string()
                .ends_with(": a, b@example.com")
        );
        assert!(
            unknown_principals(&bad)
                .to_string()
                .ends_with(": a, b@example.com")
        );
    }
}
