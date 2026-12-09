//! Setup: the first-run state machine, pairing code, TLS, service containers and progress events.

mod api;
pub mod client;
mod database;
mod driver;
mod error;
mod files;
pub mod host;
mod machine;
pub mod pairing;
mod peers;
mod podman;
mod registry;
pub mod serverfile;
pub mod services;
pub mod state;
pub mod tls;

#[cfg(test)]
mod testing;

use std::env;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use axum::Router;
use omz_core::crypto::install_crypto_provider;
use omz_core::{AppState, Config, Mode, ModuleSpec};
use rustls::ServerConfig;
use sqlx::migrate::Migrator;
use tracing::{info, warn};
use utoipa::OpenApi;

pub use driver::CHAT_EXTERNAL_HOST;
pub use error::SetupError;
pub use files::setup_token;
pub use machine::Setup;

use crate::host::{PUBLIC_IP_ENV, PublicIp};
use crate::machine::Parts;
use crate::pairing::PairingCode;
use crate::tls::ServerTls;

/// Migrations of this crate, versions 9000 to 9999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

/// The running setup, which the routes reach since a module's routes come from a plain function.
static SETUP: OnceLock<Setup> = OnceLock::new();

/// Name of the file in `data_dir` that holds the pairing code while setup runs.
pub const PAIRING_FILE: &str = "pairing.txt";

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "setup",
        name: "Setup",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes: |_state| {
            SETUP
                .get()
                .map_or_else(Router::new, |setup| api::router(setup.clone()))
        },
        openapi: api::SetupApi::openapi,
    }
}

/// What [`prepare`] found out before the server state exists.
#[derive(Debug)]
pub struct Prepared {
    config_path: PathBuf,
    hosts: Vec<IpAddr>,
    tls: ServerTls,
}

impl Prepared {
    pub fn fingerprint(&self) -> &str {
        &self.tls.fingerprint
    }

    pub fn server_config(&self) -> Result<Arc<ServerConfig>, SetupError> {
        self.tls.server_config()
    }
}

/// Completes `config` with the bundled services and generated credentials (saved to `config_path`),
/// finds the server's addresses and prepares its certificate for them.
pub async fn prepare(
    mut config: Config,
    config_path: &Path,
) -> Result<(Config, Prepared), SetupError> {
    install_crypto_provider();
    serverfile::complete(&mut config, config_path)?;
    let public = PublicIp::from_env(env::var(PUBLIC_IP_ENV).ok().as_deref());
    let hosts = host::detect(public).await;
    let names = tls::names(&hosts, config.domain.as_deref());
    let tls = tls::load_or_create(&config, &names)?;
    Ok((
        config,
        Prepared {
            config_path: config_path.to_owned(),
            hosts,
            tls,
        },
    ))
}

/// Starts setup for `app`: loads its saved progress, writes the pairing code and, in setup mode,
/// starts the steps. With a domain configured, also starts its certificate.
pub async fn start(app: &AppState, prepared: Prepared) -> Result<Setup, SetupError> {
    let config = app.config();
    let code = pairing_code(config, &prepared);
    if let Some(domain) = &config.domain {
        prepared
            .tls
            .resolver()
            .enable_acme(domain, config.data_dir.join("acme"));
    }
    let setup = Setup::new(Parts {
        app: app.clone(),
        config_path: prepared.config_path,
        address: prepared
            .hosts
            .first()
            .copied()
            .unwrap_or(IpAddr::from([127, 0, 0, 1])),
        pairing_code: code.encode(),
        tls: prepared.tls,
        saved: machine::load(app).await,
    });
    if SETUP.set(setup.clone()).is_err() {
        warn!("setup was already started in this process");
    }
    services::revive().await;
    if app.mode() == Mode::Setup {
        run_setup(&setup, &code).await?;
    }
    Ok(setup)
}

async fn run_setup(setup: &Setup, code: &PairingCode) -> Result<(), SetupError> {
    pairing::save(&setup.app().config().data_dir, code)?;
    info!(pairing_code = %code.encode(), install_url = %code.install_url(), "waiting for setup");
    setup.save().await;
    tokio::spawn(driver::run(setup.clone()));
    Ok(())
}

fn pairing_code(config: &Config, prepared: &Prepared) -> PairingCode {
    PairingCode {
        v: 1,
        h: prepared.hosts.iter().map(IpAddr::to_string).collect(),
        p: config.listen.port(),
        t: config
            .setup_token
            .as_ref()
            .map(|token| token.expose().to_owned())
            .unwrap_or_default(),
        f: prepared.tls.fingerprint.clone(),
    }
}
