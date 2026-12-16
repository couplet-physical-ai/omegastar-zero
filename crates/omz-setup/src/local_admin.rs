//! Local root access (`contract/server-api.md`): root on the server machine calls the API with a token
//! only root can read, over the loopback, and acts as an admin recorded as `local_root`.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use axum::http::HeaderMap;
use axum::http::header::AUTHORIZATION;
use omz_core::{Actor, Error};
use sha2::{Digest, Sha256};

use crate::SetupError;
use crate::files::{random_hex, read_text, write_private};

/// Name of the file in `data_dir` holding the local admin token, mode 0600, replaced on every daemon start.
pub const LOCAL_ADMIN_FILE: &str = "local-admin.token";
/// The `Authorization` scheme of the local admin token: `Authorization: Local <token>`.
pub const SCHEME: &str = "Local ";

/// Where the token of the server with `data_dir` lives.
pub fn token_path(data_dir: &Path) -> PathBuf {
    data_dir.join(LOCAL_ADMIN_FILE)
}

/// Writes a new random token, so a token read before this start no longer works.
pub fn rotate(data_dir: &Path) -> Result<(), SetupError> {
    let token = random_hex(32)?;
    write_private(&token_path(data_dir), token.as_bytes())
}

/// The current token, as a client running as root reads it.
pub fn read(data_dir: &Path) -> Result<String, SetupError> {
    read_text(&token_path(data_dir)).map(|text| text.trim().to_owned())
}

/// The actor for a request carrying `Authorization: Local …`: `None` without that scheme,
/// [`Actor::LocalRoot`] for the current token from a loopback peer, and `Unauthorized` otherwise.
pub fn actor(
    data_dir: &Path,
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
) -> Option<Result<Actor, Error>> {
    let presented = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix(SCHEME))?;
    let loopback = peer.is_some_and(|addr| addr.ip().is_loopback());
    let matches = read(data_dir).is_ok_and(|expected| {
        !expected.is_empty() && Sha256::digest(expected) == Sha256::digest(presented.trim())
    });
    Some(if loopback && matches {
        Ok(Actor::LocalRoot)
    } else {
        Err(Error::Unauthorized)
    })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::net::SocketAddr;
    use std::os::unix::fs::PermissionsExt;

    use axum::http::HeaderMap;
    use axum::http::header::AUTHORIZATION;
    use omz_core::{Actor, Error};

    use super::{actor, read, rotate, token_path};

    fn headers(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, value.parse().unwrap());
        headers
    }

    fn peer(text: &str) -> Option<SocketAddr> {
        text.parse().ok()
    }

    #[test]
    fn rotation_writes_a_new_root_only_token() {
        let dir = tempfile::tempdir().unwrap();
        rotate(dir.path()).unwrap();
        let first = read(dir.path()).unwrap();
        assert_eq!(first.len(), 64);
        let mode = fs::metadata(token_path(dir.path()))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        rotate(dir.path()).unwrap();
        assert_ne!(read(dir.path()).unwrap(), first);
    }

    #[test]
    fn only_the_current_token_over_the_loopback_is_local_root() {
        let dir = tempfile::tempdir().unwrap();
        let none = HeaderMap::new();
        assert!(actor(dir.path(), &none, peer("127.0.0.1:5000")).is_none());
        assert!(actor(dir.path(), &headers("Bearer x"), peer("127.0.0.1:5000")).is_none());
        let unauthorized =
            |result: Option<Result<Actor, Error>>| matches!(result, Some(Err(Error::Unauthorized)));
        // No token file yet: nothing is accepted, not even an empty token.
        assert!(unauthorized(actor(
            dir.path(),
            &headers("Local "),
            peer("127.0.0.1:5000")
        )));
        rotate(dir.path()).unwrap();
        let token = read(dir.path()).unwrap();
        let good = headers(&format!("Local {token}"));
        assert_eq!(
            actor(dir.path(), &good, peer("127.0.0.1:5000"))
                .unwrap()
                .unwrap(),
            Actor::LocalRoot
        );
        assert_eq!(
            actor(dir.path(), &good, peer("[::1]:5000"))
                .unwrap()
                .unwrap(),
            Actor::LocalRoot
        );
        assert!(unauthorized(actor(
            dir.path(),
            &good,
            peer("203.0.113.7:5000")
        )));
        assert!(unauthorized(actor(dir.path(), &good, None)));
        assert!(unauthorized(actor(
            dir.path(),
            &headers("Local wrong"),
            peer("127.0.0.1:5000")
        )));
        rotate(dir.path()).unwrap();
        assert!(unauthorized(actor(
            dir.path(),
            &good,
            peer("127.0.0.1:5000")
        )));
    }
}
