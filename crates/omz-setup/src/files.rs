use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

use crate::SetupError;

/// Replaces `path` with `contents`, readable only by its owner. Readers never see a half-written file.
pub(crate) fn write_private(path: &Path, contents: &[u8]) -> Result<(), SetupError> {
    let error = |source| SetupError::File {
        path: path.to_owned(),
        source,
    };
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(error)?;
    }
    let partial = path.with_extension("partial");
    OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&partial)
        .and_then(|mut file| file.write_all(contents))
        .and_then(|()| fs::rename(&partial, path))
        .map_err(error)
}

pub(crate) fn read_text(path: &Path) -> Result<String, SetupError> {
    fs::read_to_string(path).map_err(|source| SetupError::File {
        path: path.to_owned(),
        source,
    })
}

/// `bytes` random bytes as lowercase hex: safe in URLs, shell words and env files.
pub(crate) fn random_hex(bytes: usize) -> Result<String, SetupError> {
    random(bytes).map(hex::encode)
}

/// 32 random bytes, base64url without padding, as `contract/pairing.md` describes the setup token.
pub fn setup_token() -> Result<String, SetupError> {
    random(32).map(|bytes| URL_SAFE_NO_PAD.encode(bytes))
}

fn random(bytes: usize) -> Result<Vec<u8>, SetupError> {
    let mut buffer = vec![0; bytes];
    getrandom::fill(&mut buffer).map_err(SetupError::Random)?;
    Ok(buffer)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    use super::{random_hex, read_text, setup_token, write_private};

    #[test]
    fn private_files_are_owner_only_and_replace_the_old_contents() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sub/secret.toml");
        write_private(&path, b"one").unwrap();
        write_private(&path, b"two").unwrap();
        assert_eq!(read_text(&path).unwrap(), "two");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(!dir.path().join("sub/secret.partial").exists());
        assert!(read_text(&dir.path().join("missing")).is_err());
    }

    #[test]
    fn random_values_have_the_promised_shape() {
        let hex = random_hex(24).unwrap();
        assert_eq!(hex.len(), 48);
        assert!(hex.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(hex, random_hex(24).unwrap());
        let token = setup_token().unwrap();
        assert_eq!(token.len(), 43);
        assert!(
            token
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        );
    }
}
