//! Updates without the installer: the server and `omzero self-update` find the latest release, check its
//! archive against `SHA256SUMS`, unpack it next to the running one and switch to it.
//!
//! A server keeps every release it ran in a versioned directory, `<root>/versions/<version>+<id>/`, with
//! `<root>/current` pointing at the one that runs and `<root>/previous` at the one before. The executable on the
//! `PATH`, the progress view and the web app's directory are links through `current`, so one rename moves all of
//! them at once and the same rename puts the previous release back ([`layout`]).
//!
//! The daemon cannot restart itself and then check on the result, so a separate one-shot systemd unit
//! (`<unit>-update.service`) does the switch, restarts the daemon, waits for it to answer as the new version and
//! rolls back when it does not ([`finish`]). The daemon and that unit share one job file ([`job`]).

pub mod finish;
pub mod job;
pub mod layout;
pub mod release;
pub mod sums;
pub mod systemd;
pub mod unpack;
pub mod version;

use std::error::Error as StdError;
use std::io;
use std::path::PathBuf;

pub use release::{Judgement, Manifest, Release, Source};
pub use version::Version;

/// The response header that carries the server's version on every answer, so clients notice an update.
pub const VERSION_HEADER: &str = "x-omz-version";

/// The version of this build.
pub const CURRENT: &str = env!("CARGO_PKG_VERSION");

/// What can go wrong while finding, downloading, unpacking or switching to a release.
#[derive(Debug, thiserror::Error)]
pub enum UpdateError {
    #[error("cannot reach {url}")]
    Http {
        url: String,
        #[source]
        source: reqwest::Error,
    },
    #[error("{url} answered HTTP {status}")]
    Status { url: String, status: u16 },
    #[error("{url} is not there")]
    Missing { url: String },
    #[error("{what} is not valid JSON")]
    Json {
        what: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("{path}")]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("{url} is not a valid address")]
    Url {
        url: String,
        #[source]
        source: Option<url::ParseError>,
    },
    #[error("the release {version} has no {name}")]
    NoAsset { version: String, name: String },
    #[error("SHA256SUMS has no line for {name}")]
    NoSum { name: String },
    #[error("checksum mismatch for {name}: expected {expected}, got {got}")]
    Checksum {
        name: String,
        expected: String,
        got: String,
    },
    #[error("{name} is not a release archive: {why}")]
    Archive { name: String, why: &'static str },
    #[error("the release at {url} names no version: it has neither update.json nor latest.json")]
    NoVersion { url: String },
    #[error("{text:?} is not a version like 1.2.3")]
    Version { text: String },
    #[error("there is no update job at {path}")]
    NoJob { path: PathBuf },
    #[error("`{command}` failed: {output}")]
    Command { command: String, output: String },
    #[error("the new omzero says {said:?}, not omzero {expected}")]
    WrongBinary { said: String, expected: String },
    #[error("this build runs on {os} {arch}, which has no release archive")]
    Target {
        os: &'static str,
        arch: &'static str,
    },
}

impl UpdateError {
    /// The error and its causes on one line, for people and the audit log.
    pub fn chain(&self) -> String {
        let mut text = self.to_string();
        let mut source = StdError::source(self);
        while let Some(cause) = source {
            text = format!("{text}: {cause}");
            source = cause.source();
        }
        text
    }

    /// Wraps an I/O failure on `path`.
    pub fn io(path: impl Into<PathBuf>) -> impl FnOnce(io::Error) -> Self {
        let path = path.into();
        move |source| Self::Io { path, source }
    }
}

#[cfg(test)]
mod tests {
    use std::io;

    use super::UpdateError;

    #[test]
    fn the_chain_names_every_cause() {
        let error = UpdateError::io("/srv/x")(io::Error::other("disk full"));
        assert_eq!(error.chain(), "/srv/x: disk full");
        let plain = UpdateError::NoSum {
            name: "omzero-x.tar.gz".to_owned(),
        };
        assert_eq!(plain.chain(), "SHA256SUMS has no line for omzero-x.tar.gz");
    }
}
