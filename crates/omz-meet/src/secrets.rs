//! The meeting service's own credentials, made once and kept in a 0600 file under `data_dir/meet`.

use std::fmt;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::MeetError;

const FILE: &str = "secrets.json";

/// Credentials only the daemon and the meeting containers know.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Secrets {
    /// Signs room tokens; Prosody checks them with it.
    pub(crate) jwt: String,
    pub(crate) jicofo: String,
    pub(crate) jvb: String,
    /// The shared secret TURN credentials are made from.
    pub(crate) turn: String,
}

impl fmt::Debug for Secrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secrets(***)")
    }
}

fn random_hex(bytes: usize) -> Result<String, MeetError> {
    let mut buffer = vec![0_u8; bytes];
    getrandom::fill(&mut buffer).map_err(MeetError::Random)?;
    Ok(hex::encode(buffer))
}

fn file_error(path: &Path) -> impl FnOnce(io::Error) -> MeetError {
    let path = path.to_owned();
    move |source| MeetError::File { path, source }
}

/// The directory meeting files live in.
pub(crate) fn dir(data_dir: &Path) -> PathBuf {
    data_dir.join("meet")
}

impl Secrets {
    /// Reads the secrets under `data_dir`, making and saving them the first time.
    pub(crate) fn load_or_create(data_dir: &Path) -> Result<Self, MeetError> {
        let dir = dir(data_dir);
        let path = dir.join(FILE);
        if path.exists() {
            let text = fs::read_to_string(&path).map_err(file_error(&path))?;
            return serde_json::from_str(&text).map_err(|source| MeetError::Json { path, source });
        }
        let secrets = Self {
            jwt: random_hex(32)?,
            jicofo: random_hex(24)?,
            jvb: random_hex(24)?,
            turn: random_hex(24)?,
        };
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .map_err(file_error(&dir))?;
        let json = serde_json::to_vec_pretty(&secrets).map_err(|source| MeetError::Json {
            path: path.clone(),
            source,
        })?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .map_err(file_error(&path))?;
        file.write_all(&json).map_err(file_error(&path))?;
        Ok(secrets)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    use super::Secrets;
    use crate::MeetError;

    #[test]
    fn secrets_are_made_once_private_and_never_printed() {
        let data = tempfile::tempdir().unwrap();
        let first = Secrets::load_or_create(data.path()).unwrap();
        assert_eq!(first.jwt.len(), 64);
        assert_eq!(first.jicofo.len(), 48);
        assert_eq!(first.jvb.len(), 48);
        assert_eq!(first.turn.len(), 48);
        assert_ne!(first.jicofo, first.jvb);
        let path = data.path().join("meet/secrets.json");
        let mode = fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        let dir = fs::metadata(data.path().join("meet"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(dir & 0o777, 0o700);
        assert_eq!(Secrets::load_or_create(data.path()).unwrap(), first);
        assert_eq!(format!("{first:?}"), "Secrets(***)");
        fs::write(&path, "{").unwrap();
        assert!(matches!(
            Secrets::load_or_create(data.path()),
            Err(MeetError::Json { .. })
        ));
    }
}
