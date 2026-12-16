//! A setup in a temporary directory, without the driver, for tests.

use std::env;
use std::net::IpAddr;
use std::str::FromStr;

use omz_core::auth::setup_authenticator;
use omz_core::config::Secret;
use omz_core::{AppState, Config, Db};
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tempfile::TempDir;
use uuid::Uuid;

use crate::database::{Dsn, prepare};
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
    config.acme.directory = Some("https://127.0.0.1:1/directory".to_owned());
    config
}

pub(crate) fn fixture_with(saved: Saved, config: Config, dir: TempDir) -> Fixture {
    let address: IpAddr = "203.0.113.7".parse().unwrap();
    let tls = tls::load_or_create(&config, &tls::names(&[address])).unwrap();
    let app = AppState::new(config, Vec::new(), setup_authenticator).unwrap();
    let setup = Setup::new(Parts {
        app,
        config_path: dir.path().join("server.toml"),
        address,
        hosts: vec![address],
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

/// A new empty database on the test server with the setup schemas, or `None` without `OMZ_TEST_DATABASE_URL`.
pub(crate) async fn database() -> Option<Dsn> {
    let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
        eprintln!("skipped: OMZ_TEST_DATABASE_URL is not set");
        return None;
    };
    let admin = PgPool::connect(&base).await.unwrap();
    let name = format!("omz_setup_t_{}", Uuid::now_v7().simple());
    sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
        .execute(&admin)
        .await
        .unwrap();
    let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
    url.set_path(&name);
    let dsn = Dsn::parse(url.as_str()).unwrap();
    prepare(&dsn).await.unwrap();
    Some(dsn)
}

/// [`fixture`] with a migrated database attached, or `None` without `OMZ_TEST_DATABASE_URL`.
pub(crate) async fn fixture_with_db(done: &[StepId]) -> Option<(Fixture, Dsn)> {
    let dsn = database().await?;
    let fx = fixture(done);
    fx.setup
        .app()
        .attach_db(Db::connect(&dsn.url).await.unwrap())
        .await
        .unwrap();
    Some((fx, dsn))
}
