use std::collections::BTreeSet;

use axum::Json;
use axum::extract::{Path, Query as QueryParams, State};
use axum::http::{Method, StatusCode};
use omz_core::{Actor, AppState, Error, Result, audit};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::{
    LEVELS, actor_roles, catalog, forget_user, forget_users, is_internal, permissions,
};
use crate::bootstrap::{BUILTIN_ROLES, CUSTOM_ATTRIBUTE};
use crate::http::Items;
use crate::kc::{KcGroup, KcUser, Keycloak};
use crate::modules::description;
use crate::notices;

const READ: &str = "access:read";
const ADMIN: &str = "access:admin";
/// Group names are directory data: whoever reads People may list them, e.g. to pick approvers.
const PEOPLE_READ: &str = "people:read";
const MEMBER: &str = "member";
const DEFAULT_PAGE: u32 = 50;
const MAX_PAGE: u32 = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct PermissionView {
    /// `<module>:<level>`, such as `people:write`.
    id: String,
    module: String,
    level: String,
    /// What a module's own permission allows; empty for the levels.
    #[serde(skip_serializing_if = "String::is_empty")]
    description: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RoleKind {
    /// `admin`, `member` or `guest`.
    Builtin,
    /// One `<module>:<level>` permission.
    Permission,
    /// A named set of permissions made by an admin.
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct RoleView {
    name: String,
    description: String,
    kind: RoleKind,
    /// Every permission the role grants, implied levels included.
    permissions: Vec<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct NewRole {
    name: String,
    #[serde(default)]
    description: String,
    permissions: Vec<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct RolePatch {
    /// New description; unchanged when absent.
    description: Option<String>,
    /// The permissions the role grants from now on.
    permissions: Vec<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct GroupRoles {
    /// Roles the group grants its members.
    roles: Vec<String>,
    /// Every permission those roles grant.
    permissions: Vec<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct UserRoles {
    /// Roles granted to the user directly.
    roles: Vec<String>,
    /// Every permission those roles grant.
    permissions: Vec<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct SetRoles {
    roles: Vec<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub(crate) struct NewGroup {
    name: String,
    parent_id: Option<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct UserView {
    id: Uuid,
    email: String,
    name: String,
    enabled: bool,
}

impl From<KcUser> for UserView {
    fn from(user: KcUser) -> Self {
        Self {
            name: user.display_name(),
            id: user.id,
            email: user.email,
            enabled: user.enabled,
        }
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct UserQuery {
    /// Matches email, name or username.
    search: Option<String>,
    first: Option<u32>,
    /// Page size, 50 by default and 200 at most.
    max: Option<u32>,
}

#[utoipa::path(
    get, path = "/api/v1/access/permissions", operation_id = "access.permissions", tag = "access",
    summary = "List every module permission",
    responses((status = 200, body = Items<PermissionView>))
)]
pub(crate) async fn list_permissions(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Items<PermissionView>>> {
    actor.require(READ)?;
    Ok(Items::all(
        catalog(&state)
            .into_iter()
            .filter_map(|id| {
                let (module, level) = id.split_once(':')?;
                Some(PermissionView {
                    module: module.to_owned(),
                    level: level.to_owned(),
                    description: description(&id).unwrap_or_default(),
                    id: id.clone(),
                })
            })
            .collect(),
    ))
}

#[utoipa::path(
    get, path = "/api/v1/access/roles", operation_id = "access.roles_list", tag = "access",
    summary = "List roles with the permissions they grant",
    responses((status = 200, body = Items<RoleView>))
)]
pub(crate) async fn list_roles(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Items<RoleView>>> {
    actor.require(READ)?;
    let kc = Keycloak::new(&state).await?;
    let catalog = catalog(&state);
    let mut url = kc.url(&["roles"])?;
    url.query_pairs_mut()
        .append_pair("briefRepresentation", "false")
        .append_pair("max", "10000");
    let reps: Vec<Value> = kc.get_json(url, "role").await?;
    let mut roles = Vec::new();
    for rep in reps {
        let Some(name) = rep.get("name").and_then(Value::as_str) else {
            continue;
        };
        let kind = role_kind(name, &catalog);
        if let Some(kind) = kind {
            roles.push(role_view(&kc, &rep, name, kind, &catalog).await?);
        }
    }
    roles.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(Items::all(roles))
}

async fn role_view(
    kc: &Keycloak,
    rep: &Value,
    name: &str,
    kind: RoleKind,
    catalog: &[String],
) -> Result<RoleView> {
    let granted = match kind {
        RoleKind::Permission => vec![name.to_owned()],
        RoleKind::Builtin | RoleKind::Custom => {
            let url = kc.url(&["roles", name, "composites"])?;
            let composites: Vec<Value> = kc.get_json(url, "role").await?;
            composites
                .iter()
                .filter_map(|c| c.get("name")?.as_str().map(str::to_owned))
                .collect()
        }
    };
    Ok(RoleView {
        name: name.to_owned(),
        description: rep
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        kind,
        permissions: implied(&granted, catalog),
    })
}

/// What the Access API shows a realm role as; `None` hides Keycloak's own roles.
pub(crate) fn role_kind(name: &str, catalog: &[String]) -> Option<RoleKind> {
    if is_internal(name) {
        None
    } else if BUILTIN_ROLES.contains(&name) {
        Some(RoleKind::Builtin)
    } else if catalog.iter().any(|p| p == name) {
        Some(RoleKind::Permission)
    } else {
        Some(RoleKind::Custom)
    }
}

/// Catalog permissions `granted` implies: each one itself, and a module's `admin` includes its own
/// permissions (such as `procure:approve`) and `write`, which includes `read`.
pub(crate) fn implied(granted: &[String], catalog: &[String]) -> Vec<String> {
    let rank = |level: &str| LEVELS.iter().position(|l| *l == level);
    catalog
        .iter()
        .filter(|permission| {
            let Some((module, level)) = permission.split_once(':') else {
                return false;
            };
            granted.iter().any(|g| {
                g == *permission
                    || g.split_once(':').is_some_and(|(m, l)| {
                        m == module
                            && match rank(level) {
                                Some(need) => rank(l).is_some_and(|have| have >= need),
                                None => l == "admin",
                            }
                    })
            })
        })
        .cloned()
        .collect()
}

#[utoipa::path(
    post, path = "/api/v1/access/roles", operation_id = "access.roles_create", tag = "access",
    summary = "Create a custom role from permissions",
    request_body = NewRole,
    responses((status = 201, body = RoleView), (status = 409, description = "The role exists"))
)]
pub(crate) async fn create_role(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<NewRole>,
) -> Result<(StatusCode, Json<RoleView>)> {
    actor.require(ADMIN)?;
    let catalog = catalog(&state);
    check_role(&body.name, &body.permissions, &catalog)?;
    let kc = Keycloak::new(&state).await?;
    let rep = json!({
        "name": body.name,
        "description": body.description,
        "attributes": {CUSTOM_ATTRIBUTE: ["true"]},
    });
    kc.send(
        kc.request(Method::POST, kc.url(&["roles"])?).json(&rep),
        "role",
    )
    .await?;
    change_composites(&kc, &body.name, &body.permissions, Method::POST).await?;
    record(
        &state,
        &actor,
        "access.role.create",
        &body.name,
        json!({"permissions": body.permissions}),
    )
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(RoleView {
            permissions: implied(&body.permissions, &catalog),
            name: body.name,
            description: body.description,
            kind: RoleKind::Custom,
        }),
    ))
}

/// A custom role name is lowercase letters, digits, `-`, `_` and `.`, and is not a role the server keeps.
pub(crate) fn check_role(name: &str, granted: &[String], catalog: &[String]) -> Result<()> {
    let well_formed = (1..=63).contains(&name.len())
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_' | '.'));
    if !well_formed {
        return Err(Error::field(
            "invalid_role_name",
            "name",
            "Use 1 to 63 lowercase letters, digits, -, _ or .",
        ));
    }
    if role_kind(name, catalog) != Some(RoleKind::Custom) {
        return Err(Error::field(
            "invalid_role_name",
            "name",
            format!("{name} is a built-in role or permission"),
        ));
    }
    check_permissions(granted, catalog)
}

fn check_permissions(granted: &[String], catalog: &[String]) -> Result<()> {
    if let Some(unknown) = granted.iter().find(|p| !catalog.contains(p)) {
        return Err(Error::field(
            "unknown_permission",
            "permissions",
            format!("{unknown} is not a permission"),
        ));
    }
    Ok(())
}

/// Keycloak's own roles cannot be granted through the Access API.
fn check_grantable(roles: &[String]) -> Result<()> {
    if let Some(internal) = roles.iter().find(|r| is_internal(r)) {
        return Err(Error::field(
            "invalid_role",
            "roles",
            format!("{internal} cannot be granted"),
        ));
    }
    Ok(())
}

/// Adds (`POST`) or removes (`DELETE`) permission roles in the composite role `role`.
async fn change_composites(
    kc: &Keycloak,
    role: &str,
    names: &[String],
    change: Method,
) -> Result<()> {
    if names.is_empty() {
        return Ok(());
    }
    let reps = kc.role_reps(names).await?;
    let url = kc.url(&["roles", role, "composites"])?;
    kc.send(kc.request(change, url).json(&reps), "role").await?;
    Ok(())
}

#[utoipa::path(
    put, path = "/api/v1/access/roles/{name}", operation_id = "access.role_update", tag = "access",
    summary = "Change the permissions and description of a custom role",
    params(("name" = String, Path, description = "Role name")),
    request_body = RolePatch,
    responses((status = 200, body = RoleView), (status = 409, description = "Not a custom role"))
)]
pub(crate) async fn update_role(
    State(state): State<AppState>,
    actor: Actor,
    Path(name): Path<String>,
    Json(body): Json<RolePatch>,
) -> Result<Json<RoleView>> {
    actor.require(ADMIN)?;
    let catalog = catalog(&state);
    if role_kind(&name, &catalog) != Some(RoleKind::Custom) {
        return Err(Error::Conflict {
            code: "builtin_role",
            message: format!("{name} is not a custom role"),
        });
    }
    check_permissions(&body.permissions, &catalog)?;
    let kc = Keycloak::new(&state).await?;
    let role_url = kc.url(&["roles", &name])?;
    let mut rep: Map<String, Value> = kc.get_json(role_url.clone(), "role").await?;
    if let Some(description) = &body.description {
        rep.insert("description".to_owned(), json!(description));
        kc.send(kc.request(Method::PUT, role_url).json(&rep), "role")
            .await?;
    }
    let composites: Vec<Value> = kc
        .get_json(kc.url(&["roles", &name, "composites"])?, "role")
        .await?;
    let current: Vec<String> = composites.iter().filter_map(name_of).collect();
    let (add, remove) = differences(&current, &body.permissions);
    change_composites(&kc, &name, &add, Method::POST).await?;
    change_composites(&kc, &name, &remove, Method::DELETE).await?;
    forget_users();
    record(
        &state,
        &actor,
        "access.role.update",
        &name,
        json!({"added": add, "removed": remove}),
    )
    .await?;
    Ok(Json(RoleView {
        description: rep
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        permissions: implied(&body.permissions, &catalog),
        name,
        kind: RoleKind::Custom,
    }))
}

fn name_of(rep: &Value) -> Option<String> {
    rep.get("name")?.as_str().map(str::to_owned)
}

/// What to add and what to remove to go from `current` to `wanted`, each sorted.
pub(crate) fn differences(current: &[String], wanted: &[String]) -> (Vec<String>, Vec<String>) {
    let current: BTreeSet<&String> = current.iter().collect();
    let wanted: BTreeSet<&String> = wanted.iter().collect();
    (
        wanted.difference(&current).map(|r| (*r).clone()).collect(),
        current.difference(&wanted).map(|r| (*r).clone()).collect(),
    )
}

#[utoipa::path(
    delete, path = "/api/v1/access/roles/{name}", operation_id = "access.roles_delete", tag = "access",
    summary = "Delete a custom role",
    params(("name" = String, Path, description = "Role name")),
    responses((status = 204, description = "Deleted"))
)]
pub(crate) async fn delete_role(
    State(state): State<AppState>,
    actor: Actor,
    Path(name): Path<String>,
) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    if role_kind(&name, &catalog(&state)) != Some(RoleKind::Custom) {
        return Err(Error::BadRequest {
            code: "builtin_role",
            message: format!("{name} is not a custom role"),
        });
    }
    let kc = Keycloak::new(&state).await?;
    kc.send(
        kc.request(Method::DELETE, kc.url(&["roles", &name])?),
        "role",
    )
    .await?;
    record(&state, &actor, "access.role.delete", &name, json!({})).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    get, path = "/api/v1/access/users/{id}/roles", operation_id = "access.user_roles", tag = "access",
    summary = "A user's roles and effective permissions",
    params(("id" = Uuid, Path, description = "User id")),
    responses((status = 200, body = UserRoles))
)]
pub(crate) async fn user_roles(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<UserRoles>> {
    actor.require(READ)?;
    let kc = Keycloak::new(&state).await?;
    Ok(Json(roles_of(&state, &kc, id).await?))
}

async fn roles_of(state: &AppState, kc: &Keycloak, id: Uuid) -> Result<UserRoles> {
    let roles = direct_roles(kc.user_roles(id).await?);
    let effective = actor_roles(kc.effective_roles(id).await?);
    Ok(UserRoles {
        roles,
        permissions: permissions(&effective, &catalog(state)),
    })
}

#[utoipa::path(
    put, path = "/api/v1/access/users/{id}/roles", operation_id = "access.user_roles_set", tag = "access",
    summary = "Replace a user's roles",
    params(("id" = Uuid, Path, description = "User id")),
    request_body = SetRoles,
    responses((status = 200, body = UserRoles))
)]
pub(crate) async fn set_user_roles(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(body): Json<SetRoles>,
) -> Result<Json<UserRoles>> {
    actor.require(ADMIN)?;
    check_grantable(&body.roles)?;
    let kc = Keycloak::new(&state).await?;
    let default_role = format!("default-roles-{}", kc.realm());
    let current = kc.user_roles(id).await?;
    let (grant, revoke) = role_changes(&current, &body.roles, &default_role);
    kc.grant_roles(id, &grant).await?;
    kc.revoke_roles(id, &revoke).await?;
    forget_user(id);
    notices::roles_granted(&state, &actor, id, &grant).await;
    record(
        &state,
        &actor,
        "access.user_roles.set",
        &format!("user:{id}"),
        json!({"granted": grant, "revoked": revoke}),
    )
    .await?;
    Ok(Json(roles_of(&state, &kc, id).await?))
}

/// Directly granted roles as the Access API shows them: the realm's default role reads as `member`.
pub(crate) fn direct_roles(raw: Vec<String>) -> Vec<String> {
    actor_roles(
        raw.into_iter()
            .map(|role| {
                if role.starts_with("default-roles-") {
                    MEMBER.to_owned()
                } else {
                    role
                }
            })
            .collect(),
    )
}

/// The realm roles to grant and to revoke so the user holds exactly `wanted`.
/// `member` also keeps the realm's default role, which every new user starts with.
pub(crate) fn role_changes(
    current: &[String],
    wanted: &[String],
    default_role: &str,
) -> (Vec<String>, Vec<String>) {
    let current: Vec<String> = current
        .iter()
        .filter(|role| *role == default_role || !is_internal(role))
        .cloned()
        .collect();
    let mut wanted = wanted.to_vec();
    if wanted.iter().any(|role| role == MEMBER) {
        wanted.push(default_role.to_owned());
    }
    differences(&current, &wanted)
}

#[utoipa::path(
    get, path = "/api/v1/access/users", operation_id = "access.users", tag = "access",
    summary = "List users for pickers",
    params(
        ("search" = Option<String>, Query, description = "Matches email, name or username"),
        ("first" = Option<u32>, Query, description = "Offset of the first user"),
        ("max" = Option<u32>, Query, description = "Page size, 50 by default and 200 at most"),
    ),
    responses((status = 200, body = Items<UserView>))
)]
pub(crate) async fn list_users(
    State(state): State<AppState>,
    actor: Actor,
    QueryParams(query): QueryParams<UserQuery>,
) -> Result<Json<Items<UserView>>> {
    actor.require(READ)?;
    let kc = Keycloak::new(&state).await?;
    let max = query.max.map_or(DEFAULT_PAGE, |max| max.clamp(1, MAX_PAGE));
    let users = kc
        .list_users(query.search.as_deref(), query.first.unwrap_or(0), max)
        .await?;
    Ok(Items::all(users.into_iter().map(UserView::from).collect()))
}

#[utoipa::path(
    get, path = "/api/v1/access/groups", operation_id = "access.groups_list", tag = "access",
    summary = "List groups (teams and departments) by path; anyone who can read People may, to pick them",
    responses((status = 200, body = Items<KcGroup>))
)]
pub(crate) async fn list_groups(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Items<KcGroup>>> {
    if !actor.can(READ) {
        actor.require(PEOPLE_READ)?;
    }
    Ok(Items::all(
        Keycloak::new(&state).await?.list_groups().await?,
    ))
}

#[utoipa::path(
    post, path = "/api/v1/access/groups", operation_id = "access.groups_create", tag = "access",
    summary = "Create a group, at the top or under a parent",
    request_body = NewGroup,
    responses((status = 201, body = KcGroup))
)]
pub(crate) async fn create_group(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<NewGroup>,
) -> Result<(StatusCode, Json<KcGroup>)> {
    actor.require(ADMIN)?;
    let name = body.name.trim();
    if name.is_empty() {
        return Err(Error::field(
            "invalid_group_name",
            "name",
            "A name is required",
        ));
    }
    if name.contains('/') {
        return Err(Error::field(
            "invalid_group_name",
            "name",
            "A name cannot contain a slash",
        ));
    }
    let kc = Keycloak::new(&state).await?;
    let id = kc.create_group(name, body.parent_id).await?;
    let group = kc
        .list_groups()
        .await?
        .into_iter()
        .find(|group| group.id == id)
        .ok_or(Error::NotFound { what: "group" })?;
    record(
        &state,
        &actor,
        "access.group.create",
        &format!("group:{id}"),
        json!({"path": group.path}),
    )
    .await?;
    Ok((StatusCode::CREATED, Json(group)))
}

#[utoipa::path(
    delete, path = "/api/v1/access/groups/{id}", operation_id = "access.groups_delete", tag = "access",
    summary = "Delete a group and its subgroups",
    params(("id" = Uuid, Path, description = "Group id")),
    responses((status = 204, description = "Deleted"))
)]
pub(crate) async fn delete_group(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    Keycloak::new(&state).await?.delete_group(id).await?;
    record(
        &state,
        &actor,
        "access.group.delete",
        &format!("group:{id}"),
        json!({}),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    get, path = "/api/v1/access/groups/{id}/members", operation_id = "access.group_members", tag = "access",
    summary = "List the direct members of a group",
    params(("id" = Uuid, Path, description = "Group id")),
    responses((status = 200, body = Items<UserView>))
)]
pub(crate) async fn group_members(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<Items<UserView>>> {
    actor.require(READ)?;
    let members = Keycloak::new(&state).await?.group_members(id).await?;
    Ok(Items::all(
        members.into_iter().map(UserView::from).collect(),
    ))
}

#[utoipa::path(
    put, path = "/api/v1/access/groups/{id}/members/{user_id}", operation_id = "access.group_member_add",
    tag = "access", summary = "Add a user to a group",
    params(("id" = Uuid, Path, description = "Group id"), ("user_id" = Uuid, Path, description = "User id")),
    responses((status = 204, description = "Added"))
)]
pub(crate) async fn add_member(
    State(state): State<AppState>,
    actor: Actor,
    Path((id, user)): Path<(Uuid, Uuid)>,
) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    Keycloak::new(&state).await?.add_member(id, user).await?;
    forget_user(user);
    record(
        &state,
        &actor,
        "access.group.member_add",
        &format!("group:{id}"),
        json!({"user": user}),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    delete, path = "/api/v1/access/groups/{id}/members/{user_id}", operation_id = "access.group_member_remove",
    tag = "access", summary = "Remove a user from a group",
    params(("id" = Uuid, Path, description = "Group id"), ("user_id" = Uuid, Path, description = "User id")),
    responses((status = 204, description = "Removed"))
)]
pub(crate) async fn remove_member(
    State(state): State<AppState>,
    actor: Actor,
    Path((id, user)): Path<(Uuid, Uuid)>,
) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    Keycloak::new(&state).await?.remove_member(id, user).await?;
    forget_user(user);
    record(
        &state,
        &actor,
        "access.group.member_remove",
        &format!("group:{id}"),
        json!({"user": user}),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    get, path = "/api/v1/access/groups/{id}/roles", operation_id = "access.group_roles_get", tag = "access",
    summary = "Roles a group grants its members, with their permissions",
    params(("id" = Uuid, Path, description = "Group id")),
    responses((status = 200, body = GroupRoles))
)]
pub(crate) async fn group_roles(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<GroupRoles>> {
    actor.require(READ)?;
    let kc = Keycloak::new(&state).await?;
    Ok(Json(group_roles_of(&state, &kc, id).await?))
}

async fn group_roles_of(state: &AppState, kc: &Keycloak, id: Uuid) -> Result<GroupRoles> {
    let effective = actor_roles(kc.group_effective_roles(id).await?);
    Ok(GroupRoles {
        roles: actor_roles(kc.group_roles(id).await?),
        permissions: permissions(&effective, &catalog(state)),
    })
}

#[utoipa::path(
    put, path = "/api/v1/access/groups/{id}/roles", operation_id = "access.group_roles_set", tag = "access",
    summary = "Replace the roles a group grants its members",
    params(("id" = Uuid, Path, description = "Group id")),
    request_body = SetRoles,
    responses((status = 200, body = GroupRoles))
)]
pub(crate) async fn set_group_roles(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(body): Json<SetRoles>,
) -> Result<Json<GroupRoles>> {
    actor.require(ADMIN)?;
    check_grantable(&body.roles)?;
    let kc = Keycloak::new(&state).await?;
    let current = actor_roles(kc.group_roles(id).await?);
    let (grant, revoke) = differences(&current, &body.roles);
    kc.grant_group_roles(id, &grant).await?;
    kc.revoke_group_roles(id, &revoke).await?;
    forget_users();
    record(
        &state,
        &actor,
        "access.group_roles.set",
        &format!("group:{id}"),
        json!({"granted": grant, "revoked": revoke}),
    )
    .await?;
    Ok(Json(group_roles_of(&state, &kc, id).await?))
}

async fn record(
    state: &AppState,
    actor: &Actor,
    action: &str,
    target: &str,
    data: Value,
) -> Result<()> {
    audit::record(state.db()?.pool(), actor, action, target, &data).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use omz_core::Error;

    use super::{
        RoleKind, check_role, differences, direct_roles, implied, role_changes, role_kind,
    };
    use crate::auth::catalog_of;

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn roles_are_builtin_permission_custom_or_hidden() {
        let catalog = catalog_of(["people"].into_iter());
        let cases = [
            ("admin", Some(RoleKind::Builtin)),
            ("guest", Some(RoleKind::Builtin)),
            ("people:write", Some(RoleKind::Permission)),
            ("auditor", Some(RoleKind::Custom)),
            ("chat:read", Some(RoleKind::Custom)),
            ("default-roles-omz", None),
            ("offline_access", None),
            ("uma_authorization", None),
        ];
        for (name, kind) in cases {
            assert_eq!(role_kind(name, &catalog), kind, "{name}");
        }
    }

    #[test]
    fn higher_levels_imply_lower_ones() {
        let catalog = catalog_of(["people", "chat", "docs"].into_iter());
        assert_eq!(
            implied(
                &strings(&["people:admin", "chat:write", "member", "x:admin"]),
                &catalog
            ),
            strings(&[
                "people:read",
                "people:write",
                "people:admin",
                "chat:read",
                "chat:write"
            ])
        );
        assert_eq!(
            implied(&strings(&["docs:read"]), &catalog),
            strings(&["docs:read"])
        );
        assert_eq!(
            implied(&strings(&["docs:bogus"]), &catalog),
            Vec::<String>::new()
        );
        assert_eq!(
            implied(&strings(&["docs:read"]), &strings(&["broken"])),
            Vec::<String>::new()
        );
    }

    #[test]
    fn module_permissions_stay_in_custom_roles() {
        let mut catalog = catalog_of(["procure", "people"].into_iter());
        catalog.extend(strings(&["procure:approve", "procure:buy"]));
        let cases = [
            (
                vec!["procure:approve", "people:read"],
                vec!["people:read", "procure:approve"],
            ),
            (vec!["procure:write"], vec!["procure:read", "procure:write"]),
            (
                vec!["procure:admin"],
                vec![
                    "procure:read",
                    "procure:write",
                    "procure:admin",
                    "procure:approve",
                    "procure:buy",
                ],
            ),
            (
                vec!["people:admin"],
                vec!["people:read", "people:write", "people:admin"],
            ),
        ];
        for (granted, expected) in cases {
            let mut got = implied(&strings(&granted), &catalog);
            let mut want = strings(&expected);
            got.sort();
            want.sort();
            assert_eq!(got, want, "{granted:?}");
        }
    }

    #[test]
    fn custom_roles_need_a_free_plain_name_and_known_permissions() {
        let catalog = catalog_of(["people"].into_iter());
        assert!(check_role("auditor.v2", &strings(&["people:read"]), &catalog).is_ok());
        assert!(check_role(&"a".repeat(63), &[], &catalog).is_ok());
        for name in [
            "",
            "Auditor",
            "a b",
            "people:read",
            "admin",
            "default-roles-omz",
            &"a".repeat(64),
        ] {
            assert!(
                matches!(
                    check_role(name, &[], &catalog),
                    Err(Error::Invalid {
                        code: "invalid_role_name",
                        fields,
                        ..
                    }) if fields.contains_key("name")
                ),
                "{name}"
            );
        }
        assert!(matches!(
            check_role("auditor", &strings(&["people:read", "chat:read"]), &catalog),
            Err(Error::Invalid { code: "unknown_permission", fields, .. })
                if fields.get("permissions").is_some_and(|m| m.contains("chat:read"))
        ));
    }

    #[test]
    fn role_changes_are_the_two_differences() {
        let default = "default-roles-omz";
        let (grant, revoke) = role_changes(
            &strings(&[
                "default-roles-omz",
                "people:read",
                "auditor",
                "offline_access",
            ]),
            &strings(&["admin", "member", "admin", "auditor"]),
            default,
        );
        assert_eq!(
            (grant, revoke),
            (strings(&["admin", "member"]), strings(&["people:read"]))
        );
        let (grant, revoke) = role_changes(
            &strings(&["default-roles-omz", "member"]),
            &strings(&["guest"]),
            default,
        );
        assert_eq!(
            (grant, revoke),
            (
                strings(&["guest"]),
                strings(&["default-roles-omz", "member"])
            )
        );
    }

    #[test]
    fn differences_are_sorted_additions_and_removals() {
        assert_eq!(
            differences(&strings(&["b", "a", "c"]), &strings(&["d", "c", "a", "d"])),
            (strings(&["d"]), strings(&["b"]))
        );
        assert_eq!(differences(&[], &[]), (vec![], vec![]));
    }

    #[test]
    fn the_default_role_reads_as_member() {
        assert_eq!(
            direct_roles(strings(&["default-roles-omz", "offline_access", "guest"])),
            strings(&["guest", "member"])
        );
        assert_eq!(
            direct_roles(strings(&["member", "default-roles-x"])),
            strings(&["member"])
        );
    }
}
