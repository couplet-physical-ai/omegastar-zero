//! `omzero pair`: prints the pairing code of the server on this machine while it is in setup.

use std::env;
use std::path::PathBuf;

use anyhow::{Context, Result};
use omz_core::Config;
use omz_core::config::DEFAULT_PATH;
use omz_setup::pairing;

/// The server config: `OMZ_CONFIG`, or the installed path.
pub(crate) fn config() -> Result<Config> {
    let path = env::var_os("OMZ_CONFIG").map_or_else(|| PathBuf::from(DEFAULT_PATH), PathBuf::from);
    Config::load(&path).with_context(|| format!("loading {}", path.display()))
}

pub(crate) fn run() -> Result<()> {
    let config = config()?;
    let code = pairing::load(&config.data_dir).context(
        "no pairing code: run as root on the server, while setup is not complete (see `omzero status`)",
    )?;
    println!("{}", code.encode());
    eprintln!("In a browser: {}", code.install_url());
    Ok(())
}
