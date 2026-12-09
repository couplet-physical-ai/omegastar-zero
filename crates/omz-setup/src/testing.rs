//! A setup in a temporary directory, without the driver, for tests.

use std::net::IpAddr;

use omz_core::auth::setup_authenticator;
use omz_core::config::Secret;
use omz_core::{AppState, Config};
use tempfile::TempDir;

use crate::machine::{Parts, Saved, Setup};
use crate::state::{Status, Step, StepId};
use crate::tls;

pub(crate) const TOKEN: &str = "tok";
pub(crate) const CODE: &str = "OMZ1-test";

#[derive(Debug)]
pub(crate) struct Fixture {
    pub(crate) dir: TempDir,
    pub(crate) setup: Setup,
}

pub(crate) fn steps(done: &[StepId]) -> Vec<Step> {
    StepId::ALL
        .iter()
        .map(|id| {
            let mut step = Step::new(*id);
            if done.contains(id) {
                step.status = Status::Done;
            }
            step
        })
        .collect()
}

pub(crate) fn config(dir: &TempDir) -> Config {
    let mut config = Config {
        data_dir: dir.path().to_owned(),
        setup_token: Some(Secret::new(TOKEN)),
        ..Config::default()
    };
    config.keycloak.admin_password = Some(Secret::new("kcpw"));
    config.vault.admin_password = Some(Secret::new("vwtoken"));
    config
}

pub(crate) fn fixture_with(saved: Saved, config: Config, dir: TempDir) -> Fixture {
    let address: IpAddr = "203.0.113.7".parse().unwrap();
    let tls = tls::load_or_create(&config, &tls::names(&[address], None)).unwrap();
    let app = AppState::new(config, Vec::new(), setup_authenticator).unwrap();
    let setup = Setup::new(Parts {
        app,
        config_path: dir.path().join("server.toml"),
        address,
        pairing_code: CODE.to_owned(),
        tls,
        saved,
    });
    Fixture { dir, setup }
}

/// A setup whose `done` steps are done, before any database.
pub(crate) fn fixture(done: &[StepId]) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let saved = Saved {
        steps: steps(done),
        domain: None,
    };
    let config = config(&dir);
    fixture_with(saved, config, dir)
}
