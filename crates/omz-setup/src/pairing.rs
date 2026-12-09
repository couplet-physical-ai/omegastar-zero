//! The pairing code of `contract/pairing.md`, and the root-only file the server keeps it in.

use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};

use crate::files::{read_text, write_private};
use crate::{PAIRING_FILE, SetupError};

const PREFIX: &str = "OMZ1-";

/// What a client needs to reach the server during setup and trust its certificate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairingCode {
    pub v: u8,
    /// Addresses, public first.
    pub h: Vec<String>,
    pub p: u16,
    /// The setup token.
    pub t: String,
    /// SHA-256 of the leaf certificate's DER, lowercase hex.
    pub f: String,
}

#[derive(Debug, thiserror::Error)]
pub enum PairingError {
    #[error("a pairing code starts with {PREFIX}")]
    Prefix,
    #[error("the pairing code is not valid base64url")]
    Base64(#[from] base64::DecodeError),
    #[error("the pairing code does not hold the expected fields")]
    Json(#[from] serde_json::Error),
    #[error("unsupported pairing code version {0}")]
    Version(u8),
}

impl PairingCode {
    pub fn encode(&self) -> String {
        let json = serde_json::to_vec(self).unwrap_or_default();
        format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(json))
    }

    pub fn decode(code: &str) -> Result<Self, PairingError> {
        let body = code
            .trim()
            .strip_prefix(PREFIX)
            .ok_or(PairingError::Prefix)?;
        let code: Self = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(body)?)?;
        if code.v == 1 {
            Ok(code)
        } else {
            Err(PairingError::Version(code.v))
        }
    }

    /// The browser install page, with the token in the fragment so it never reaches a log.
    pub fn install_url(&self) -> String {
        let host = self.h.first().map_or("127.0.0.1", String::as_str);
        format!("https://{host}:{}/install#t={}", self.p, self.t)
    }
}

pub fn path(data_dir: &Path) -> PathBuf {
    data_dir.join(PAIRING_FILE)
}

pub(crate) fn save(data_dir: &Path, code: &PairingCode) -> Result<(), SetupError> {
    write_private(&path(data_dir), format!("{}\n", code.encode()).as_bytes())
}

/// Reads the code the running server wrote into `data_dir`.
pub fn load(data_dir: &Path) -> Result<PairingCode, SetupError> {
    let file = path(data_dir);
    let text = read_text(&file)?;
    PairingCode::decode(&text).map_err(|error| SetupError::Invalid {
        code: "invalid_pairing_code",
        message: format!("{}: {error}", file.display()),
    })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;

    use super::{PairingCode, PairingError, load, save};

    fn code() -> PairingCode {
        PairingCode {
            v: 1,
            h: vec!["203.0.113.7".into(), "10.0.0.5".into()],
            p: 7443,
            t: "tok".into(),
            f: "ab12".into(),
        }
    }

    #[test]
    fn encodes_the_contract_json() {
        let encoded = code().encode();
        let body = encoded.strip_prefix("OMZ1-").unwrap();
        let json = String::from_utf8(URL_SAFE_NO_PAD.decode(body).unwrap()).unwrap();
        assert_eq!(
            json,
            r#"{"v":1,"h":["203.0.113.7","10.0.0.5"],"p":7443,"t":"tok","f":"ab12"}"#
        );
        assert!(!encoded.contains('='));
        assert_eq!(
            PairingCode::decode(&format!(" {encoded}\n")).unwrap(),
            code()
        );
    }

    #[test]
    fn rejects_other_prefixes_versions_and_garbage() {
        assert!(matches!(
            PairingCode::decode("OMZ2-abc"),
            Err(PairingError::Prefix)
        ));
        assert!(matches!(
            PairingCode::decode("OMZ1-***"),
            Err(PairingError::Base64(_))
        ));
        let not_json = format!("OMZ1-{}", URL_SAFE_NO_PAD.encode("{}"));
        assert!(matches!(
            PairingCode::decode(&not_json),
            Err(PairingError::Json(_))
        ));
        let v2 = PairingCode { v: 2, ..code() };
        assert!(matches!(
            PairingCode::decode(&v2.encode()),
            Err(PairingError::Version(2))
        ));
    }

    #[test]
    fn install_url_uses_the_first_host_and_hides_the_token_in_the_fragment() {
        assert_eq!(
            code().install_url(),
            "https://203.0.113.7:7443/install#t=tok"
        );
        let none = PairingCode {
            h: Vec::new(),
            ..code()
        };
        assert_eq!(none.install_url(), "https://127.0.0.1:7443/install#t=tok");
    }

    #[test]
    fn saved_code_is_root_only_and_loads_back() {
        let dir = tempfile::tempdir().unwrap();
        save(dir.path(), &code()).unwrap();
        let file = dir.path().join("pairing.txt");
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(load(dir.path()).unwrap(), code());
        fs::write(&file, "nope").unwrap();
        assert!(load(dir.path()).is_err());
    }
}
