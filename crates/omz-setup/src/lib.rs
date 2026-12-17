//! Setup: the first-run state machine, pairing code, TLS, service containers and progress events.

mod api;
pub mod client;
mod database;
pub mod domain;
mod driver;
pub mod endpoints;
mod error;
mod files;
pub mod host;
pub mod hostnames;
pub mod local_admin;
mod machine;
pub mod pairing;
mod peers;
mod runtime_api;
mod server_api;
pub mod serverfile;
pub mod services;
pub mod state;
pub mod tls;
mod update;
mod upgrade;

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
use utoipa::openapi::OpenApi as OpenApiDoc;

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
            SETUP.get().map_or_else(Router::new, |setup| {
                api::router(setup.clone())
                    .merge(server_api::router(setup.clone()))
                    .merge(runtime_api::router(setup.clone()))
                    .merge(update::router(setup.clone()))
            })
        },
        openapi,
    }
}

/// The setup, `server.*`, `server.runtime.*` and `server.update.*` operations.
fn openapi() -> OpenApiDoc {
    let mut doc = api::SetupApi::openapi();
    doc.merge(server_api::ServerApi::openapi());
    doc.merge(runtime_api::RuntimeApi::openapi());
    doc.merge(update::UpdateApi::openapi());
    doc
}

/// The running setup, once [`start`] made it.
pub fn running() -> Option<&'static Setup> {
    SETUP.get()
}

/// What [`prepare`] found out before the server state exists.
#[derive(Debug)]
pub struct Prepared {
    config_path: PathBuf,
    hosts: Vec<IpAddr>,
    tls: ServerTls,
}

impl Prepared {
    pub fn fingerprint(&self) -> String {
        self.tls.fingerprint()
    }

    pub fn server_config(&self) -> Result<Arc<ServerConfig>, SetupError> {
        self.tls.server_config()
    }
}

/// Completes `config` with the bundled services and generated credentials (saved to `config_path`),
/// finds the server's addresses and prepares its certificate for them.
/// The public IP comes from [`host::PUBLIC_IP_ENV`], else a lookup.
pub async fn prepare(config: Config, config_path: &Path) -> Result<(Config, Prepared), SetupError> {
    let public = PublicIp::from_env(env::var(PUBLIC_IP_ENV).ok().as_deref());
    prepare_for(config, config_path, public).await
}

/// [`prepare`] with the way to find the public IP given.
pub async fn prepare_for(
    mut config: Config,
    config_path: &Path,
    public: PublicIp,
) -> Result<(Config, Prepared), SetupError> {
    install_crypto_provider();
    endpoints::resolve(&mut config, config_path).await?;
    serverfile::complete(&mut config, config_path)?;
    let hosts = host::detect(public).await;
    let names = tls::names(&hosts);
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
    let setup = Setup::new(Parts {
        app: app.clone(),
        config_path: prepared.config_path,
        address: prepared
            .hosts
            .first()
            .copied()
            .unwrap_or(IpAddr::from([127, 0, 0, 1])),
        hosts: prepared.hosts,
        pairing_code: code.encode(),
        tls: prepared.tls,
        saved: machine::load(app).await,
    });
    setup.tls().resolver().set_domain(setup.current_domain());
    load_hostnames(&setup).await;
    if SETUP.set(setup.clone()).is_err() {
        warn!("setup was already started in this process");
    }
    tokio::spawn(update::schedule(setup.clone()));
    if app.mode() == Mode::Setup {
        run_setup(&setup, &code).await?;
    } else {
        tokio::spawn(upgrade::run(setup.clone()));
    }
    Ok(setup)
}

/// The service hosts from the database, once there is one.
async fn load_hostnames(setup: &Setup) {
    if setup.app().db().is_ok() {
        match hostnames::list(setup.app()).await {
            Ok(entries) => setup.set_hostnames(entries),
            Err(error) => warn!(%error, "cannot read the service hosts"),
        }
    }
}

async fn run_setup(setup: &Setup, code: &PairingCode) -> Result<(), SetupError> {
    pairing::save(&setup.app().config().data_dir, code)?;
    info!(pairing_code = %code.encode(), install_url = %code.install_url(), "waiting for setup");
    setup.save().await;
    tokio::spawn(driver::run(setup.clone()));
    Ok(())
}

/// The server's addresses, then loopback last so a client on the same machine can pair too.
fn pairing_code(config: &Config, prepared: &Prepared) -> PairingCode {
    let mut hosts: Vec<String> = prepared.hosts.iter().map(IpAddr::to_string).collect();
    let loopback = IpAddr::from([127, 0, 0, 1]).to_string();
    if !hosts.contains(&loopback) {
        hosts.push(loopback);
    }
    PairingCode {
        v: 1,
        h: hosts,
        p: config.listen.port(),
        t: config
            .setup_token
            .as_ref()
            .map_or_default(|token| token.expose().to_owned()),
        f: prepared.tls.fingerprint(),
    }
}

#[cfg(test)]
mod tests {
    use axum::body::{Body, to_bytes};
    use axum::http::{Request, StatusCode};
    use omz_core::auth::setup_authenticator;
    use omz_core::{AppState, Config, Mode};
    use serde_json::Value;
    use tower::ServiceExt;

    use super::{prepare_for, running, spec, start};
    use crate::host::PublicIp;
    use crate::{pairing, tls};

    async fn prepared_app() -> (tempfile::TempDir, AppState, super::Prepared) {
        let dir = tempfile::tempdir().unwrap();
        let mut config = Config {
            listen: "127.0.0.1:7555".parse().unwrap(),
            data_dir: dir.path().to_owned(),
            ..Config::default()
        };

        // The service URLs are given, so preparing needs no K3s node.
        config.keycloak.url = Some("http://192.0.2.10:30900/kc".to_owned());
        config.vault.url = Some("http://192.0.2.10:30901".to_owned());
        config.zulip.url = Some("http://192.0.2.10:30902".to_owned());
        config.runtime.keycloak_health_url =
            Some("http://192.0.2.10:30900/kc/health/ready".to_owned());
        let path = dir.path().join("server.toml");
        let public = PublicIp::Given("203.0.113.7".parse().unwrap());
        let (config, prepared) = prepare_for(config, &path, public).await.unwrap();
        let saved = Config::load(&path).unwrap();
        let token = config.setup_token.clone().unwrap();
        assert_eq!(saved.setup_token.unwrap().expose(), token.expose());
        assert!(config.keycloak.admin_password.is_some());
        assert_eq!(prepared.fingerprint(), tls::fingerprint(&config).unwrap());
        assert_eq!(prepared.fingerprint().len(), 64);
        assert!(prepared.server_config().is_ok());
        let app = AppState::new(config, vec![spec()], setup_authenticator).unwrap();
        (dir, app, prepared)
    }

    #[tokio::test]
    async fn start_saves_the_pairing_code_and_serves_the_setup_routes() {
        let (dir, app, prepared) = prepared_app().await;
        let fingerprint = prepared.fingerprint();
        let setup = start(&app, prepared).await.unwrap();
        assert!(running().is_some());
        let code = pairing::load(dir.path()).unwrap();
        assert_eq!(code.v, 1);
        assert_eq!(code.h.first().map(String::as_str), Some("203.0.113.7"));
        assert_eq!(code.h.last().map(String::as_str), Some("127.0.0.1"));
        assert_eq!(code.h.iter().filter(|h| *h == "127.0.0.1").count(), 1);
        assert_eq!(code.p, 7555);
        let token = app.config().setup_token.clone().unwrap();
        assert_eq!(code.t, token.expose());
        assert_eq!(code.f, fingerprint);
        assert_eq!(setup.pairing_code(), code.encode());
        assert!(dir.path().join("setup.json").exists());

        let module = spec();
        assert_eq!((module.id, module.default_enabled), ("setup", true));
        assert!(module.migrator.is_some());
        assert!(
            (module.openapi)()
                .paths
                .paths
                .contains_key("/api/setup/state")
        );
        let request = Request::get("/api/setup/state")
            .body(Body::empty())
            .unwrap();
        let response = (module.routes)(app.clone()).oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let state: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(state["steps"][0]["id"], "images");
    }

    #[tokio::test]
    async fn a_completed_server_writes_no_pairing_code() {
        let (dir, app, prepared) = prepared_app().await;
        app.set_mode(Mode::Ready);
        start(&app, prepared).await.unwrap();
        assert!(pairing::load(dir.path()).is_err());
        assert!(!dir.path().join("setup.json").exists());
    }
}
