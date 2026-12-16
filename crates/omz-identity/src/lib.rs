//! Access: sign-in, sessions, API keys and role-based access control backed by Keycloak.

mod access;
mod auth;
mod bootstrap;
mod cache;
mod credentials;
mod flows;
mod http;
pub mod kc;
#[cfg(test)]
mod live_passkey_tests;
#[cfg(test)]
mod live_tests;
mod modules;
mod notices;
#[cfg(test)]
mod pg_passkey_tests;
#[cfg(test)]
mod pg_tests;
mod proxy;
mod security;
mod store;
#[cfg(test)]
mod testing;
mod token;

use axum::Router;
use axum::routing::{any, delete, get, patch, post, put};
use omz_core::{AppState, ModuleSpec};
use sqlx::migrate::Migrator;
use utoipa::OpenApi;

pub use auth::{Me, authenticator, forget_user, me, membership};
pub use bootstrap::{
    GoogleSso, PUBLIC_URL_SETTING, bootstrap, configure_google, reconfigure, set_public_url,
};
pub use credentials::check_new_password;
pub use flows::{LoginAnswer, public_origin, sign_in};
pub use modules::{
    DEFAULT_ROLES, ModuleAccess, announce, register_module, unregister_module, withdraw,
};
pub use store::{KeyView, NewKey, create_api_key, create_session, revoke_keys};
pub use token::{
    SESSION_COOKIE, hash as token_hash, invite_password, random_token, same_secret, session_cookie,
};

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
        flows::passkey_start,
        flows::handoff_create,
        flows::handoff_open,
        flows::handoff_claim,
        flows::passkey_register,
        security::get_security,
        security::list_passkeys,
        security::rename_passkey,
        security::delete_passkey,
        security::set_password,
        security::remove_password,
        security::user_security,
        security::reset_password,
        security::clear_passkeys,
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
        (name = "me", description = "Your own passkeys and password"),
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
        .route("/api/auth/passkey/start", get(flows::passkey_start))
        .route("/api/auth/handoff", post(flows::handoff_create))
        .route("/api/auth/handoff/{id}/open", get(flows::handoff_open))
        .route("/api/auth/handoff/{id}/claim", post(flows::handoff_claim))
        .route("/api/me", get(http::get_me))
        .route("/api/me/security", get(security::get_security))
        .route("/api/me/passkeys", get(security::list_passkeys))
        .route("/api/me/passkeys/register", post(flows::passkey_register))
        .route(
            "/api/me/passkeys/{id}",
            patch(security::rename_passkey).delete(security::delete_passkey),
        )
        .route(
            "/api/me/password",
            post(security::set_password).delete(security::remove_password),
        )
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
                .route("/users/{id}/security", get(security::user_security))
                .route("/users/{id}/password", post(security::reset_password))
                .route("/users/{id}/passkeys", delete(security::clear_passkeys))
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
                    ("PATCH", &item.patch),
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
    #[expect(clippy::too_many_lines, reason = "one table of every operation")]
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
            (
                "access.user_passkeys_clear",
                "DELETE /api/v1/access/users/{id}/passkeys",
            ),
            (
                "access.user_password_reset",
                "POST /api/v1/access/users/{id}/password",
            ),
            ("access.user_roles", "GET /api/v1/access/users/{id}/roles"),
            (
                "access.user_roles_set",
                "PUT /api/v1/access/users/{id}/roles",
            ),
            (
                "access.user_security",
                "GET /api/v1/access/users/{id}/security",
            ),
            ("access.users", "GET /api/v1/access/users"),
            ("auth.callback", "GET /api/auth/callback"),
            ("auth.google_start", "GET /api/auth/google/start"),
            ("auth.handoff_claim", "POST /api/auth/handoff/{id}/claim"),
            ("auth.handoff_create", "POST /api/auth/handoff"),
            ("auth.handoff_open", "GET /api/auth/handoff/{id}/open"),
            ("auth.login", "POST /api/auth/login"),
            ("auth.logout", "POST /api/auth/logout"),
            ("auth.me", "GET /api/me"),
            ("auth.passkey_start", "GET /api/auth/passkey/start"),
            ("auth.providers", "GET /api/auth/providers"),
            ("keys.create", "POST /api/keys"),
            ("keys.delete", "DELETE /api/keys/{id}"),
            ("keys.list", "GET /api/keys"),
            ("me.passkey_delete", "DELETE /api/me/passkeys/{id}"),
            ("me.passkey_register", "POST /api/me/passkeys/register"),
            ("me.passkey_rename", "PATCH /api/me/passkeys/{id}"),
            ("me.passkeys_list", "GET /api/me/passkeys"),
            ("me.password_remove", "DELETE /api/me/password"),
            ("me.password_set", "POST /api/me/password"),
            ("me.security", "GET /api/me/security"),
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
        assert_eq!(
            names("GET /api/auth/callback"),
            ["code", "state", "error", "kc_action_status"]
        );
        assert_eq!(
            names("DELETE /api/v1/access/groups/{id}/members/{user_id}"),
            ["id", "user_id"]
        );
        let (_, list) = ops
            .iter()
            .find(|(route, _)| route == "GET /api/me/passkeys")
            .unwrap();
        let page = serde_json::to_value(&list.parameters).unwrap();
        let page: Vec<(&str, &str, bool)> = page
            .as_array()
            .unwrap()
            .iter()
            .map(|p| {
                (
                    p["name"].as_str().unwrap(),
                    p["in"].as_str().unwrap(),
                    p["required"].as_bool().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            page,
            [("limit", "query", false), ("cursor", "query", false)]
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
