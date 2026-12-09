//! The calls setup makes into the identity, people, vault and chat modules.

use axum::http::StatusCode;
use omz_core::config::Secret;
use omz_core::{AppState, Error};
use omz_identity::GoogleSso;

/// The first admin's credentials.
#[derive(Debug)]
pub(crate) struct AdminKeys {
    pub(crate) api_key: String,
    pub(crate) session: String,
}

pub(crate) use omz_chat::bootstrap as chat_bootstrap;
pub(crate) use omz_identity::bootstrap as identity_bootstrap;
pub(crate) use omz_identity::set_public_url;
pub(crate) use omz_vault::bootstrap as vault_bootstrap;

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

pub(crate) fn create_admin(
    _app: &AppState,
    _name: &str,
    _email: &str,
    _password: &str,
) -> Result<AdminKeys, Error> {
    Err(Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "module_unavailable",
        message: "the people module does not provide create_person yet".to_owned(),
        hint: "Update the server.",
    })
}
