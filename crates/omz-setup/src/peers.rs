//! The calls setup makes into the identity, people, vault and chat modules.

use omz_core::actor::ADMIN;
use omz_core::config::Secret;
use omz_core::{AppState, Error, settings};
use omz_identity::{GoogleSso, PUBLIC_URL_SETTING};
use omz_people::{NewPerson, PasswordKind};

pub(crate) use omz_chat::bootstrap as chat_bootstrap;
pub(crate) use omz_identity::bootstrap as identity_bootstrap;
/// Stores the public URL, then applies it with [`omz_identity::reconfigure`]: Keycloak's redirect URIs,
/// web origins and frontend URL, Google sign-in's state and the passkey policy for its domain.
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
    omz_identity::configure_google(app, Some(google)).await?;
    omz_identity::reconfigure(app).await
}

/// Turns Google sign-in off; nothing happens when it is off.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn disable_google(app: &AppState) -> Result<(), Error> {
    omz_identity::configure_google(app, None).await?;
    omz_identity::reconfigure(app).await
}

/// Points sign-in at `url` when the stored public URL is another one, as after the server's address changed.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn follow_public_url(app: &AppState, url: &str) -> Result<(), Error> {
    let stored = settings::get::<String>(app.db()?.pool(), PUBLIC_URL_SETTING).await?;
    if moved(stored.as_deref(), url) {
        set_public_url(app, url).await?;
    }
    Ok(())
}

/// Whether the stored public URL differs from `current`, trailing slashes aside.
fn moved(stored: Option<&str>, current: &str) -> bool {
    stored.map(|url| url.trim_end_matches('/')) != Some(current.trim_end_matches('/'))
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
        department_id: None,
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

#[cfg(test)]
mod tests {
    use super::moved;

    #[test]
    fn the_public_url_moved_only_when_it_differs() {
        let url = "https://203.0.113.7:7443";
        assert!(!moved(Some(url), url));
        assert!(!moved(Some("https://203.0.113.7:7443/"), url));
        assert!(moved(Some("https://198.51.100.9:7443"), url));
        assert!(moved(None, url));
    }
}
