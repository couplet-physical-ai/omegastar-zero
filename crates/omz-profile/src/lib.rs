//! The client side shared by the `omzero` command and the desktop app.
//! It reads and writes the profile file (`contract/profile.md`), decodes pairing codes
//! (`contract/pairing.md`) and builds HTTPS clients that pin the server's certificate.

mod domain;
mod file;
mod pairing;
mod tls;

use std::path::PathBuf;
use std::{io, result};

use toml::{de, ser};

pub use domain::{PUBLIC_URL_HEADER, domain_switch, switch_target};
pub use file::{
    DEFAULT_PROFILE, Overrides, Profile, Profiles, Resolved, Secret, default_path, path_from,
};
pub use pairing::{PREFIX, PairingCode};
pub use tls::{
    Certificate, Connected, connect, fingerprint_of, pinned_client, probe_certificate, tls_config,
};

#[derive(Debug, thiserror::Error)]
pub enum ProfileError {
    #[error("cannot read {path}")]
    Read {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("cannot write {path}")]
    Write {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("invalid profile file {path}")]
    Parse {
        path: PathBuf,
        #[source]
        source: de::Error,
    },
    #[error("cannot encode the profile file")]
    Encode(#[from] ser::Error),
    #[error("neither XDG_CONFIG_HOME nor HOME is set")]
    NoHome,
    #[error("no profile named {name}")]
    UnknownProfile { name: String },
    #[error("no server configured: pair with a server, log in, or set OMZ_URL")]
    NoServer,
    #[error("a pairing code starts with {PREFIX}")]
    PairingPrefix,
    #[error("the pairing code is not valid base64url")]
    PairingBase64(#[from] base64::DecodeError),
    #[error("the pairing code does not hold the expected JSON")]
    PairingJson(#[from] serde_json::Error),
    #[error("pairing code version {0} is not supported; update omzero")]
    PairingVersion(u32),
    #[error("the pairing code lists no server address")]
    PairingNoHosts,
    #[error("the certificate fingerprint must be 64 hex characters")]
    Fingerprint,
    #[error("cannot build the HTTPS client")]
    Client(#[source] reqwest::Error),
    #[error("cannot build the TLS configuration")]
    Tls(#[from] rustls::Error),
    #[error("no address in the pairing code answered: {tried}")]
    Unreachable { tried: String },
}

pub type Result<T, E = ProfileError> = result::Result<T, E>;
