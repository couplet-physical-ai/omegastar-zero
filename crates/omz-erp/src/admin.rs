//! Running the ERP: install, turn on and off, status, logs, the role map and people's keys.
//! Backups are `services.backup` and `services.restore` of the module `erp`.

use std::collections::BTreeMap;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::{Actor, AppState, Error, audit, settings};
use omz_runtime::Health;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::ADMIN;
use crate::api;
use crate::engine::{self, InstallRequest, Switch};
use crate::keys;
use crate::model::{ErpError, ErpResult, Items};
use crate::service::{PROCESSES, Place};
use crate::store::{self, Company, Engine, Phase};
use crate::writes::Check;

const MAX_LOG_LINES: u32 = 2000;
/// The bridge's own user inside the ERP, which the user sync leaves alone.
const SERVICE_USER: &str = "omz-service@erp.local";

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/erp/admin", get(admin_status).delete(admin_remove))
        .route("/api/v1/erp/admin/install", post(admin_install))
        .route("/api/v1/erp/admin/enable", post(admin_enable))
        .route("/api/v1/erp/admin/disable", post(admin_disable))
        .route("/api/v1/erp/admin/reconfigure", post(admin_reconfigure))
        .route("/api/v1/erp/admin/logs", get(admin_logs))
        .route(
            "/api/v1/erp/admin/role-map",
            get(admin_role_map_get).put(admin_role_map_set),
        )
        .route("/api/v1/erp/admin/keys", get(admin_keys_list))
        .route("/api/v1/erp/admin/keys/{person}", delete(admin_keys_revoke))
        .route("/api/v1/erp/admin/users/sync", post(admin_users_sync))
}

#[derive(OpenApi)]
#[openapi(paths(
    admin_status,
    admin_install,
    admin_enable,
    admin_disable,
    admin_remove,
    admin_reconfigure,
    admin_logs,
    admin_role_map_get,
    admin_role_map_set,
    admin_keys_list,
    admin_keys_revoke,
    admin_users_sync
))]
pub(crate) struct AdminApi;

/// The ERP as an admin sees it.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct Status {
    pub(crate) phase: Phase,
    pub(crate) enabled: bool,
    /// `missing`, `stopped`, `starting` or `ready`: what the processes are doing.
    pub(crate) health: String,
    /// What an installation is doing now.
    pub(crate) step: Option<String>,
    pub(crate) error: Option<String>,
    pub(crate) company: Option<Company>,
    /// Where people open the ERP's own web interface.
    pub(crate) desk_url: Option<String>,
    pub(crate) image: Option<String>,
    pub(crate) installed_at: Option<DateTime<Utc>>,
    /// How many people have an ERP key.
    pub(crate) people: i64,
}

pub(crate) fn health_word(health: Health) -> &'static str {
    match health {
        Health::Missing => "missing",
        Health::Stopped => "stopped",
        Health::Starting => "starting",
        Health::Ready => "ready",
    }
}

pub(crate) fn status_of(engine: &Engine, health: Health, people: i64) -> Status {
    Status {
        phase: engine.phase,
        enabled: engine.enabled,
        health: health_word(health).to_owned(),
        step: engine.step.clone(),
        error: engine.error.clone(),
        company: engine.company.clone(),
        desk_url: engine.url.clone(),
        image: engine.image.clone(),
        installed_at: engine.installed_at,
        people,
    }
}

#[cfg_attr(test, mutants::skip)]
async fn status(state: &AppState) -> ErpResult<Status> {
    let engine = store::load(state).await?;
    let health = if engine.phase == Phase::Absent {
        Health::Missing
    } else {
        engine::health(state, &engine).await
    };
    let people: i64 = sqlx::query_scalar("SELECT count(*) FROM omz.erp_keys")
        .fetch_one(state.db()?.pool())
        .await?;
    Ok(status_of(&engine, health, people))
}

#[cfg_attr(test, mutants::skip)]
async fn note(state: &AppState, actor: &Actor, action: &str, data: &Value) -> ErpResult<()> {
    audit::record(state.db()?.pool(), actor, action, "erp", data).await?;
    Ok(())
}

#[utoipa::path(get, path = "/api/v1/erp/admin", operation_id = "erp.admin_status", tag = "erp",
    summary = "Show whether the ERP is installed and running, and what an installation is doing",
    responses((status = 200, description = "The ERP's state", body = Status)))]
async fn admin_status(State(state): State<AppState>, actor: Actor) -> ErpResult<Json<Status>> {
    api::require(&actor, ADMIN)?;
    status(&state).await.map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/admin/install", operation_id = "erp.admin_install", tag = "erp",
    summary = "Install the ERP for a company; it runs in the background and erp.admin_status follows it",
    request_body = InstallRequest,
    responses((status = 202, description = "Installing", body = Status), (status = 409, description = "erp_busy: another ERP change is running")))]
async fn admin_install(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<InstallRequest>,
) -> ErpResult<(StatusCode, Json<Status>)> {
    api::require(&actor, ADMIN)?;
    let company = body.company.name.clone();
    engine::install(&state, body).await?;
    note(&state, &actor, "erp.install", &json!({"company": company})).await?;
    Ok((StatusCode::ACCEPTED, Json(status(&state).await?)))
}

#[utoipa::path(post, path = "/api/v1/erp/admin/enable", operation_id = "erp.admin_enable", tag = "erp",
    summary = "Start the ERP again after erp.admin_disable",
    responses((status = 200, description = "The ERP's state", body = Status)))]
async fn admin_enable(State(state): State<AppState>, actor: Actor) -> ErpResult<Json<Status>> {
    api::require(&actor, ADMIN)?;
    engine::set_enabled(&state, Switch::On).await?;
    note(&state, &actor, "erp.enable", &json!({})).await?;
    status(&state).await.map(Json)
}

#[utoipa::path(post, path = "/api/v1/erp/admin/disable", operation_id = "erp.admin_disable", tag = "erp",
    summary = "Stop the ERP; the books stay and erp.admin_enable starts it again",
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The ERP's state", body = Status)))]
async fn admin_disable(State(state): State<AppState>, actor: Actor) -> ErpResult<Json<Status>> {
    api::require(&actor, ADMIN)?;
    engine::set_enabled(&state, Switch::Off).await?;
    note(&state, &actor, "erp.disable", &json!({})).await?;
    status(&state).await.map(Json)
}

#[utoipa::path(delete, path = "/api/v1/erp/admin", operation_id = "erp.admin_remove", tag = "erp",
    summary = "Remove the ERP's processes, address, sign-in and keys; the books stay for a later install",
    responses((status = 200, description = "The ERP's state", body = Status)))]
async fn admin_remove(State(state): State<AppState>, actor: Actor) -> ErpResult<Json<Status>> {
    api::require(&actor, ADMIN)?;
    engine::remove(&state).await?;
    note(&state, &actor, "erp.remove", &json!({})).await?;
    status(&state).await.map(Json)
}

/// Addresses `erp.admin_reconfigure` saves first. A field left out stays; an empty one goes back to the default.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, ToSchema)]
pub(crate) struct Addresses {
    /// Where people open the ERP. By default its host under the server's domain, or its own port.
    pub(crate) url: Option<String>,
    /// Where the ERP sends webhooks. By default the daemon's internal listener on podman.
    /// On K3s there is no default, so set an address of the daemon the ERP's pods can reach.
    pub(crate) hook_url: Option<String>,
}

/// The settings to write: a value to save, or `None` to go back to the default.
pub(crate) fn address_changes(body: &Addresses) -> ErpResult<Vec<(&'static str, Option<String>)>> {
    let mut check = Check::default();
    let mut changes = Vec::new();
    for (field, key, value) in [
        ("url", store::URL_SETTING, &body.url),
        ("hook_url", store::HOOK_URL_SETTING, &body.hook_url),
    ] {
        let Some(value) = value.as_deref().map(str::trim) else {
            continue;
        };
        if value.is_empty() {
            changes.push((key, None));
        } else if url::Url::parse(value).is_ok_and(|url| matches!(url.scheme(), "http" | "https")) {
            changes.push((key, Some(value.trim_end_matches('/').to_owned())));
        } else {
            check.fail(field, "must be an http or https address");
        }
    }
    check.finish()?;
    Ok(changes)
}

#[cfg_attr(test, mutants::skip)]
async fn save_addresses(
    state: &AppState,
    changes: &[(&'static str, Option<String>)],
) -> ErpResult<()> {
    let pool = state.db()?.pool();
    for (key, value) in changes {
        match value {
            Some(value) => settings::set(pool, key, value).await?,
            None => {
                sqlx::query("DELETE FROM omz.settings WHERE key = $1")
                    .bind(key)
                    .execute(pool)
                    .await?;
            }
        }
    }
    Ok(())
}

#[utoipa::path(post, path = "/api/v1/erp/admin/reconfigure", operation_id = "erp.admin_reconfigure", tag = "erp",
    summary = "Apply the address, sign-in, role map and webhooks to the ERP again",
    description = "Saves url and hook_url first when given. Without hook_url, webhooks go to the daemon's internal listener, which on K3s is at the daemon's address.",
    request_body(content = Option<Addresses>, description = "Addresses to save first; none to keep them"),
    responses((status = 200, description = "The ERP's state", body = Status), (status = 422, description = "An address is not http or https")))]
async fn admin_reconfigure(
    State(state): State<AppState>,
    actor: Actor,
    body: Option<Json<Addresses>>,
) -> ErpResult<Json<Status>> {
    api::require(&actor, ADMIN)?;
    let body = body.map(|Json(body)| body).unwrap_or_default();
    let changes = address_changes(&body)?;
    save_addresses(&state, &changes).await?;
    engine::reconfigure(&state).await?;
    note(
        &state,
        &actor,
        "erp.reconfigure",
        &json!({"url": body.url, "hook_url": body.hook_url}),
    )
    .await?;
    status(&state).await.map(Json)
}

#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct LogQuery {
    /// One of backend, websocket, worker, scheduler, frontend, db, cache and queue; backend when absent.
    process: Option<String>,
    /// The last this many lines; 200 when absent, at most 2000.
    lines: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Logs {
    pub(crate) process: String,
    pub(crate) text: String,
}

pub(crate) fn process(wanted: Option<&str>) -> ErpResult<&'static str> {
    let wanted = wanted
        .map(str::trim)
        .filter(|w| !w.is_empty())
        .unwrap_or("backend");
    PROCESSES
        .into_iter()
        .find(|known| *known == wanted)
        .ok_or_else(|| ErpError::field("process", &format!("use one of {}", PROCESSES.join(", "))))
}

#[utoipa::path(get, path = "/api/v1/erp/admin/logs", operation_id = "erp.admin_logs", tag = "erp",
    summary = "Read the last lines of one of the ERP's processes",
    params(LogQuery),
    responses((status = 200, description = "The lines", body = Logs)))]
async fn admin_logs(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<LogQuery>,
) -> ErpResult<Json<Logs>> {
    api::require(&actor, ADMIN)?;
    let process = process(query.process.as_deref())?;
    let lines = query.lines.unwrap_or(200).clamp(1, MAX_LOG_LINES);
    let text = Place::new(state.config()).logs(process, lines).await;
    Ok(Json(Logs {
        process: process.to_owned(),
        text,
    }))
}

/// Which ERP roles each Omegastar Zero permission gives.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub(crate) struct RoleMap {
    pub(crate) roles: BTreeMap<String, Vec<String>>,
}

/// The permissions a role map may name.
const MAPPED: [&str; 5] = ["erp:read", "erp:write", "erp:approve", "erp:admin", "admin"];
/// Roles nobody gets through the map.
const PROTECTED: [&str; 3] = ["Administrator", "Guest", "All"];

pub(crate) fn checked_map(map: &RoleMap) -> ErpResult<()> {
    let mut check = Check::default();
    for (permission, roles) in &map.roles {
        if !MAPPED.contains(&permission.as_str()) {
            check.fail(
                &format!("roles.{permission}"),
                &format!("map one of {}", MAPPED.join(", ")),
            );
        } else if roles
            .iter()
            .any(|role| PROTECTED.contains(&role.as_str()) || role.trim().is_empty())
        {
            check.fail(
                &format!("roles.{permission}"),
                "Administrator, Guest, All and empty names cannot be given",
            );
        }
    }
    check.finish()
}

#[utoipa::path(get, path = "/api/v1/erp/admin/role-map", operation_id = "erp.admin_role_map_get", tag = "erp",
    summary = "Show which ERP roles each erp permission gives",
    responses((status = 200, description = "The role map", body = RoleMap)))]
async fn admin_role_map_get(
    State(state): State<AppState>,
    actor: Actor,
) -> ErpResult<Json<RoleMap>> {
    api::require(&actor, ADMIN)?;
    let engine = keys::running(&state).await?;
    let service = engine::service(&state, &engine).await?;
    let found = service.call("omz_bridge.api.role_map", &json!({})).await?;
    Ok(Json(RoleMap {
        roles: serde_json::from_value(found)?,
    }))
}

#[utoipa::path(put, path = "/api/v1/erp/admin/role-map", operation_id = "erp.admin_role_map_set", tag = "erp",
    summary = "Change which ERP roles each erp permission gives; people get them at their next call",
    request_body = RoleMap,
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "The role map", body = RoleMap)))]
async fn admin_role_map_set(
    State(state): State<AppState>,
    actor: Actor,
    Json(body): Json<RoleMap>,
) -> ErpResult<Json<RoleMap>> {
    api::require(&actor, ADMIN)?;
    checked_map(&body)?;
    keys::running(&state).await?;
    settings::set(state.db()?.pool(), store::ROLE_MAP_SETTING, &body.roles).await?;
    engine::reconfigure(&state).await?;
    sqlx::query("UPDATE omz.erp_keys SET permissions = '{}'")
        .execute(state.db()?.pool())
        .await?;
    note(
        &state,
        &actor,
        "erp.role_map_set",
        &json!({"roles": body.roles}),
    )
    .await?;
    Ok(Json(body))
}

/// A person's ERP key, without the key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Key {
    pub(crate) person_id: Uuid,
    pub(crate) email: Option<String>,
    pub(crate) name: Option<String>,
    /// Their user in the ERP.
    pub(crate) user: String,
    pub(crate) permissions: Vec<String>,
    pub(crate) roles: Vec<String>,
    pub(crate) updated_at: DateTime<Utc>,
}

#[utoipa::path(get, path = "/api/v1/erp/admin/keys", operation_id = "erp.admin_keys_list", tag = "erp",
    summary = "List who has an ERP key, with their permissions and ERP roles",
    responses((status = 200, description = "The keys", body = Items<Key>)))]
async fn admin_keys_list(
    State(state): State<AppState>,
    actor: Actor,
) -> ErpResult<Json<Items<Key>>> {
    api::require(&actor, ADMIN)?;
    let rows = sqlx::query(
        "SELECT k.person_id, p.email, p.name, k.erp_user, k.permissions, k.roles, k.updated_at \
         FROM omz.erp_keys k LEFT JOIN omz.people p ON p.id = k.person_id ORDER BY k.erp_user",
    )
    .fetch_all(state.db()?.pool())
    .await?;
    let mut items = Vec::new();
    for row in rows {
        items.push(Key {
            person_id: row.try_get(0)?,
            email: row.try_get(1)?,
            name: row.try_get(2)?,
            user: row.try_get(3)?,
            permissions: row.try_get(4)?,
            roles: row.try_get(5)?,
            updated_at: row.try_get(6)?,
        });
    }
    Ok(Json(Items {
        items,
        next_cursor: None,
    }))
}

#[utoipa::path(delete, path = "/api/v1/erp/admin/keys/{person}", operation_id = "erp.admin_keys_revoke", tag = "erp",
    summary = "Revoke a person's ERP key; their next call issues a new one if they still hold an erp permission",
    params(("person" = Uuid, Path, description = "The person's id")),
    responses((status = 204, description = "Revoked"), (status = 404, description = "The person has no ERP key")))]
async fn admin_keys_revoke(
    State(state): State<AppState>,
    actor: Actor,
    Path(person): Path<Uuid>,
) -> ErpResult<StatusCode> {
    api::require(&actor, ADMIN)?;
    let engine = keys::running(&state).await?;
    let Some(user) = keys::forget(&state, person).await? else {
        return Err(ErpError::Core(Error::NotFound { what: "ERP key" }));
    };
    engine::service(&state, &engine)
        .await?
        .call("omz_bridge.api.revoke", &json!({"email": user}))
        .await?;
    note(
        &state,
        &actor,
        "erp.key_revoked",
        &json!({"person": person, "user": user}),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Synced {
    /// ERP users turned off because no active person has their email.
    pub(crate) disabled: Vec<String>,
    /// ERP users that still belong to an active person.
    pub(crate) kept: usize,
}

/// The ERP users to turn off: enabled ones whose email no active person has.
pub(crate) fn to_disable(users: &[Value], active: &[String]) -> Vec<String> {
    users
        .iter()
        .filter(|user| {
            user.get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        })
        .filter_map(|user| user.get("user").and_then(Value::as_str))
        .filter(|email| !active.iter().any(|a| a.eq_ignore_ascii_case(email)))
        .filter(|email| !email.eq_ignore_ascii_case(SERVICE_USER))
        .map(str::to_owned)
        .collect()
}

#[utoipa::path(post, path = "/api/v1/erp/admin/users/sync", operation_id = "erp.admin_users_sync", tag = "erp",
    summary = "Turn off the ERP users of people who left or were deactivated, and revoke their keys",
    extensions(("x-omz-destructive" = json!(true))),
    responses((status = 200, description = "What changed", body = Synced)))]
async fn admin_users_sync(State(state): State<AppState>, actor: Actor) -> ErpResult<Json<Synced>> {
    api::require(&actor, ADMIN)?;
    let engine = keys::running(&state).await?;
    let service = engine::service(&state, &engine).await?;
    let found = service.call("omz_bridge.api.users", &json!({})).await?;
    let users: Vec<Value> = found.as_array().cloned().unwrap_or_default();
    let active: Vec<String> = sqlx::query_scalar("SELECT email FROM omz.people WHERE active")
        .fetch_all(state.db()?.pool())
        .await?;
    let disabled = to_disable(&users, &active);
    for email in &disabled {
        service
            .call(
                "omz_bridge.api.set_enabled",
                &json!({"email": email, "enabled": 0}),
            )
            .await?;
        sqlx::query("DELETE FROM omz.erp_keys WHERE lower(erp_user) = lower($1)")
            .bind(email)
            .execute(state.db()?.pool())
            .await?;
    }
    note(
        &state,
        &actor,
        "erp.users_synced",
        &json!({"disabled": disabled}),
    )
    .await?;
    Ok(Json(Synced {
        kept: users.len().saturating_sub(disabled.len()),
        disabled,
    }))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use omz_runtime::Health;
    use serde_json::json;

    use super::{
        Addresses, RoleMap, address_changes, checked_map, process, routes, status_of, to_disable,
    };
    use crate::model::ErpError;
    use crate::store::{Engine, Phase};

    #[test]
    fn the_admin_operations_have_routes() {
        assert!(routes().has_routes());
    }

    #[test]
    fn addresses_are_saved_cleared_or_refused() {
        let body = Addresses {
            url: Some(" https://erp.example.test/ ".to_owned()),
            hook_url: Some(String::new()),
        };
        assert_eq!(
            address_changes(&body).unwrap(),
            [
                ("erp.url", Some("https://erp.example.test".to_owned())),
                ("erp.hook_url", None)
            ]
        );
        assert_eq!(address_changes(&Addresses::default()).unwrap(), []);
        let hook = Addresses {
            url: None,
            hook_url: Some("http://10.42.0.1:7444".to_owned()),
        };
        assert_eq!(
            address_changes(&hook).unwrap(),
            [("erp.hook_url", Some("http://10.42.0.1:7444".to_owned()))]
        );
        for wrong in ["ftp://erp.example.test", "erp.example.test"] {
            let body = Addresses {
                url: Some(wrong.to_owned()),
                hook_url: Some(wrong.to_owned()),
            };
            let Err(ErpError::Invalid { fields, .. }) = address_changes(&body) else {
                panic!("{wrong} was taken");
            };
            assert_eq!(fields.keys().collect::<Vec<_>>(), ["hook_url", "url"]);
        }
    }

    #[test]
    fn status_reports_the_phase_and_the_processes() {
        let engine = Engine {
            phase: Phase::Installing,
            step: Some("creating the books".to_owned()),
            ..Engine::default()
        };
        let found = status_of(&engine, Health::Starting, 3);
        assert_eq!(found.health, "starting");
        assert_eq!(found.step.as_deref(), Some("creating the books"));
        assert_eq!(found.people, 3);
        for (health, word) in [
            (Health::Missing, "missing"),
            (Health::Stopped, "stopped"),
            (Health::Ready, "ready"),
        ] {
            assert_eq!(status_of(&engine, health, 0).health, word);
        }
    }

    #[test]
    fn logs_come_from_a_known_process() {
        assert_eq!(process(None).unwrap(), "backend");
        assert_eq!(process(Some(" queue ")).unwrap(), "queue");
        let Err(ErpError::Invalid { fields, .. }) = process(Some("shell")) else {
            panic!("accepted");
        };
        assert!(fields["process"].contains("backend"));
    }

    #[test]
    fn role_maps_name_erp_permissions_and_ordinary_roles() {
        let map = |key: &str, roles: &[&str]| RoleMap {
            roles: BTreeMap::from([(
                key.to_owned(),
                roles.iter().map(|r| (*r).to_owned()).collect(),
            )]),
        };
        assert!(checked_map(&map("erp:write", &["Purchase User"])).is_ok());
        assert!(checked_map(&map("admin", &["System Manager"])).is_ok());
        assert!(checked_map(&map("chat:read", &["Purchase User"])).is_err());
        assert!(checked_map(&map("erp:admin", &["Administrator"])).is_err());
        assert!(checked_map(&map("erp:read", &[" "])).is_err());
    }

    #[test]
    fn sync_turns_off_users_nobody_active_has() {
        let users = [
            json!({"user": "ada@example.com", "enabled": true}),
            json!({"user": "gone@example.com", "enabled": true}),
            json!({"user": "off@example.com", "enabled": false}),
            json!({"user": "omz-service@erp.local", "enabled": true}),
        ];
        let found = to_disable(&users, &["ADA@example.com".to_owned()]);
        assert_eq!(found, ["gone@example.com"]);
    }
}
