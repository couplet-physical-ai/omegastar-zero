//! The calls setup makes into the identity, people, vault and chat modules.

use omz_core::actor::ADMIN;
use omz_core::config::Secret;
use omz_core::{AppState, Error};
use omz_identity::GoogleSso;
use omz_people::{NewPerson, PasswordKind};

pub(crate) use omz_chat::bootstrap as chat_bootstrap;
pub(crate) use omz_identity::bootstrap as identity_bootstrap;
pub(crate) use omz_identity::set_public_url;
pub(crate) use omz_notify::bouncer::zulip_env as chat_push_env;
pub(crate) use omz_vault::bootstrap as vault_bootstrap;

/// The first admin's credentials.
#[derive(Debug)]
pub(crate) struct AdminKeys {
    pub(crate) api_key: String,
    pub(crate) session: String,
}

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn configure_google(
    app: &AppState,
    client_id: String,
    client_secret: String,
) -> Result<(), Error> {
    let google = GoogleSso {
        client_id,
        client_secret: Secret::new(client_secret),
    };
    omz_identity::configure_google(app, Some(google)).await
}

/// Turns Google sign-in off; nothing happens when it is off.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn disable_google(app: &AppState) -> Result<(), Error> {
    omz_identity::configure_google(app, None).await
}

/// Creates the first admin with every bundled account, then a session and an API key for them.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn create_admin(
    app: &AppState,
    name: &str,
    email: &str,
    password: &str,
) -> Result<AdminKeys, Error> {
    let new = NewPerson {
        name: name.to_owned(),
        email: email.to_owned(),
        password: Some(Secret::new(password)),
        password_kind: PasswordKind::Permanent,
        roles: vec![ADMIN.to_owned()],
        title: None,
        department: None,
        team_ids: Vec::new(),
        manager_id: None,
    };
    let person = omz_people::create_person(app, &new).await?;
    let session = omz_identity::create_session(app, person.id).await?;
    let key = omz_identity::create_api_key(app, person.id, "setup", &[ADMIN.to_owned()]).await?;
    Ok(AdminKeys {
        api_key: key.token,
        session,
    })
}
