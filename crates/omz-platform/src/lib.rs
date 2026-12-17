//! Platform: config APIs with generated tables and routes, the layout with its overlays,
//! plugins and the platform settings.

mod apis;
mod audience;
mod body;
mod error;
mod layout;
mod paged;
mod plugins;
mod settings;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::routing::{delete, get, post};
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
pub use audience::Audience;
pub use layout::model::{
    LAYOUT_SCHEMA, Layout, LayoutInputs, LayoutNode, LayoutOp, LayoutWarning, MyOverlay, Overlay,
    OverlayInput, OverlayPut, OverlayScope, Placement, SetValues,
};
pub use paged::Paged;
pub use plugins::hosted::{HostedPlugin, register_hosted, remove_hosted, set_hosted_state};
pub use plugins::model::{
    BundleUpload, ContributedNav, ContributedPage, ContributedSpace, Contributes, Expose,
    ExposeKind, MANIFEST_FILE, Manifest, ManifestRemote, PluginIngest, PluginInput, PluginPatch,
    PluginPut, PluginRemote, PluginStatus, PluginSummary, PluginVersion, RemoteVersion, SourceKind,
    VersionSource,
};
pub use settings::{Setting, SettingValue};

/// The request body limit of a plugin upload; the `plugins.max_bundle_mb` setting caps the decoded size.
const MAX_UPLOAD: usize = 200 << 20;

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
        layout::http::get_inputs,
        layout::http::get_resolved,
        layout::http::get_base,
        layout::http::put_base,
        layout::http::list_overlays,
        layout::http::get_overlay,
        layout::http::put_overlay,
        layout::http::delete_overlay,
        layout::http::get_mine,
        layout::http::put_mine,
        plugins::http::list,
        plugins::http::get,
        plugins::http::put,
        plugins::http::patch,
        plugins::http::delete,
        plugins::http::add_version,
        plugins::http::delete_version,
        settings::list,
        settings::get,
        settings::set,
        settings::reset,
    ),
    tags((name = "platform", description = "Config APIs, layout, plugins and settings"))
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
        .route("/api/v1/platform/layout", get(layout::http::get_inputs))
        .route(
            "/api/v1/platform/layout/resolved",
            get(layout::http::get_resolved),
        )
        .route(
            "/api/v1/platform/layout/base",
            get(layout::http::get_base).put(layout::http::put_base),
        )
        .route(
            "/api/v1/platform/layout/overlays",
            get(layout::http::list_overlays),
        )
        .route(
            "/api/v1/platform/layout/overlays/{slug}",
            get(layout::http::get_overlay)
                .put(layout::http::put_overlay)
                .delete(layout::http::delete_overlay),
        )
        .route(
            "/api/v1/platform/layout/me",
            get(layout::http::get_mine).put(layout::http::put_mine),
        )
        .route("/api/v1/platform/plugins", get(plugins::http::list))
        .route(
            "/api/v1/platform/plugins/{id}",
            get(plugins::http::get)
                .put(plugins::http::put)
                .patch(plugins::http::patch)
                .delete(plugins::http::delete),
        )
        .route(
            "/api/v1/platform/plugins/{id}/versions",
            post(plugins::http::add_version).layer(DefaultBodyLimit::max(MAX_UPLOAD)),
        )
        .route(
            "/api/v1/platform/plugins/{id}/versions/{version}",
            delete(plugins::http::delete_version),
        )
        .route("/plugins/{id}/{*path}", get(plugins::http::file))
        .route("/api/v1/platform/settings", get(settings::list))
        .route(
            "/api/v1/platform/settings/{key}",
            get(settings::get)
                .put(settings::set)
                .delete(settings::reset),
        )
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    #[test]
    fn every_management_operation_is_described() {
        let doc = serde_json::to_value(super::openapi()).unwrap();
        let mut ids: Vec<&str> = Vec::new();
        for item in doc["paths"].as_object().unwrap().values() {
            for op in item.as_object().unwrap().values() {
                ids.push(op["operationId"].as_str().unwrap());
                assert!(
                    op["summary"].as_str().is_some_and(|s| !s.is_empty()),
                    "{op}"
                );
                assert_eq!(op["tags"], serde_json::json!(["platform"]));
            }
        }
        ids.sort_unstable();
        let want = [
            "platform.apis.create",
            "platform.apis.delete",
            "platform.apis.get",
            "platform.apis.list",
            "platform.apis.openapi",
            "platform.apis.revisions",
            "platform.apis.types",
            "platform.apis.update",
            "platform.apis.validate",
            "platform.layout.base",
            "platform.layout.base_set",
            "platform.layout.inputs",
            "platform.layout.mine",
            "platform.layout.mine_set",
            "platform.layout.overlay",
            "platform.layout.overlay_delete",
            "platform.layout.overlay_put",
            "platform.layout.overlays",
            "platform.layout.resolved",
            "platform.plugins.delete",
            "platform.plugins.get",
            "platform.plugins.list",
            "platform.plugins.put",
            "platform.plugins.update",
            "platform.plugins.version_add",
            "platform.plugins.version_delete",
            "platform.settings.get",
            "platform.settings.list",
            "platform.settings.reset",
            "platform.settings.set",
        ];
        assert_eq!(ids, want);
        let schemas = doc["components"]["schemas"].as_object().unwrap();
        for name in [
            "ApiSpec",
            "Layout",
            "LayoutNode",
            "LayoutOp",
            "Overlay",
            "PluginSummary",
            "PluginInput",
            "Setting",
        ] {
            assert!(schemas.get(name).is_some_and(Value::is_object), "{name}");
        }
        let node = schemas["LayoutNode"].to_string();
        assert!(!node.contains("#/components/schemas/LayoutNode"), "{node}");
        let upload = &doc["paths"]["/api/v1/platform/plugins/{id}/versions"]["post"]["requestBody"]
            ["content"];
        assert_eq!(
            upload["multipart/form-data"]["schema"]["$ref"],
            "#/components/schemas/BundleUpload"
        );
        assert_eq!(
            schemas["BundleUpload"]["properties"]["bundle"]["format"],
            "binary"
        );
        assert!(upload["application/json"].is_object(), "{upload}");
    }
}
