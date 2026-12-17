use std::borrow::Cow;
use std::collections::BTreeMap;
use std::result;

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use sqlx::error::{DatabaseError, ErrorKind};
use sqlx::migrate::MigrateError;
use tracing::error;

/// A failure any handler can return.
/// It answers with its HTTP status and the JSON body `{"error":{"code","message","hint"}}`, plus `fields` for
/// [`Error::Invalid`], as described in `contract/errors.md`.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{message}")]
    BadRequest { code: &'static str, message: String },
    /// A body that failed validation: status 400, and `error.fields` maps each field that failed to its message,
    /// so a form can show it on the field.
    #[error("{message}")]
    Invalid {
        code: &'static str,
        message: String,
        fields: BTreeMap<String, String>,
    },
    #[error("sign-in required")]
    Unauthorized,
    #[error("missing permission {permission}")]
    Forbidden { permission: String },
    #[error("{what} not found")]
    NotFound { what: &'static str },
    #[error("{message}")]
    Conflict { code: &'static str, message: String },
    #[error("the server is not set up yet")]
    NotReady,
    #[error("{service} request failed")]
    Upstream {
        service: &'static str,
        #[source]
        source: reqwest::Error,
    },
    #[error("database error")]
    Db(#[from] sqlx::Error),
    #[error("database migration failed")]
    Migrate(#[from] MigrateError),
    #[error("JSON encoding failed")]
    Json(#[from] serde_json::Error),
    #[error("cannot build the HTTP client")]
    HttpClient(#[source] reqwest::Error),
    /// A module's own failure, with the status, code and hint chosen where it is raised.
    #[error("{message}")]
    Domain {
        status: StatusCode,
        code: &'static str,
        message: String,
        hint: &'static str,
    },
}

pub type Result<T, E = Error> = result::Result<T, E>;

/// The wire shape of every error response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorBody {
    pub error: ErrorDetail,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorDetail {
    pub code: String,
    pub message: String,
    pub hint: String,
    /// Body field name to message, for a validation failure that names fields.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, String>,
}

struct Answer {
    status: StatusCode,
    code: &'static str,
    message: Cow<'static, str>,
    hint: &'static str,
}

const HINT_RETRY: &str = "Retry. If it keeps failing, check the server log.";
/// For a bundled service that does not answer yet, as for a minute after a reboot.
pub const HINT_STARTING: &str =
    "The service is still starting, as after a restart; retry in a few seconds.";

impl Error {
    /// A validation failure about one body field, as [`Error::Invalid`].
    pub fn field(code: &'static str, field: &str, message: impl Into<String>) -> Self {
        let message = message.into();
        Self::Invalid {
            code,
            fields: BTreeMap::from([(field.to_owned(), message.clone())]),
            message,
        }
    }

    pub fn status(&self) -> StatusCode {
        self.answer().status
    }

    pub fn body(&self) -> ErrorBody {
        let answer = self.answer();
        ErrorBody {
            error: ErrorDetail {
                code: answer.code.to_owned(),
                message: answer.message.into_owned(),
                hint: answer.hint.to_owned(),
                fields: self.fields(),
            },
        }
    }

    fn fields(&self) -> BTreeMap<String, String> {
        if let Self::Invalid { fields, .. } = self {
            fields.clone()
        } else {
            BTreeMap::new()
        }
    }

    fn answer(&self) -> Answer {
        let own = |status, code, hint| Answer {
            status,
            code,
            message: Cow::Owned(self.to_string()),
            hint,
        };
        match self {
            Self::BadRequest { code, .. } => own(
                StatusCode::BAD_REQUEST,
                code,
                "Check the request against the API reference.",
            ),
            Self::Invalid { code, .. } => own(
                StatusCode::BAD_REQUEST,
                code,
                "Fix the fields named in error.fields and send the request again.",
            ),
            Self::Unauthorized => own(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "Sign in, or send an API key as Authorization: Bearer.",
            ),
            Self::Forbidden { .. } => own(
                StatusCode::FORBIDDEN,
                "forbidden",
                "Ask an admin for the permission named in the message.",
            ),
            Self::NotFound { .. } => {
                own(StatusCode::NOT_FOUND, "not_found", "Check the id or path.")
            }
            Self::Conflict { code, .. } => own(
                StatusCode::CONFLICT,
                code,
                "Reload the resource and try again.",
            ),
            Self::NotReady => own(
                StatusCode::SERVICE_UNAVAILABLE,
                "not_ready",
                "Finish setup in the app, then retry.",
            ),
            Self::Upstream { source, .. } if source.is_connect() || source.is_timeout() => own(
                StatusCode::SERVICE_UNAVAILABLE,
                "service_starting",
                HINT_STARTING,
            ),
            Self::Upstream { .. } => own(StatusCode::BAD_GATEWAY, "upstream_error", HINT_RETRY),
            Self::Db(source) => db_answer(source),
            Self::Migrate(_) => own(
                StatusCode::INTERNAL_SERVER_ERROR,
                "migration_failed",
                "Check the server log for the failing migration.",
            ),
            Self::Json(_) | Self::HttpClient(_) => own(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                HINT_RETRY,
            ),
            Self::Domain {
                status, code, hint, ..
            } => own(*status, code, hint),
        }
    }
}

fn db_answer(source: &sqlx::Error) -> Answer {
    let kind = source.as_database_error().map(DatabaseError::kind);
    let (status, code, message, hint) = if matches!(source, sqlx::Error::RowNotFound) {
        (
            StatusCode::NOT_FOUND,
            "not_found",
            "record not found",
            "Check the id or path.",
        )
    } else if matches!(source, sqlx::Error::PoolTimedOut) {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "db_busy",
            "the database is busy",
            "Retry in a few seconds.",
        )
    } else if lock_timed_out(source) {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "db_busy",
            "the database is busy: a row this request needs stayed locked",
            "Retry after Retry-After seconds; nothing was changed.",
        )
    } else if kind == Some(ErrorKind::UniqueViolation) {
        (
            StatusCode::CONFLICT,
            "already_exists",
            "a record with this key already exists",
            "Use another name or id, or update the existing record.",
        )
    } else if kind == Some(ErrorKind::ForeignKeyViolation) {
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_reference",
            "a referenced record does not exist",
            "Check the ids this request refers to.",
        )
    } else {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "database_error",
            "database error",
            HINT_RETRY,
        )
    };
    Answer {
        status,
        code,
        message: Cow::Borrowed(message),
        hint,
    }
}

/// SQLSTATE 55P03 `lock_not_available`: a lock wait passed the `lock_timeout` and the transaction rolled back.
fn lock_timed_out(source: &sqlx::Error) -> bool {
    source
        .as_database_error()
        .and_then(DatabaseError::code)
        .is_some_and(|code| code == "55P03")
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let status = self.status();
        if status.is_server_error() {
            error!(error = ?self, "request failed");
        }
        (status, Json(self.body())).into_response()
    }
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;

    use axum::body::to_bytes;
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    use serde_json::{Value, json};
    use sqlx::migrate::MigrateError;

    use super::Error;
    use crate::crypto::crypto_provider;

    async fn answer(error: Error) -> (StatusCode, Value) {
        let response = error.into_response();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1 << 16).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    fn cases() -> Vec<(Error, u16, &'static str, &'static str)> {
        vec![
            (
                Error::BadRequest {
                    code: "invalid_cursor",
                    message: "bad cursor".into(),
                },
                400,
                "invalid_cursor",
                "bad cursor",
            ),
            (Error::Unauthorized, 401, "unauthorized", "sign-in required"),
            (
                Error::Forbidden {
                    permission: "people:write".into(),
                },
                403,
                "forbidden",
                "missing permission people:write",
            ),
            (
                Error::NotFound { what: "person" },
                404,
                "not_found",
                "person not found",
            ),
            (
                Error::Conflict {
                    code: "stale",
                    message: "changed meanwhile".into(),
                },
                409,
                "stale",
                "changed meanwhile",
            ),
        ]
    }

    fn server_cases() -> Vec<(Error, u16, &'static str, &'static str)> {
        vec![
            (
                Error::NotReady,
                503,
                "not_ready",
                "the server is not set up yet",
            ),
            (
                Error::Db(sqlx::Error::RowNotFound),
                404,
                "not_found",
                "record not found",
            ),
            (
                Error::Db(sqlx::Error::PoolTimedOut),
                503,
                "db_busy",
                "the database is busy",
            ),
            (
                Error::Db(sqlx::Error::PoolClosed),
                500,
                "database_error",
                "database error",
            ),
            (
                Error::Migrate(MigrateError::Dirty(1000)),
                500,
                "migration_failed",
                "database migration failed",
            ),
            (
                Error::Json(serde_json::from_str::<u8>("x").unwrap_err()),
                500,
                "internal_error",
                "JSON encoding failed",
            ),
            (
                Error::Domain {
                    status: StatusCode::IM_A_TEAPOT,
                    code: "brew",
                    message: "short and stout".into(),
                    hint: "pour",
                },
                418,
                "brew",
                "short and stout",
            ),
        ]
    }

    #[tokio::test]
    async fn a_service_that_does_not_answer_yet_is_starting() {
        drop(crypto_provider().install_default());
        let closed = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let refused = reqwest::Client::new()
            .get(format!("http://{closed}/"))
            .send()
            .await
            .unwrap_err();
        let (status, body) = answer(Error::Upstream {
            service: "keycloak",
            source: refused,
        })
        .await;
        assert_eq!(status.as_u16(), 503);
        assert_eq!(body["error"]["code"], json!("service_starting"));
        assert_eq!(body["error"]["message"], json!("keycloak request failed"));
        let bad = reqwest::Client::new()
            .get("http://[::1")
            .send()
            .await
            .unwrap_err();
        let (status, body) = answer(Error::Upstream {
            service: "zulip",
            source: bad,
        })
        .await;
        assert_eq!(
            (status.as_u16(), body["error"]["code"].clone()),
            (502, json!("upstream_error"))
        );
    }

    #[tokio::test]
    async fn every_error_answers_with_status_and_the_error_object() {
        for (error, status, code, message) in cases().into_iter().chain(server_cases()) {
            let (got_status, body) = answer(error).await;
            assert_eq!(got_status.as_u16(), status, "{code}");
            assert_eq!(body["error"]["code"], json!(code));
            assert_eq!(body["error"]["message"], json!(message));
            let hint = body["error"]["hint"].as_str().unwrap();
            assert!(!hint.is_empty(), "{code} has an empty hint");
            assert_eq!(body.as_object().unwrap().len(), 1);
        }
    }

    #[tokio::test]
    async fn domain_errors_keep_their_hint() {
        let (_, body) = answer(Error::Domain {
            status: StatusCode::CONFLICT,
            code: "x",
            message: "m".into(),
            hint: "do this",
        })
        .await;
        assert_eq!(body["error"]["hint"], json!("do this"));
    }

    #[tokio::test]
    async fn invalid_names_the_fields_that_failed() {
        let (status, body) =
            answer(Error::field("invalid_name", "name", "A name is required")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["code"], json!("invalid_name"));
        assert_eq!(body["error"]["message"], json!("A name is required"));
        assert_eq!(
            body["error"]["fields"],
            json!({"name": "A name is required"})
        );
        let (_, plain) = answer(Error::NotReady).await;
        assert!(plain["error"].get("fields").is_none());
    }
}
