//! Local root access: root on the server machine calls its API over the loopback with the local admin
//! token (`contract/server-api.md`), pinning the certificate the way `omzero status` does.

use std::env;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Context, Result};
use omz_core::Config;
use omz_profile::{Profile, Secret};
use omz_setup::local_admin;
use omz_setup::tls::fingerprint;

use crate::client::Client;
use crate::pair::config;

static FORCED: AtomicBool = AtomicBool::new(false);

/// Makes every command use local root access, as `--local` asks.
pub(crate) fn force() {
    FORCED.store(true, Ordering::Relaxed);
}

/// Whether to use local root access: with `--local` or `OMZ_LOCAL=1`, or automatically when root
/// runs a command on the server machine without `OMZ_URL` or `OMZ_PROFILE` naming another server.
#[cfg_attr(test, mutants::skip)]
pub(crate) fn wanted() -> bool {
    let set = |name| env::var(name).is_ok_and(|value| !value.is_empty());
    FORCED.load(Ordering::Relaxed)
        || env::var("OMZ_LOCAL").is_ok_and(|value| value == "1")
        || (is_root()
            && !set("OMZ_URL")
            && !set("OMZ_PROFILE")
            && config().is_ok_and(|config| local_admin::token_path(&config.data_dir).exists()))
}

#[cfg_attr(test, mutants::skip)]
fn is_root() -> bool {
    fs::metadata("/proc/self").is_ok_and(|meta| meta.uid() == 0)
}

/// A client for the server on this machine acting as local root.
pub(crate) fn client() -> Result<Client> {
    client_for(&config()?)
}

/// [`client`] for the server with `config`.
pub(crate) fn client_for(config: &Config) -> Result<Client> {
    let token = local_admin::read(&config.data_dir).context(
        "cannot read the local admin token: run this as root on the server, while the server runs",
    )?;
    let pinned = fingerprint(config).context("cannot read the server certificate")?;
    let profile = Profile {
        url: format!("https://127.0.0.1:{}", config.listen.port()),
        fingerprint: Some(pinned),
        ..Profile::default()
    };
    Client::local(profile, Secret::new(token))
}

#[cfg(test)]
mod tests {
    use omz_core::Config;
    use omz_setup::local_admin;
    use omz_setup::tls::{load_or_create, names};

    use super::{client_for, force, wanted};

    #[test]
    fn local_forces_local_root_access() {
        force();
        assert!(wanted());
    }

    #[test]
    fn the_local_client_pins_the_server_certificate_and_sends_the_token() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config {
            listen: "0.0.0.0:7555".parse().unwrap(),
            data_dir: dir.path().to_owned(),
            ..Config::default()
        };
        assert!(client_for(&config).is_err());
        let tls = load_or_create(&config, &names(&[])).unwrap();
        local_admin::rotate(dir.path()).unwrap();
        let client = client_for(&config).unwrap();
        assert_eq!(client.base, "https://127.0.0.1:7555");
        assert_eq!(client.pinned(), Some(tls.fingerprint().as_str()));
        let token = local_admin::read(dir.path()).unwrap();
        assert_eq!(client.local_header(), Some(format!("Local {token}")));
    }
}
