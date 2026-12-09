//! Platform: config APIs with generated tables and routes, and the platform settings.

mod apis;
mod body;
mod error;
mod paged;
mod settings;

use axum::Router;
use axum::routing::{get, post};
use omz_core::{AppState, ModuleSpec, Result};
use sqlx::migrate::Migrator;
use utoipa::OpenApi as _;
use utoipa::openapi::OpenApi;

pub use apis::batch::{BatchBody, BatchOp, BatchResult, OpResult};
pub use apis::manage::{
    ApiDetail, ApiStatus, ApiUpdate, DeleteMode, NewApi, Revision, Saved, ValidateBody, Validation,
};
pub use apis::migrate::Change;
pub use apis::query::{Condition, Op, QueryBody};
pub use apis::spec::{ApiSpec, Field, FieldKind, Issue, Rules, Sequence, Transition, Unique};
pub use paged::Paged;
pub use settings::{Setting, SettingValue};

/// Migrations of this crate, versions 2000 to 2999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        apis::manage::list,
        apis::manage::get,
        apis::manage::create,
        apis::manage::update,
        apis::manage::validate,
        apis::manage::delete,
        apis::manage::revisions,
        apis::manage::openapi,
        apis::manage::types,
        settings::list,
        settings::get,
        settings::set,
        settings::reset,
    ),
    tags((name = "platform", description = "Config APIs, settings"))
)]
struct Operations;

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "platform",
        name: "Platform",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes,
        openapi,
    }
}

/// The platform's own management operations (`platform.*`).
pub fn openapi() -> OpenApi {
    Operations::openapi()
}

/// The generated `/api/v1/x/<slug>` operations of every live config API (`x.<slug>.*`).
pub async fn dynamic_openapi(state: &AppState) -> Result<OpenApi> {
    apis::manage::live_document(state).await
}

fn routes(state: AppState) -> Router {
    use apis::{http, manage};
    Router::new()
        .route(
            "/api/v1/platform/apis",
            get(manage::list).post(manage::create),
        )
        .route("/api/v1/platform/apis/_validate", post(manage::validate))
        .route(
            "/api/v1/platform/apis/{slug}",
            get(manage::get).put(manage::update).delete(manage::delete),
        )
        .route(
            "/api/v1/platform/apis/{slug}/revisions",
            get(manage::revisions),
        )
        .route(
            "/api/v1/platform/apis/{slug}/openapi.json",
            get(manage::openapi),
        )
        .route("/api/v1/platform/apis/{slug}/types.ts", get(manage::types))
        .route("/api/v1/x/{slug}", get(http::list).post(http::create))
        .route("/api/v1/x/{slug}/_query", post(http::query))
        .route("/api/v1/x/{slug}/_batch", post(http::batch))
        .route(
            "/api/v1/x/{slug}/{id}",
            get(http::get).patch(http::update).delete(http::delete),
        )
        .route("/api/v1/platform/settings", get(settings::list))
        .route(
            "/api/v1/platform/settings/{key}",
            get(settings::get)
                .put(settings::set)
                .delete(settings::reset),
        )
        .with_state(state)
}
