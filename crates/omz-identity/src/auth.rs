use std::sync::LazyLock;
use std::time::{Duration, Instant};

use axum::http::HeaderMap;
use omz_core::actor::{ADMIN, Membership, MembershipFuture, MembershipLookup};
use omz_core::auth::setup_actor;
use omz_core::{Actor, AppState, AuthFuture, Authenticator, Error, Result};
use serde::Serialize;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::cache::TtlMap;
use crate::kc::Keycloak;
use crate::modules::added_catalog;
use crate::store::{session_user, use_key};
use crate::token::{Credential, Source, credential};

const USER_TTL: Duration = Duration::from_secs(60);
/// Permission levels every module has, from weakest to strongest.
pub(crate) const LEVELS: [&str; 3] = ["read", "write", "admin"];
const PHOTO_ATTRIBUTE: &str = "photo_version";

pub(crate) static USERS: LazyLock<TtlMap<UserInfo>> = LazyLock::new(TtlMap::new);
/// Group paths per user id, kept as long as [`USERS`] entries.
static GROUPS: LazyLock<TtlMap<Vec<String>>> = LazyLock::new(TtlMap::new);

/// What the server keeps of a Keycloak user for a minute, so requests do not each ask Keycloak.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UserInfo {
    pub(crate) email: String,
    pub(crate) name: String,
    pub(crate) enabled: bool,
    pub(crate) roles: Vec<String>,
    pub(crate) photo: bool,
}

/// The signed-in person, as `GET /api/me` returns it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Me {
    pub id: Uuid,
    pub email: String,
    pub name: String,
    pub roles: Vec<String>,
    pub permissions: Vec<String>,
    pub photo_url: Option<String>,
}

/// Resolves the [`Actor`] from a session (cookie `omz_session` or `Bearer omz_s_…`),
/// an API key (`Bearer omz_k_…`) or the setup token (`Setup …`, only before setup completes).
pub fn authenticator() -> Authenticator {
    authenticate
}

fn authenticate<'a>(state: &'a AppState, headers: &'a HeaderMap) -> AuthFuture<'a> {
    Box::pin(resolve(state, headers))
}

async fn resolve(state: &AppState, headers: &HeaderMap) -> Result<Actor> {
    match credential(headers) {
        Credential::None => Ok(Actor::Anonymous),
        Credential::Setup => setup_actor(state, headers),
        Credential::ApiKey(token) => key_actor(state, token).await?.ok_or(Error::Unauthorized),
        Credential::Session { token, source } => match (session_actor(state, token).await?, source)
        {
            (Some(actor), Source::Header | Source::Cookie) => Ok(actor),
            (None, Source::Cookie) => Ok(Actor::Anonymous),
            (None, Source::Header) => Err(Error::Unauthorized),
        },
    }
}

async fn session_actor(state: &AppState, token: &str) -> Result<Option<Actor>> {
    let Ok(db) = state.db() else {
        return Ok(None);
    };
    let Some(id) = session_user(db.pool(), token).await? else {
        return Ok(None);
    };
    Ok(live_user(state, id).await?.map(|info| Actor::User {
        id,
        email: info.email,
        roles: info.roles,
    }))
}

async fn key_actor(state: &AppState, token: &str) -> Result<Option<Actor>> {
    let Some(key) = use_key(state.db()?.pool(), token).await? else {
        return Ok(None);
    };
    let Some(owner) = live_user(state, key.owner).await? else {
        return Ok(None);
    };
    let holder = Actor::User {
        id: key.owner,
        email: owner.email,
        roles: owner.roles,
    };
    Ok(Some(Actor::ApiKey {
        key_id: key.id,
        owner: key.owner,
        scopes: key.scopes.into_iter().filter(|s| holder.can(s)).collect(),
    }))
}

/// The user when it exists and may sign in.
async fn live_user(state: &AppState, id: Uuid) -> Result<Option<UserInfo>> {
    match user_info(state, id).await {
        Ok(info) if info.enabled => Ok(Some(info)),
        Ok(_) | Err(Error::NotFound { .. }) => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) async fn user_info(state: &AppState, id: Uuid) -> Result<UserInfo> {
    let key = id.to_string();
    if let Some(info) = USERS.get(&key, Instant::now()) {
        return Ok(info);
    }
    let kc = Keycloak::new(state).await?;
    let user = kc.get_user(id).await?;
    let info = UserInfo {
        name: user.display_name(),
        enabled: user.enabled,
        roles: actor_roles(kc.effective_roles(id).await?),
        photo: user.attributes.contains_key(PHOTO_ATTRIBUTE),
        email: user.email,
    };
    USERS.put_for(key, info.clone(), USER_TTL);
    Ok(info)
}

/// Drops the cached user `id` (roles, groups, name, photo) after it changes, so `/api/me` shows the change at once.
pub fn forget_user(id: Uuid) {
    USERS.remove(&id.to_string());
    GROUPS.remove(&id.to_string());
}

/// Drops every cached user, after a change that can reach many, such as a role's permissions.
pub(crate) fn forget_users() {
    USERS.clear();
    GROUPS.clear();
}

/// The lookup the server installs with [`AppState::set_membership`].
/// It gives a person's email and Keycloak group paths, each cached for a minute.
pub fn membership() -> MembershipLookup {
    lookup
}

fn lookup(state: &AppState, person: Uuid) -> MembershipFuture<'_> {
    Box::pin(membership_of(state, person))
}

async fn membership_of(state: &AppState, person: Uuid) -> Result<Membership> {
    let email = user_info(state, person).await?.email;
    let key = person.to_string();
    if let Some(groups) = GROUPS.get(&key, Instant::now()) {
        return Ok(Membership { email, groups });
    }
    let groups: Vec<String> = Keycloak::new(state)
        .await?
        .user_groups(person)
        .await?
        .into_iter()
        .map(|group| group.path)
        .collect();
    GROUPS.put_for(key, groups.clone(), USER_TTL);
    Ok(Membership { email, groups })
}

/// Realm roles as actor roles: Keycloak's own bookkeeping roles dropped, sorted, no duplicates.
pub(crate) fn actor_roles(realm_roles: Vec<String>) -> Vec<String> {
    let mut roles: Vec<String> = realm_roles
        .into_iter()
        .filter(|role| !is_internal(role))
        .collect();
    roles.sort();
    roles.dedup();
    roles
}

/// Roles Keycloak creates in every realm, which mean nothing to the server.
pub(crate) fn is_internal(role: &str) -> bool {
    role.starts_with("default-roles-") || role == "offline_access" || role == "uma_authorization"
}

/// Every `<module>:<level>` permission of the server's modules, then those of modules added at runtime.
pub(crate) fn catalog(state: &AppState) -> Vec<String> {
    let mut all = catalog_of(state.modules().iter().map(|module| module.spec().id));
    for permission in added_catalog() {
        if !all.contains(&permission) {
            all.push(permission);
        }
    }
    all
}

pub(crate) fn catalog_of<'a>(ids: impl Iterator<Item = &'a str>) -> Vec<String> {
    ids.flat_map(|id| LEVELS.iter().map(move |level| format!("{id}:{level}")))
        .collect()
}

/// The catalog permissions `roles` hold: all of them for admins.
pub(crate) fn permissions(roles: &[String], catalog: &[String]) -> Vec<String> {
    let admin = roles.iter().any(|role| role == ADMIN);
    catalog
        .iter()
        .filter(|permission| admin || roles.contains(permission))
        .cloned()
        .collect()
}

/// The person behind `actor` with their roles (an API key's scopes) and catalog permissions.
pub async fn me(state: &AppState, actor: &Actor) -> Result<Me> {
    let (id, roles) = match actor {
        Actor::User { id, roles, .. } => (*id, roles),
        Actor::ApiKey { owner, scopes, .. } => (*owner, scopes),
        Actor::Anonymous | Actor::Setup | Actor::LocalRoot => return Err(Error::Unauthorized),
    };
    let info = user_info(state, id).await?;
    Ok(Me {
        id,
        email: info.email,
        name: info.name,
        roles: roles.clone(),
        permissions: permissions(roles, &catalog(state)),
        photo_url: info.photo.then(|| format!("/api/v1/people/{id}/photo")),
    })
}

#[cfg(test)]
mod tests {
    use axum::http::header::AUTHORIZATION;
    use axum::http::{HeaderMap, HeaderValue};
    use omz_core::{Actor, AppState, Config};

    use std::collections::BTreeMap;

    use axum::Router;
    use omz_core::ModuleSpec;
    use utoipa::openapi::OpenApi;

    use super::{actor_roles, authenticator, catalog, catalog_of, permissions};
    use crate::modules::{ModuleAccess, announce, withdraw};

    fn people_spec() -> ModuleSpec {
        ModuleSpec {
            id: "people",
            name: "People",
            default_enabled: true,
            migrator: None,
            routes: |_state| Router::new(),
            openapi: OpenApi::default,
        }
    }

    #[tokio::test]
    async fn bearer_tokens_of_other_systems_are_anonymous() {
        let state = AppState::new(Config::default(), Vec::new(), authenticator()).unwrap();
        for value in [
            "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig",
            "Bearer vault-or-keycloak-token",
            "Basic eDp5",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(AUTHORIZATION, HeaderValue::from_static(value));
            assert_eq!(
                authenticator()(&state, &headers).await.unwrap(),
                Actor::Anonymous,
                "{value}"
            );
        }
    }

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn realm_roles_map_to_actor_roles() {
        let realm = strings(&[
            "people:read",
            "member",
            "default-roles-omz",
            "offline_access",
            "uma_authorization",
            "member",
            "auditor",
        ]);
        assert_eq!(
            actor_roles(realm),
            strings(&["auditor", "member", "people:read"])
        );
    }

    #[test]
    fn added_modules_extend_the_catalog_once() {
        let state = AppState::new(Config::default(), vec![people_spec()], authenticator()).unwrap();
        announce(&ModuleAccess {
            id: "people".into(),
            permissions: BTreeMap::from([("people:export".into(), "Export".into())]),
            defaults: BTreeMap::new(),
        });
        let all = catalog(&state);
        withdraw("people");
        assert_eq!(
            all,
            strings(&[
                "people:read",
                "people:write",
                "people:admin",
                "people:export"
            ])
        );
        assert_eq!(
            catalog(&state),
            strings(&["people:read", "people:write", "people:admin"])
        );
    }

    #[test]
    fn catalog_has_three_levels_per_module() {
        assert_eq!(
            catalog_of(["people", "chat"].into_iter()),
            strings(&[
                "people:read",
                "people:write",
                "people:admin",
                "chat:read",
                "chat:write",
                "chat:admin"
            ])
        );
    }

    #[test]
    fn admins_hold_the_whole_catalog_and_others_their_roles() {
        let catalog = catalog_of(["people", "chat"].into_iter());
        assert_eq!(permissions(&strings(&["admin"]), &catalog), catalog);
        assert_eq!(
            permissions(
                &strings(&["member", "chat:write", "chat:read", "x:read"]),
                &catalog
            ),
            strings(&["chat:read", "chat:write"])
        );
        assert_eq!(permissions(&[], &catalog), Vec::<String>::new());
    }
}
