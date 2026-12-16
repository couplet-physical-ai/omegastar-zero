//! Prepares a server for `tests/e2e/passkey/run.sh` without the setup wizard.
//! It attaches the database the server config names,
//! signs in at `OMZ_E2E_PUBLIC_URL` in a Keycloak realm of its own (`OMZ_E2E_REALM`),
//! creates the first admin (`OMZ_E2E_ADMIN_EMAIL`, `OMZ_E2E_ADMIN_PASSWORD`),
//! and marks setup complete.
//!
//! `cargo run -p omz-identity --example passkey_e2e_setup -- <server.toml>`

use std::collections::BTreeMap;
use std::env;
use std::error::Error;
use std::path::PathBuf;

use omz_core::config::Secret;
use omz_core::{AppState, Config, Db, settings};
use omz_identity::kc::{Enabled, Keycloak, NewUser, PasswordKind, REALM_SETTING};
use omz_identity::{authenticator, bootstrap, set_public_url};

fn var(name: &str) -> Result<String, Box<dyn Error>> {
    env::var(name).map_err(|error| format!("{name}: {error}").into())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let path: PathBuf = env::args_os()
        .nth(1)
        .ok_or("usage: passkey_e2e_setup <server.toml>")?
        .into();
    let config = Config::load(&path)?;
    let url = config
        .database_url
        .clone()
        .ok_or("the server config has no database_url")?;
    let state = AppState::new(
        config,
        vec![omz_identity::spec(), omz_notify::spec()],
        authenticator(),
    )?;
    state.attach_db(Db::connect(url.expose()).await?).await?;
    let pool = state.db()?.pool().clone();
    settings::set(&pool, REALM_SETTING, &var("OMZ_E2E_REALM")?).await?;
    set_public_url(&state, &var("OMZ_E2E_PUBLIC_URL")?).await?;
    bootstrap(&state).await?;
    let kc = Keycloak::new(&state).await?;
    let admin = kc
        .create_user(&NewUser {
            email: var("OMZ_E2E_ADMIN_EMAIL")?,
            first_name: "Grace".to_owned(),
            last_name: "Admin".to_owned(),
            password: Some(Secret::new(var("OMZ_E2E_ADMIN_PASSWORD")?)),
            temporary_password: PasswordKind::Permanent,
            enabled: Enabled::Yes,
            attributes: BTreeMap::new(),
        })
        .await?;
    kc.grant_roles(admin, &["admin".to_owned()]).await?;
    settings::set(&pool, settings::SETUP_COMPLETE, &true).await?;
    Ok(())
}
