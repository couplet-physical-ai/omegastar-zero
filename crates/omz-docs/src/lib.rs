//! Docs: spaces of pages with searchable `ProseMirror` content, revisions, comments and attachments.

pub mod blobs;
pub mod caller;
pub mod config;
pub mod db;
pub mod diff;
pub mod error;
pub mod events;
mod handlers;
pub mod health;
pub mod hub;
pub mod m3;
mod markdown;
pub mod model;
mod notices;
#[cfg(test)]
mod pg_tests;
pub mod principals;
mod store;
pub mod unfurl;
pub mod versions;

pub use hub::{Docs, start};

use omz_core::{AppState, ModuleSpec};
use sqlx::migrate::Migrator;
use utoipa::OpenApi;
use utoipa::openapi::OpenApi as OpenApiDoc;

/// Migrations of this crate, versions 8000 to 8999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "docs",
        name: "Docs",
        default_enabled: false,
        migrator: Some(&MIGRATOR),
        routes,
        openapi,
    }
}

fn routes(state: AppState) -> axum::Router {
    handlers::routes(state.clone())
        .merge(principals::routes(state.clone()))
        .merge(m3::search::routes(state.clone()))
        .merge(m3::labels::routes(state.clone()))
        .merge(m3::backlinks::routes(state.clone()))
        .merge(versions::routes(state.clone()))
        .merge(m3::attachments::routes(state.clone()))
        .merge(m3::export::routes(state.clone()))
        .merge(m3::events::routes(state.clone()))
        .merge(health::routes(state.clone()))
        .merge(unfurl::routes(state))
}

fn openapi() -> OpenApiDoc {
    let mut doc = handlers::ApiDoc::openapi();
    doc.merge(principals::Operations::openapi());
    doc.merge(m3::search::Operations::openapi());
    doc.merge(m3::labels::Operations::openapi());
    doc.merge(m3::backlinks::Operations::openapi());
    doc.merge(versions::Operations::openapi());
    doc.merge(m3::attachments::Operations::openapi());
    doc.merge(m3::export::Operations::openapi());
    doc.merge(m3::events::Operations::openapi());
    doc.merge(health::Operations::openapi());
    doc.merge(unfurl::Operations::openapi());
    doc
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use omz_core::auth::setup_authenticator;
    use omz_core::{AppState, Config};
    use tower::ServiceExt;

    use super::spec;

    const PATHS: [&str; 2] = ["/api/v1/docs/spaces", "/api/v1/docs/principals"];

    #[test]
    fn the_document_lists_the_v1_routes_and_the_picker() {
        let doc = (spec().openapi)();
        for path in PATHS {
            assert!(doc.paths.paths.contains_key(path), "{path}");
        }
    }

    #[tokio::test]
    async fn the_router_serves_the_v1_routes_and_the_picker() {
        let state = AppState::new(Config::default(), vec![spec()], setup_authenticator).unwrap();
        let router = (spec().routes)(state);
        for path in PATHS {
            let request = Request::get(path).body(Body::empty()).unwrap();
            let response = router.clone().oneshot(request).await.unwrap();
            assert_ne!(response.status(), StatusCode::NOT_FOUND, "{path}");
        }
    }
}
