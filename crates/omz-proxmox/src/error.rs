use std::error::Error as StdError;
use std::io;
use std::path::PathBuf;

use axum::http::StatusCode;
use omz_core::Error;
use rustls::pki_types::pem::Error as PemError;
use x509_parser::error::X509Error;
use x509_parser::nom::Err as NomErr;

const HINT_REACH: &str = "Check that the daemon reaches the host on port 8006 and that the host is up, then run `omzero proxmox host-test <id>`.";
const HINT_PIN: &str =
    "The host's certificate changed. Enroll the host again so the new fingerprint is pinned.";
const HINT_TOKEN: &str =
    "Enroll the host again: enroll.sh makes a new token with the OMZMonitor role.";
const HINT_PVE: &str =
    "Read the message from Proxmox; the task log or journal on the host may say more.";
const HINT_CODE: &str =
    "Make a new code with `omzero proxmox enroll-code` and run the command it prints.";
const HINT_ADDRESS: &str =
    "Give the server's address as the Proxmox nodes see it, such as `10.0.0.5` or `omz.lan:7443`.";
const HINT_UNKNOWN: &str = "Take the id from `omzero proxmox overview`, `guest-list` or `storage-list`; a node id is `<cluster>/<node>`.";
const HINT_INTERNAL: &str = "Retry. If it keeps failing, check the server log.";

/// Failures of this module, each with the error code the API answers with.
#[derive(Debug, thiserror::Error)]
pub enum ProxmoxError {
    #[error("cannot reach the Proxmox host at {url}")]
    Unreachable {
        url: String,
        #[source]
        source: reqwest::Error,
    },
    #[error("cannot reach the Proxmox host at {url}")]
    NoAnswer {
        url: String,
        #[source]
        source: Box<omz_profile::ProfileError>,
    },
    #[error("the certificate of {url} is not the pinned one")]
    FingerprintMismatch {
        url: String,
        #[source]
        source: reqwest::Error,
    },
    #[error("Proxmox refused the API token ({status}): {message}")]
    TokenInvalid { status: u16, message: String },
    #[error("Proxmox answered {status}: {message}")]
    Pve { status: u16, message: String },
    #[error("Proxmox answered {path} with JSON this module does not read")]
    Decode {
        path: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("{url} is not a Proxmox host URL")]
    Url {
        url: String,
        #[source]
        source: url::ParseError,
    },
    #[error("a fingerprint is 32 bytes of hex, as `pvenode cert info` prints it")]
    Fingerprint,
    #[error("cannot make the HTTPS client for the host")]
    Client(#[source] omz_profile::ProfileError),
    #[error("cannot read the server certificate {path}")]
    CertificatePem {
        path: PathBuf,
        #[source]
        source: PemError,
    },
    #[error("the server certificate {path} does not parse")]
    CertificateParse {
        path: PathBuf,
        #[source]
        source: NomErr<X509Error>,
    },
    #[error("the enrollment code is unknown, used or expired")]
    CodeExpired,
    #[error("cannot unpack the answer to {path}")]
    Gzip {
        path: String,
        #[source]
        source: io::Error,
    },
    #[error("no enrolled Proxmox host has {what}")]
    Unknown { what: String },
    #[error("{address} is not an address Proxmox nodes can reach")]
    Address { address: String },
    #[error(transparent)]
    Core(#[from] Error),
}

impl ProxmoxError {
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

    /// The API error code.
    pub fn code(&self) -> &'static str {
        self.answer().1
    }

    /// An input check that failed (`invalid_url`, `invalid_fingerprint`, `invalid_address`) as a validation failure
    /// on the request field `field`; any other failure answers as usual.
    pub(crate) fn on_field(self, field: &str) -> Error {
        let message = match self {
            Self::Url { .. } => "Use the host's address, such as https://pve.lan:8006",
            Self::Fingerprint => "Use the 64 hex digits `pvenode cert info` prints",
            Self::Address { .. } => {
                "Use an address the Proxmox nodes reach, such as 10.0.0.5 or omz.lan:7443"
            }
            Self::Unreachable { .. }
            | Self::NoAnswer { .. }
            | Self::FingerprintMismatch { .. }
            | Self::TokenInvalid { .. }
            | Self::Pve { .. }
            | Self::Decode { .. }
            | Self::Client(_)
            | Self::CertificatePem { .. }
            | Self::CertificateParse { .. }
            | Self::CodeExpired
            | Self::Gzip { .. }
            | Self::Unknown { .. }
            | Self::Core(_) => return self.into(),
        };
        Error::field(self.code(), field, message)
    }

    fn answer(&self) -> (StatusCode, &'static str, &'static str) {
        match self {
            Self::Unreachable { .. } | Self::NoAnswer { .. } => {
                (StatusCode::BAD_GATEWAY, "host_unreachable", HINT_REACH)
            }
            Self::FingerprintMismatch { .. } => {
                (StatusCode::BAD_GATEWAY, "fingerprint_mismatch", HINT_PIN)
            }
            Self::TokenInvalid { .. } => (StatusCode::BAD_GATEWAY, "token_invalid", HINT_TOKEN),
            Self::Pve { .. } | Self::Decode { .. } | Self::Gzip { .. } => {
                (StatusCode::BAD_GATEWAY, "pve_error", HINT_PVE)
            }
            Self::Url { .. } => (StatusCode::BAD_REQUEST, "invalid_url", HINT_REACH),
            Self::Fingerprint => (StatusCode::BAD_REQUEST, "invalid_fingerprint", HINT_PIN),
            Self::Address { .. } => (StatusCode::BAD_REQUEST, "invalid_address", HINT_ADDRESS),
            Self::CodeExpired => (StatusCode::FORBIDDEN, "code_expired", HINT_CODE),
            Self::Unknown { .. } => (StatusCode::NOT_FOUND, "not_found", HINT_UNKNOWN),
            Self::Client(_)
            | Self::CertificatePem { .. }
            | Self::CertificateParse { .. }
            | Self::Core(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "proxmox_internal",
                HINT_INTERNAL,
            ),
        }
    }
}

impl From<ProxmoxError> for Error {
    fn from(error: ProxmoxError) -> Self {
        if let ProxmoxError::Core(core) = error {
            return core;
        }
        let (status, code, hint) = error.answer();
        Self::Domain {
            status,
            code,
            message: error.chain(),
            hint,
        }
    }
}

#[cfg(test)]
mod tests {
    use omz_core::Error;

    use super::ProxmoxError;

    #[test]
    fn input_checks_land_on_their_field_and_other_failures_keep_their_answer() {
        let Error::Invalid { code, fields, .. } = ProxmoxError::Fingerprint.on_field("fingerprint")
        else {
            panic!("a bad fingerprint is an invalid field");
        };
        assert_eq!(code, "invalid_fingerprint");
        assert!(fields.contains_key("fingerprint"));
        let address = ProxmoxError::Address {
            address: "localhost".to_owned(),
        };
        assert_eq!(address.on_field("address").body().error.fields.len(), 1);
        assert!(matches!(
            ProxmoxError::CodeExpired.on_field("code"),
            Error::Domain {
                code: "code_expired",
                ..
            }
        ));
    }
}
