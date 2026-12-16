//! Docs: spaces of pages with searchable `ProseMirror` content, revisions, comments and attachments.

pub mod blobs;
pub mod caller;
pub mod catchup;
pub mod config;
pub mod content;
pub mod convert;
pub mod db;
pub mod derive;
pub mod derive_state;
pub mod error;
mod handlers;
pub mod hub;
pub mod landed;
pub mod live;
mod markdown;
pub mod model;
mod notices;
#[cfg(test)]
mod pg_tests;
pub mod principals;
pub mod room;
mod store;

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
        .merge(live::routes(state))
}

fn openapi() -> OpenApiDoc {
    let mut doc = handlers::ApiDoc::openapi();
    doc.merge(principals::Operations::openapi());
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
