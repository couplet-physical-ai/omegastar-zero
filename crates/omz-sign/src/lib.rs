//! Sign: documents out for electronic signature, templates, and links to sign or to share a signed PDF.
//!
//! The work runs on a bundled signing engine, Documenso Community Edition (AGPL-3.0),
//! run unmodified from its official image (see [`engine`]).
//! An admin installs it; the server then keeps it running on K3s.
//!
//! - Every OMZ person gets an account in the engine and an API token that the server keeps and never shows
//!   (see [`people`]). Calls run with the caller's own token, so the engine's audit trail names them.
//! - Recipients sign on the engine's own signing pages at the Sign host, `sign.<domain>` or Sign's dedicated
//!   port, which passes only those pages through (see [`gate`]).
//! - The engine's webhooks become notifications to the sender and live updates of open screens (see [`hooks`]);
//!   a completed document's signed PDF and certificate are kept in OMZ, and share links serve them (see [`files`]).
//!
//! The wire contract is `contract/sign.md`.

mod admin;
mod api;
mod cert;
mod documenso;
mod documents;
mod engine;
mod files;
mod gate;
mod hooks;
mod live;
mod model;
mod people;
mod templates;

#[cfg(test)]
mod coverage_tests;

use axum::Router;
use axum::routing::get;
use omz_core::{AppState, ModuleSpec};
use omz_services::engines;
use sqlx::migrate::Migrator;
use utoipa::OpenApi;
use utoipa::openapi::OpenApi as OpenApiDoc;

pub use engine::start;

/// Migrations of this crate, versions 17000 to 17999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub(crate) const ID: &str = "sign";
pub(crate) const READ: &str = "sign:read";
pub(crate) const WRITE: &str = "sign:write";
pub(crate) const ADMIN: &str = "sign:admin";

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: ID,
        name: "Sign",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes,
        openapi,
    }
}

/// Puts Sign among the engines `services.logs`, `services.backup` and `services.restore` know.
pub(crate) fn register() {
    engines::register(&engine::ENGINE);
}

fn all_routes() -> Router<AppState> {
    Router::new()
        .merge(admin::routes())
        .merge(documents::routes())
        .merge(files::routes())
        .merge(templates::routes())
        .merge(hooks::routes())
        .route(live::PATH, get(live::events))
}

fn routes(state: AppState) -> Router {
    all_routes().with_state(state)
}

fn openapi() -> OpenApiDoc {
    let mut doc = admin::AdminApi::openapi();
    doc.merge(documents::DocumentsApi::openapi());
    doc.merge(files::FilesApi::openapi());
    doc.merge(templates::TemplatesApi::openapi());
    doc
}

#[cfg(test)]
mod tests {
    use super::{all_routes, spec};

    #[test]
    fn the_module_is_sign() {
        let module = spec();
        assert_eq!((module.id, module.name), ("sign", "Sign"));
        assert!(module.default_enabled);
        assert!(all_routes().has_routes());
    }
}
