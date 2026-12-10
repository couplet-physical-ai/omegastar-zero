//! Access: sign-in, sessions, API keys and role-based access control backed by Keycloak.

mod access;
mod auth;
mod bootstrap;
mod cache;
mod http;
pub mod kc;
#[cfg(test)]
mod live_tests;
mod modules;
mod notices;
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

pub use auth::{Me, authenticator, forget_user, me, membership};
pub use bootstrap::{GoogleSso, PUBLIC_URL_SETTING, bootstrap, configure_google, set_public_url};
pub use modules::{
    DEFAULT_ROLES, ModuleAccess, announce, register_module, unregister_module, withdraw,
};
pub use store::{KeyView, NewKey, create_api_key, create_session, revoke_keys};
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
        access::update_role,
        access::group_roles,
        access::set_group_roles,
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
                .route(
                    "/roles/{name}",
                    delete(access::delete_role).put(access::update_role),
                )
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
                    "/groups/{id}/roles",
                    get(access::group_roles).put(access::set_group_roles),
                )
                .route(
                    "/groups/{id}/members/{user_id}",
                    put(access::add_member).delete(access::remove_member),
                ),
        )
        .route("/kc", any(proxy::proxy))
        .route("/kc/{*rest}", any(proxy::proxy))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use utoipa::openapi::path::{Operation, Parameter};
    use utoipa::openapi::{OpenApi, RefOr};

    use super::spec;

    fn operations(doc: &OpenApi) -> Vec<(String, &Operation)> {
        doc.paths
            .paths
            .iter()
            .flat_map(|(path, item)| {
                [
                    ("GET", &item.get),
                    ("POST", &item.post),
                    ("PUT", &item.put),
                    ("DELETE", &item.delete),
                ]
                .into_iter()
                .filter_map(move |(method, op)| Some((format!("{method} {path}"), op.as_ref()?)))
            })
            .collect()
    }

    fn query_names(op: &Operation) -> Vec<String> {
        op.parameters
            .iter()
            .flatten()
            .filter_map(|p| match p {
                RefOr::T(Parameter { name, .. }) => Some(name.clone()),
                RefOr::Ref(_) => None,
            })
            .collect()
    }

    #[test]
    fn every_route_has_a_named_documented_operation() {
        let doc = (spec().openapi)();
        let mut found: Vec<(String, String)> = operations(&doc)
            .into_iter()
            .map(|(route, op)| {
                assert!(
                    op.summary.as_deref().is_some_and(|s| !s.is_empty()),
                    "{route}"
                );
                let id = op.operation_id.clone().unwrap();
                let tag = op.tags.as_ref().unwrap()[0].clone();
                assert!(id.starts_with(&format!("{tag}.")), "{id} is tagged {tag}");
                (id, route)
            })
            .collect();
        found.sort();
        let expected = [
            (
                "access.group_member_add",
                "PUT /api/v1/access/groups/{id}/members/{user_id}",
            ),
            (
                "access.group_member_remove",
                "DELETE /api/v1/access/groups/{id}/members/{user_id}",
            ),
            (
                "access.group_members",
                "GET /api/v1/access/groups/{id}/members",
            ),
            (
                "access.group_roles_get",
                "GET /api/v1/access/groups/{id}/roles",
            ),
            (
                "access.group_roles_set",
                "PUT /api/v1/access/groups/{id}/roles",
            ),
            ("access.groups_create", "POST /api/v1/access/groups"),
            ("access.groups_delete", "DELETE /api/v1/access/groups/{id}"),
            ("access.groups_list", "GET /api/v1/access/groups"),
            ("access.permissions", "GET /api/v1/access/permissions"),
            ("access.role_update", "PUT /api/v1/access/roles/{name}"),
            ("access.roles_create", "POST /api/v1/access/roles"),
            ("access.roles_delete", "DELETE /api/v1/access/roles/{name}"),
            ("access.roles_list", "GET /api/v1/access/roles"),
            ("access.user_roles", "GET /api/v1/access/users/{id}/roles"),
            (
                "access.user_roles_set",
                "PUT /api/v1/access/users/{id}/roles",
            ),
            ("access.users", "GET /api/v1/access/users"),
            ("auth.callback", "GET /api/auth/callback"),
            ("auth.google_start", "GET /api/auth/google/start"),
            ("auth.login", "POST /api/auth/login"),
            ("auth.logout", "POST /api/auth/logout"),
            ("auth.me", "GET /api/me"),
            ("auth.providers", "GET /api/auth/providers"),
            ("keys.create", "POST /api/keys"),
            ("keys.delete", "DELETE /api/keys/{id}"),
            ("keys.list", "GET /api/keys"),
        ];
        let expected: Vec<(String, String)> = expected
            .iter()
            .map(|(a, b)| ((*a).to_owned(), (*b).to_owned()))
            .collect();
        assert_eq!(found, expected);
    }

    #[test]
    fn query_and_path_parameters_are_documented() {
        let doc = (spec().openapi)();
        let ops = operations(&doc);
        let names = |route: &str| {
            let (_, op) = ops.iter().find(|(r, _)| r == route).unwrap();
            query_names(op)
        };
        assert_eq!(
            names("GET /api/v1/access/users"),
            ["search", "first", "max"]
        );
        assert_eq!(names("GET /api/auth/callback"), ["code", "state", "error"]);
        assert_eq!(
            names("DELETE /api/v1/access/groups/{id}/members/{user_id}"),
            ["id", "user_id"]
        );
        let schemas = &doc.components.as_ref().unwrap().schemas;
        for schema in [
            "Me",
            "KeyView",
            "RoleView",
            "KcGroup",
            "UserView",
            "Login",
            "RolePatch",
            "GroupRoles",
        ] {
            assert!(schemas.contains_key(schema), "{schema}");
        }
    }
}
