use std::error::Error as StdError;
use std::io;
use std::path::PathBuf;

use axum::http::StatusCode;
use omz_core::Error;
use omz_runtime::RuntimeError;
use omz_setup::SetupError;

use crate::token::TokenError;

const HINT_DOMAIN: &str = "Meetings need a domain: set one with `omzero server domain set <domain>`, then run `omzero meet enable`.";
const HINT_RUNTIME: &str =
    "Read `omzero meet status` and the container logs with `omzero services logs meet`.";
const HINT_INTERNAL: &str = "Retry. If it keeps failing, check the server log.";

#[derive(Debug, thiserror::Error)]
pub enum MeetError {
    #[error("cannot read or write {path}")]
    File {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("invalid JSON in {path}")]
    Json {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    #[error("cannot create the random secrets")]
    Random(#[source] getrandom::Error),
    #[error("cannot sign the room token")]
    Token(#[from] TokenError),
    #[error("the server has no domain, and meetings need one")]
    NoDomain,
    #[error("the server setup is not running")]
    NoSetup,
    #[error("the meeting service did not start")]
    Runtime(#[from] RuntimeError),
    #[error(transparent)]
    Setup(#[from] SetupError),
    #[error(transparent)]
    Core(#[from] Error),
}

impl MeetError {
    /// The message with every source.
    pub fn chain(&self) -> String {
        let mut text = self.to_string();
        let mut source = StdError::source(self);
        while let Some(cause) = source {
            text = format!("{text}: {cause}");
            source = cause.source();
        }
        text
    }
}

impl From<MeetError> for Error {
    fn from(error: MeetError) -> Self {
        let (status, code, hint) = match error {
            MeetError::Core(core) => return core,
            MeetError::Setup(setup) => return setup.into(),
            MeetError::NoDomain => (StatusCode::CONFLICT, "no_domain", HINT_DOMAIN),
            MeetError::NoSetup => (StatusCode::SERVICE_UNAVAILABLE, "not_ready", HINT_INTERNAL),
            MeetError::Runtime(_) => (StatusCode::BAD_GATEWAY, "meet_runtime", HINT_RUNTIME),
            MeetError::File { .. }
            | MeetError::Json { .. }
            | MeetError::Random(_)
            | MeetError::Token(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "meet_internal",
                HINT_INTERNAL,
            ),
        };
        Self::Domain {
            status,
            code,
            message: error.chain(),
            hint,
        }
    }
}

impl From<MeetError> for SetupError {
    fn from(error: MeetError) -> Self {
        match error {
            MeetError::Setup(setup) => setup,
            MeetError::Runtime(runtime) => Self::Runtime(runtime),
            MeetError::Core(core) => Self::Core(core),
            other @ (MeetError::File { .. }
            | MeetError::Json { .. }
            | MeetError::Random(_)
            | MeetError::Token(_)
            | MeetError::NoDomain
            | MeetError::NoSetup) => Self::Core(other.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use omz_core::Error;
    use omz_runtime::RuntimeError;
    use omz_setup::SetupError;

    use super::MeetError;

    fn status(error: MeetError) -> (StatusCode, &'static str) {
        let Error::Domain { status, code, .. } = Error::from(error) else {
            panic!("not a domain error");
        };
        (status, code)
    }

    #[test]
    fn errors_answer_with_their_status_and_code() {
        assert_eq!(
            status(MeetError::NoDomain),
            (StatusCode::CONFLICT, "no_domain")
        );
        assert_eq!(
            status(MeetError::NoSetup),
            (StatusCode::SERVICE_UNAVAILABLE, "not_ready")
        );
        let runtime = RuntimeError::NoAddress {
            service: "omz-meet".to_owned(),
            what: "web",
        };
        assert_eq!(
            status(MeetError::Runtime(runtime)),
            (StatusCode::BAD_GATEWAY, "meet_runtime")
        );
        assert_eq!(
            status(MeetError::Random(getrandom::Error::UNSUPPORTED)),
            (StatusCode::INTERNAL_SERVER_ERROR, "meet_internal")
        );
        assert!(matches!(
            Error::from(MeetError::Core(Error::Unauthorized)),
            Error::Unauthorized
        ));
        let invalid = SetupError::Invalid {
            code: "bad",
            message: "bad".to_owned(),
        };
        assert!(!matches!(
            Error::from(MeetError::Setup(invalid)),
            Error::Unauthorized
        ));
    }

    #[test]
    fn setup_errors_keep_their_kind() {
        assert!(matches!(
            SetupError::from(MeetError::Core(Error::Unauthorized)),
            SetupError::Core(Error::Unauthorized)
        ));
        let runtime = RuntimeError::NoAddress {
            service: "omz-meet".to_owned(),
            what: "web",
        };
        assert!(matches!(
            SetupError::from(MeetError::Runtime(runtime)),
            SetupError::Runtime(_)
        ));
        assert!(matches!(
            SetupError::from(MeetError::Setup(SetupError::NotRoot)),
            SetupError::NotRoot
        ));
        assert!(matches!(
            SetupError::from(MeetError::NoDomain),
            SetupError::Core(Error::Domain {
                code: "no_domain",
                ..
            })
        ));
        assert_eq!(
            MeetError::Runtime(RuntimeError::NoAddress {
                service: "omz-meet".to_owned(),
                what: "web"
            })
            .chain(),
            format!(
                "the meeting service did not start: {}",
                RuntimeError::NoAddress {
                    service: "omz-meet".to_owned(),
                    what: "web"
                }
            )
        );
    }
}
