use std::error::Error as _;
use std::io;
use std::path::PathBuf;

use axum::http::StatusCode;
use omz_core::Error;
use rustls::pki_types::pem::Error as PemError;
use tokio::time::error::Elapsed;
use toml::de::Error as TomlError;

use crate::state::StepId;

/// A failure of a setup step, of the files setup keeps, or of the TLS setup.
#[derive(Debug, thiserror::Error)]
pub enum SetupError {
    #[error("cannot read or write {path}")]
    File {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("invalid {path}")]
    Toml {
        path: PathBuf,
        #[source]
        source: TomlError,
    },
    #[error("invalid JSON in {path}")]
    Json {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    #[error("cannot run `{command}`")]
    Spawn {
        command: String,
        #[source]
        source: io::Error,
    },
    #[error("`{command}` failed: {output}")]
    Command { command: String, output: String },
    #[error("`{command}` did not finish within {seconds} s")]
    Timeout { command: String, seconds: u64 },
    #[error("the server must run as root to manage the service containers")]
    NotRoot,
    #[error("{service} did not become healthy within {seconds} s{logs}")]
    Unhealthy {
        service: &'static str,
        seconds: u64,
        logs: String,
    },
    #[error("invalid database URL")]
    DatabaseUrlSyntax(#[source] url::ParseError),
    #[error("invalid database URL: {reason}")]
    DatabaseUrl { reason: &'static str },
    #[error("cannot connect to the database")]
    DatabaseConnect(#[source] sqlx::Error),
    #[error("the database did not answer within {seconds} s")]
    DatabaseTimeout {
        seconds: u64,
        #[source]
        source: Elapsed,
    },
    #[error("{message}")]
    DatabaseCheck { code: &'static str, message: String },
    #[error("cannot create the random secrets")]
    Random(#[source] getrandom::Error),
    #[error("cannot generate a self-signed certificate")]
    Certificate(#[from] rcgen::Error),
    #[error("cannot read PEM from {path}")]
    Pem {
        path: PathBuf,
        #[source]
        source: PemError,
    },
    #[error("{path} holds no certificate")]
    NoCertificate { path: PathBuf },
    #[error("the certificate and key do not make a TLS configuration")]
    Tls(#[from] rustls::Error),
    #[error("the pinned certificate is tls_cert in server.toml, so the server does not replace it")]
    PinnedConfigured,
    #[error("the {step:?} step cannot run now")]
    WrongStep { step: StepId },
    #[error("{message}")]
    Invalid { code: &'static str, message: String },
    /// A refused value of the request body field `field`; it answers with `error.fields`.
    #[error("{message}")]
    Field {
        code: &'static str,
        field: &'static str,
        message: String,
    },
    #[error(transparent)]
    Runtime(#[from] omz_runtime::RuntimeError),
    #[error(transparent)]
    Core(#[from] Error),
}

impl SetupError {
    /// The message with every source, for step details and logs.
    pub fn chain(&self) -> String {
        let mut text = self.to_string();
        let mut source = self.source();
        while let Some(cause) = source {
            text = format!("{text}: {cause}");
            source = cause.source();
        }
        text
    }

    /// The message with every source, then what to do about it when there is advice: a failed step's detail,
    /// which the setup screens show beside the step.
    pub fn advised(&self) -> String {
        let code = match self {
            Self::DatabaseUrl { .. } | Self::DatabaseUrlSyntax(_) => "invalid_database_url",
            Self::DatabaseConnect(_) | Self::DatabaseTimeout { .. } => "database_unreachable",
            Self::DatabaseCheck { code, .. }
            | Self::Invalid { code, .. }
            | Self::Field { code, .. } => code,
            Self::File { .. }
            | Self::Toml { .. }
            | Self::Json { .. }
            | Self::Spawn { .. }
            | Self::Command { .. }
            | Self::Timeout { .. }
            | Self::NotRoot
            | Self::Unhealthy { .. }
            | Self::Random(_)
            | Self::Certificate(_)
            | Self::Pem { .. }
            | Self::NoCertificate { .. }
            | Self::Tls(_)
            | Self::PinnedConfigured
            | Self::WrongStep { .. }
            | Self::Runtime(_)
            | Self::Core(_) => return self.chain(),
        };
        with_advice(&self.chain(), field_advice(code))
    }

    /// A refused value or a database URL that does not work, as a failure of the request body field `field`.
    pub(crate) fn on_field(self, field: &'static str) -> Self {
        let code = match &self {
            Self::Invalid { code, .. } | Self::DatabaseCheck { code, .. } => *code,
            Self::DatabaseUrl { .. } | Self::DatabaseUrlSyntax(_) => "invalid_database_url",
            Self::DatabaseConnect(_) | Self::DatabaseTimeout { .. } => "database_unreachable",
            Self::File { .. }
            | Self::Toml { .. }
            | Self::Json { .. }
            | Self::Spawn { .. }
            | Self::Command { .. }
            | Self::Timeout { .. }
            | Self::NotRoot
            | Self::Unhealthy { .. }
            | Self::Random(_)
            | Self::Certificate(_)
            | Self::Pem { .. }
            | Self::NoCertificate { .. }
            | Self::Tls(_)
            | Self::PinnedConfigured
            | Self::WrongStep { .. }
            | Self::Field { .. }
            | Self::Runtime(_)
            | Self::Core(_) => return self,
        };
        Self::Field {
            code,
            field,
            message: self.chain(),
        }
    }
}

const DATABASE_URL_HINT: &str = "Use postgres://user:password@host:5432/database.";
const DATABASE_UNREACHABLE_HINT: &str = "Check the host, port, user and password, and that the database accepts connections from this server.";
const DATABASE_CHECK_HINT: &str = "Use a role that owns the database, on PostgreSQL 14 or newer.";
/// What [`invalid_hint`] says when it has nothing for a person to do differently.
const API_REFERENCE_HINT: &str = "Check the request against the API reference.";

/// What to do about a refused field, by its code, when its message does not say it already.
fn field_advice(code: &str) -> Option<&'static str> {
    match code {
        "invalid_database_url" => Some(DATABASE_URL_HINT),
        "database_unreachable" => Some(DATABASE_UNREACHABLE_HINT),
        "invalid_certificate" | "certificate_expired" | "invalid_hostname" => {
            Some(invalid_hint(code))
        }
        _ if code.starts_with("database_") => Some(DATABASE_CHECK_HINT),
        _ => None,
    }
}

/// A field's message followed by what to do about it, so a form shows the advice under the field.
/// An [`omz_core::Error::Invalid`] answer's own hint only points API callers at `error.fields`.
fn with_advice(message: &str, advice: Option<&str>) -> String {
    let Some(advice) = advice.filter(|advice| *advice != API_REFERENCE_HINT) else {
        return message.to_owned();
    };
    let message = message.trim_end();
    if message.ends_with(['.', '!', '?']) {
        format!("{message} {advice}")
    } else {
        format!("{message}. {advice}")
    }
}

impl From<SetupError> for Error {
    fn from(error: SetupError) -> Self {
        if let SetupError::Core(core) = error {
            return core;
        }
        if let SetupError::Field {
            code,
            field,
            message,
        } = error
        {
            return Error::field(code, field, with_advice(&message, field_advice(code)));
        }
        let domain = |status, code, hint| Error::Domain {
            status,
            code,
            message: error.chain(),
            hint,
        };
        match &error {
            SetupError::DatabaseUrl { .. } | SetupError::DatabaseUrlSyntax(_) => domain(
                StatusCode::BAD_REQUEST,
                "invalid_database_url",
                DATABASE_URL_HINT,
            ),
            SetupError::DatabaseConnect(_) | SetupError::DatabaseTimeout { .. } => domain(
                StatusCode::BAD_REQUEST,
                "database_unreachable",
                DATABASE_UNREACHABLE_HINT,
            ),
            SetupError::DatabaseCheck { code, .. } => {
                domain(StatusCode::BAD_REQUEST, code, DATABASE_CHECK_HINT)
            }
            SetupError::WrongStep { .. } => domain(
                StatusCode::CONFLICT,
                "setup_step_not_expected",
                "Read GET /api/setup/state: `needs` names the input the server waits for.",
            ),
            SetupError::Invalid { code, .. } => {
                domain(StatusCode::BAD_REQUEST, code, invalid_hint(code))
            }
            SetupError::PinnedConfigured => domain(
                StatusCode::CONFLICT,
                "pinned_certificate_configured",
                "Replace the files tls_cert and tls_key name, then restart the server.",
            ),
            SetupError::Core(_)
            | SetupError::Field { .. }
            | SetupError::File { .. }
            | SetupError::Toml { .. }
            | SetupError::Json { .. }
            | SetupError::Spawn { .. }
            | SetupError::Command { .. }
            | SetupError::Timeout { .. }
            | SetupError::NotRoot
            | SetupError::Runtime(_)
            | SetupError::Unhealthy { .. }
            | SetupError::Random(_)
            | SetupError::Certificate(_)
            | SetupError::Pem { .. }
            | SetupError::NoCertificate { .. }
            | SetupError::Tls(_) => domain(
                StatusCode::INTERNAL_SERVER_ERROR,
                "setup_failed",
                "Check the server log, then retry the step.",
            ),
        }
    }
}

/// What to do about a refused request, by its code.
fn invalid_hint(code: &str) -> &'static str {
    match code {
        "invalid_certificate" => {
            "Send the PEM certificate chain, leaf first, and the PEM private key that belongs to it."
        }
        "certificate_expired" => "Upload a certificate that is valid now.",
        "invalid_domain" => "Use a DNS name such as work.example.com.",
        "domain_required" => "Set the domain first with server.domain.set.",
        "invalid_google_client" => {
            "Copy the client ID and secret of a Web application OAuth client from the Google Cloud console."
        }
        "invalid_hostname" => "Use one DNS label as the prefix, and host:port as the upstream.",
        _ => API_REFERENCE_HINT,
    }
}

#[cfg(test)]
mod tests {
    use std::io;

    use axum::http::StatusCode;
    use omz_core::Error;

    use super::SetupError;
    use crate::state::StepId;

    #[test]
    fn errors_map_to_their_status_and_code() {
        let cases = [
            (
                SetupError::DatabaseUrl { reason: "no host" },
                StatusCode::BAD_REQUEST,
                "invalid_database_url",
            ),
            (
                SetupError::DatabaseUrlSyntax(url::Url::parse("x").unwrap_err()),
                StatusCode::BAD_REQUEST,
                "invalid_database_url",
            ),
            (
                SetupError::DatabaseConnect(sqlx::Error::PoolTimedOut),
                StatusCode::BAD_REQUEST,
                "database_unreachable",
            ),
            (
                SetupError::Invalid {
                    code: "invalid_domain",
                    message: "no".into(),
                },
                StatusCode::BAD_REQUEST,
                "invalid_domain",
            ),
            (
                SetupError::DatabaseCheck {
                    code: "database_no_create",
                    message: "no".into(),
                },
                StatusCode::BAD_REQUEST,
                "database_no_create",
            ),
            (
                SetupError::PinnedConfigured,
                StatusCode::CONFLICT,
                "pinned_certificate_configured",
            ),
            (
                SetupError::WrongStep {
                    step: StepId::Admin,
                },
                StatusCode::CONFLICT,
                "setup_step_not_expected",
            ),
            (
                SetupError::NotRoot,
                StatusCode::INTERNAL_SERVER_ERROR,
                "setup_failed",
            ),
            (
                SetupError::Core(Error::NotReady),
                StatusCode::SERVICE_UNAVAILABLE,
                "not_ready",
            ),
        ];
        for (error, status, code) in cases {
            let error = Error::from(error);
            assert_eq!(error.status(), status);
            assert_eq!(error.body().error.code, code);
        }
    }

    #[test]
    fn refused_requests_say_what_to_send_instead() {
        let hint = |code| {
            let message = String::new();
            Error::from(SetupError::Invalid { code, message })
                .body()
                .error
                .hint
        };
        let expected = [
            ("invalid_certificate", "PEM private key"),
            ("certificate_expired", "valid now"),
            ("invalid_domain", "work.example.com"),
            ("domain_required", "server.domain.set"),
            ("invalid_google_client", "Google Cloud console"),
            ("invalid_hostname", "host:port"),
            ("invalid_config", "API reference"),
        ];
        for (code, part) in expected {
            assert!(hint(code).contains(part), "{code}: {}", hint(code));
        }
    }

    #[test]
    fn input_failures_land_on_their_field() {
        let fields = |error: SetupError| Error::from(error).body().error;
        let url = fields(SetupError::DatabaseUrl { reason: "no host" }.on_field("url"));
        assert_eq!(url.code, "invalid_database_url");
        assert_eq!(
            url.fields.get("url").map(String::as_str),
            Some("invalid database URL: no host. Use postgres://user:password@host:5432/database.")
        );
        let unreachable =
            fields(SetupError::DatabaseConnect(sqlx::Error::PoolTimedOut).on_field("url"));
        assert_eq!(unreachable.code, "database_unreachable");
        // The advice the setup screen shows under the field, as v0.2.1 showed it under the form.
        assert!(
            unreachable.fields["url"].ends_with(". Check the host, port, user and password, and that the database accepts connections from this server."),
            "{:?}",
            unreachable.fields
        );
        let check = SetupError::DatabaseCheck {
            code: "database_no_create",
            message: "no".into(),
        };
        let check = fields(check.on_field("url"));
        assert_eq!(check.code, "database_no_create");
        assert_eq!(
            check.fields["url"],
            "no. Use a role that owns the database, on PostgreSQL 14 or newer."
        );
        let cert = fields(SetupError::Field {
            code: "invalid_certificate",
            field: "cert_pem",
            message: "cert_pem is not PEM".into(),
        });
        assert_eq!(
            cert.fields["cert_pem"],
            "cert_pem is not PEM. Send the PEM certificate chain, leaf first, and the PEM private key that belongs to it."
        );
        let plain = fields(
            SetupError::Invalid {
                code: "invalid_config",
                message: "bad".into(),
            }
            .on_field("x"),
        );
        assert_eq!(plain.fields["x"], "bad");
        let kept = fields(SetupError::NotRoot.on_field("url"));
        assert_eq!((kept.code.as_str(), kept.fields.len()), ("setup_failed", 0));
    }

    #[test]
    fn a_failed_step_says_what_to_check() {
        let unreachable = SetupError::DatabaseConnect(sqlx::Error::PoolTimedOut).advised();
        assert!(
            unreachable.starts_with("cannot connect to the database"),
            "{unreachable}"
        );
        assert!(
            unreachable.ends_with(". Check the host, port, user and password, and that the database accepts connections from this server."),
            "{unreachable}"
        );
        let plain = SetupError::NotRoot.advised();
        assert_eq!(plain, SetupError::NotRoot.chain());
    }

    #[test]
    fn chain_names_every_cause() {
        let error = SetupError::Spawn {
            command: "k3s kubectl".into(),
            source: io::Error::other("no such file"),
        };
        assert_eq!(error.chain(), "cannot run `k3s kubectl`: no such file");
    }
}
