//! Connections: a service catalogue with approval-based grants and a credential-injecting proxy.

mod access;
mod api;
mod crypto;
mod errors;
mod notices;
mod proxy;
mod rows;
mod types;
mod validation;

use axum::Router;
use omz_core::{AppState, ModuleSpec};
use sqlx::migrate::Migrator;
use utoipa::OpenApi as OpenApiTrait;
use utoipa::openapi::OpenApi;

static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        api::list_connections,
        api::get_connection,
        api::create_connection,
        api::update_connection,
        api::delete_connection,
        api::set_secret,
        api::list_approvers,
        api::set_approvers,
        api::create_request,
        api::list_requests,
        api::approve_request,
        api::deny_request,
        api::withdraw_request,
        api::list_grants,
        api::create_grant,
        api::revoke_grant,
        api::my_access,
        api::call_log,
        proxy::proxy_root,
        proxy::proxy_path,
        proxy::proxy_tool
    ),
    components(schemas(
        api::SecretResult,
        types::AccessGrant,
        types::AccessLevel,
        types::AccessRequest,
        types::ApprovalInput,
        types::Approver,
        types::ApproverPage,
        types::ApproverSet,
        types::AuthKind,
        types::CallEntry,
        types::CallPage,
        types::ConnectionCatalog,
        types::ConnectionInput,
        types::ConnectionSummary,
        types::GrantInput,
        types::GrantPage,
        types::MyAccess,
        types::MyAccessPage,
        types::ProxyCallInput,
        types::RequestFilter,
        types::RequestInput,
        types::RequestPage,
        types::SecretInput,
        types::TargetKind
    )),
    tags((name = "connections", description = "Service access catalogue and proxy"))
)]
struct ConnectionsApi;

fn openapi() -> OpenApi {
    ConnectionsApi::openapi()
}

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "connections",
        name: "Connections",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes,
        openapi,
    }
}

fn routes(state: AppState) -> Router {
    api::routes(state)
}

#[cfg(test)]
mod tests;
