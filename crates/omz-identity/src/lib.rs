//! Access: sign-in, sessions, API keys and role-based access control backed by Keycloak.

mod access;
mod auth;
mod bootstrap;
mod cache;
mod http;
pub mod kc;
#[cfg(test)]
mod live_tests;
#[cfg(test)]
mod pg_tests;
mod proxy;
mod store;
#[cfg(test)]
mod testing;
mod token;

use axum::Router;
use axum::routing::{any, delete, get, post, put};
use omz_core::{AppState, ModuleSpec};
use sqlx::migrate::Migrator;
use utoipa::OpenApi;

pub use auth::{Me, authenticator};
pub use bootstrap::{GoogleSso, PUBLIC_URL_SETTING, bootstrap, configure_google, set_public_url};
pub use store::{KeyView, NewKey, create_api_key, create_session};
pub use token::{SESSION_COOKIE, session_cookie};

/// Migrations of this crate, versions 3000 to 3999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

#[derive(OpenApi)]
#[openapi(
    paths(
        http::login,
        http::logout,
        http::get_me,
        http::providers,
        http::google_start,
        http::callback,
        http::keys,
        http::create_key,
        http::delete_key,
        access::list_permissions,
        access::list_roles,
        access::create_role,
        access::delete_role,
        access::user_roles,
        access::set_user_roles,
        access::list_users,
        access::list_groups,
        access::create_group,
        access::delete_group,
        access::group_members,
        access::add_member,
        access::remove_member,
    ),
    tags(
        (name = "auth", description = "Sign-in and sessions"),
        (name = "keys", description = "Personal API keys"),
        (name = "access", description = "Roles, permissions and groups"),
    )
)]
struct ApiDoc;

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "access",
        name: "Access",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes,
        openapi: ApiDoc::openapi,
    }
}

fn routes(state: AppState) -> Router {
    const ACCESS: &str = "/api/v1/access";
    Router::new()
        .route("/api/auth/login", post(http::login))
        .route("/api/auth/logout", post(http::logout))
        .route("/api/auth/providers", get(http::providers))
        .route("/api/auth/google/start", get(http::google_start))
        .route("/api/auth/callback", get(http::callback))
        .route("/api/me", get(http::get_me))
        .route("/api/keys", get(http::keys).post(http::create_key))
        .route("/api/keys/{id}", delete(http::delete_key))
        .nest(
            ACCESS,
            Router::new()
                .route("/permissions", get(access::list_permissions))
                .route("/roles", get(access::list_roles).post(access::create_role))
                .route("/roles/{name}", delete(access::delete_role))
                .route("/users", get(access::list_users))
                .route(
                    "/users/{id}/roles",
                    get(access::user_roles).put(access::set_user_roles),
                )
                .route(
                    "/groups",
                    get(access::list_groups).post(access::create_group),
                )
                .route("/groups/{id}", delete(access::delete_group))
                .route("/groups/{id}/members", get(access::group_members))
                .route(
                    "/groups/{id}/members/{user_id}",
                    put(access::add_member).delete(access::remove_member),
                ),
        )
        .route("/kc", any(proxy::proxy))
        .route("/kc/{*rest}", any(proxy::proxy))
        .with_state(state)
}
