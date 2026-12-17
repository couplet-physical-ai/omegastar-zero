//! The `services.*` operations: list, inspect, install, update, switch, remove and read logs; and the JWKS.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use omz_core::{Actor, AppState, Error, ModuleState, Result};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use crate::catalog::{self, CatalogEntry};
use crate::engines;
use crate::install::{self, InstallBody, Purge, plugin_id};
use crate::manifest::Manifest;
use crate::runtime::{self, Kind};
use crate::store::{self, Row, Source, Status};
use crate::token::signer;
use tokio::spawn;

const READ: &str = "services:read";
const ADMIN: &str = "services:admin";
const MAX_LOG_LINES: u32 = 2000;

/// A service module as admins see it.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct ServiceView {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub enabled: bool,
    pub status: Status,
    /// What the last install, update or health check noticed.
    pub detail: String,
    /// `k3s` or `systemd`.
    pub runtime: String,
    pub port: u16,
    pub api_prefix: String,
    /// The plugin id of the module's UI, when it has one.
    pub plugin: Option<String>,
    pub permissions: Vec<String>,
    /// Ids of the operations merged into the server's API description.
    pub operations: Vec<String>,
    /// The module's schema in the server's database, when it has one.
    pub schema: Option<String>,
    /// The module's own database role; `null` when it shares the server's.
    pub db_role: Option<String>,
    pub source: Source,
    #[schema(value_type = Object)]
    pub manifest: Manifest,
    pub installed_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// A page of service modules; there is only ever one.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct ServiceList {
    pub items: Vec<ServiceView>,
    pub next_cursor: Option<String>,
}

/// Operation ids in a stored `OpenAPI` document, sorted.
fn operation_ids(doc: Option<&Value>) -> Vec<String> {
    let mut ids: Vec<String> = doc
        .and_then(|d| d.get("paths"))
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|paths| paths.values())
        .filter_map(Value::as_object)
        .flat_map(|item| item.values())
        .filter_map(|op| op.get("operationId")?.as_str().map(str::to_owned))
        .collect();
    ids.sort();
    ids
}

impl ServiceView {
    /// The module as the API shows it; `runtime` names what runs it on this server.
    pub(crate) fn new(row: Row) -> Self {
        let status = row.status();
        let manifest = row.manifest;
        Self {
            id: row.id.clone(),
            name: manifest.name.clone(),
            version: manifest.version.clone(),
            description: manifest.description.clone(),
            enabled: row.enabled,
            status,
            detail: row.detail,
            runtime: Kind::of(&manifest).map_or_default(Kind::name).to_owned(),
            port: u16::try_from(row.port).unwrap_or_default(),
            api_prefix: manifest.prefix(),
            plugin: manifest.ui.as_ref().map(|_| plugin_id(&row.id)),
            permissions: manifest.all_permissions(),
            operations: operation_ids(row.openapi.as_ref().map(|j| &j.0)),
            schema: manifest.database.then(|| row.id.clone()),
            db_role: row.db_role,
            source: row.source,
            installed_at: row.installed_at,
            updated_at: row.updated_at,
            manifest,
        }
    }
}

fn body<T: DeserializeOwned + Default>(bytes: &Bytes) -> Result<T> {
    if bytes.is_empty() {
        return Ok(T::default());
    }
    serde_json::from_slice(bytes).map_err(|error| Error::BadRequest {
        code: "invalid_body",
        message: error.to_string(),
    })
}

#[utoipa::path(get, path = "/api/v1/services", tag = "services", operation_id = "services.list",
    summary = "List installed service modules with their status",
    responses((status = 200, body = ServiceList)))]
pub(crate) async fn list(State(state): State<AppState>, actor: Actor) -> Result<Json<ServiceList>> {
    actor.require(READ)?;
    let rows = store::all(state.db()?.pool()).await?;
    Ok(Json(ServiceList {
        items: rows.into_iter().map(ServiceView::new).collect(),
        next_cursor: None,
    }))
}

/// The add-on catalog; there is only ever one page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Catalog {
    pub items: Vec<CatalogEntry>,
    pub next_cursor: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/services/catalog", tag = "services", operation_id = "services.catalog",
    summary = "List the add-on modules this server offers and whether each is installed",
    description = "Install one with services.install and its id as source, e.g. {\"source\": \"procure\"}.",
    responses((status = 200, body = Catalog)))]
pub(crate) async fn catalog(State(state): State<AppState>, actor: Actor) -> Result<Json<Catalog>> {
    actor.require(READ)?;
    let installed: Vec<String> = store::all(state.db()?.pool())
        .await?
        .into_iter()
        .map(|row| row.id)
        .collect();
    Ok(Json(Catalog {
        items: catalog::entries(&installed),
        next_cursor: None,
    }))
}

#[utoipa::path(get, path = "/api/v1/services/{id}", tag = "services", operation_id = "services.get",
    summary = "Get one service module", params(("id" = String, Path, description = "Module id")),
    responses((status = 200, body = ServiceView)))]
pub(crate) async fn get(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<ServiceView>> {
    actor.require(READ)?;
    let row = store::get(state.db()?.pool(), &id).await?;
    Ok(Json(ServiceView::new(row)))
}

/// Runs `work` in a task of its own, so a caller who hangs up never leaves a module half installed.
async fn to_the_end<T: Send + 'static>(
    work: impl Future<Output = Result<T>> + Send + 'static,
) -> Result<T> {
    spawn(work).await.map_err(|error| Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "service_task_failed",
        message: format!("the change stopped: {error}"),
        hint: "services.get shows where the module was left.",
    })?
}

#[utoipa::path(post, path = "/api/v1/services", tag = "services", operation_id = "services.install",
    summary = "Install a service module from its manifest, a manifest URL or an image (admin)",
    request_body = InstallBody, responses((status = 201, body = ServiceView)))]
pub(crate) async fn install(
    State(state): State<AppState>,
    actor: Actor,
    bytes: Bytes,
) -> Result<(StatusCode, Json<ServiceView>)> {
    actor.require(ADMIN)?;
    let wanted = body(&bytes)?;
    let row = to_the_end(async move { install::install(&state, wanted).await }).await?;
    Ok((StatusCode::CREATED, Json(ServiceView::new(row))))
}

#[utoipa::path(put, path = "/api/v1/services/{id}", tag = "services", operation_id = "services.update",
    summary = "Update a service module: a new manifest, or its source read again, then a redeploy (admin)",
    params(("id" = String, Path, description = "Module id")), request_body = InstallBody,
    responses((status = 200, body = ServiceView)))]
pub(crate) async fn update(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    bytes: Bytes,
) -> Result<Json<ServiceView>> {
    actor.require(ADMIN)?;
    let wanted = body(&bytes)?;
    let row = to_the_end(async move { install::update(&state, &id, wanted).await }).await?;
    Ok(Json(ServiceView::new(row)))
}

#[derive(Debug, Default, Deserialize, ToSchema)]
pub(crate) struct SetState {
    enabled: bool,
}

#[utoipa::path(patch, path = "/api/v1/services/{id}", tag = "services", operation_id = "services.set_enabled",
    summary = "Turn a service module on or off, as Settings, Modules does (admin)",
    params(("id" = String, Path, description = "Module id")), request_body = SetState,
    responses((status = 200, body = ServiceView)))]
pub(crate) async fn set_enabled(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    bytes: Bytes,
) -> Result<Json<ServiceView>> {
    actor.require(ADMIN)?;
    if bytes.is_empty() {
        return Err(Error::BadRequest {
            code: "invalid_body",
            message: "send {\"enabled\": true|false}".into(),
        });
    }
    let wanted: SetState = body(&bytes)?;
    let wanted = ModuleState::from(wanted.enabled);
    let row = to_the_end(async move { install::set_enabled(&state, &id, wanted).await }).await?;
    Ok(Json(ServiceView::new(row)))
}

#[derive(Debug, Deserialize)]
pub(crate) struct RemoveQuery {
    #[serde(default)]
    purge: bool,
}

#[utoipa::path(delete, path = "/api/v1/services/{id}", tag = "services", operation_id = "services.remove",
    summary = "Remove a service module; with purge=true also drop its schema, database role and secrets (admin)",
    params(("id" = String, Path, description = "Module id"),
        ("purge" = Option<bool>, Query, description = "Also delete the module's data")),
    responses((status = 204, description = "Removed")))]
pub(crate) async fn remove(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Query(query): Query<RemoveQuery>,
) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    let purge = if query.purge {
        Purge::Data
    } else {
        Purge::Keep
    };
    to_the_end(async move { install::remove(&state, &id, purge).await }).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// A new value for a declared secret.
#[derive(Debug, Default, Deserialize, ToSchema)]
pub(crate) struct SecretValue {
    value: String,
}

#[utoipa::path(put, path = "/api/v1/services/{id}/secrets/{name}", tag = "services",
    operation_id = "services.secret_set",
    summary = "Set one of a service module's declared secrets and restart it with the value (admin)",
    params(("id" = String, Path, description = "Module id"), ("name" = String, Path, description = "Secret name")),
    request_body = SecretValue, responses((status = 200, body = ServiceView)))]
pub(crate) async fn secret_set(
    State(state): State<AppState>,
    actor: Actor,
    Path((id, name)): Path<(String, String)>,
    bytes: Bytes,
) -> Result<Json<ServiceView>> {
    actor.require(ADMIN)?;
    let wanted: SecretValue = body(&bytes)?;
    let row =
        to_the_end(async move { install::set_secret(&state, &id, &name, &wanted.value).await })
            .await?;
    Ok(Json(ServiceView::new(row)))
}

#[utoipa::path(delete, path = "/api/v1/services/{id}/secrets/{name}", tag = "services",
    operation_id = "services.secret_unset",
    summary = "Forget the value set for one of a service module's declared secrets; it restarts with a newly generated one (admin)",
    params(("id" = String, Path, description = "Module id"), ("name" = String, Path, description = "Secret name")),
    responses((status = 200, body = ServiceView), (status = 400, description = "unknown_secret: the manifest declares no such secret")))]
pub(crate) async fn secret_unset(
    State(state): State<AppState>,
    actor: Actor,
    Path((id, name)): Path<(String, String)>,
) -> Result<Json<ServiceView>> {
    actor.require(ADMIN)?;
    let row =
        to_the_end(async move { install::unset_secret(&state, &actor, &id, &name).await }).await?;
    Ok(Json(ServiceView::new(row)))
}

#[derive(Debug, Deserialize)]
pub(crate) struct LogQuery {
    lines: Option<u32>,
}

/// The output of a service.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct Logs {
    text: String,
}

#[utoipa::path(get, path = "/api/v1/services/{id}/logs", tag = "services", operation_id = "services.logs",
    summary = "Read the last lines a service module or a built-in engine wrote (admin)",
    params(("id" = String, Path, description = "Module id"),
        ("lines" = Option<u32>, Query, description = "How many lines, 200 by default and 2000 at most")),
    responses((status = 200, body = Logs)))]
pub(crate) async fn logs(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Query(query): Query<LogQuery>,
) -> Result<Json<Logs>> {
    actor.require(ADMIN)?;
    let lines = query.lines.unwrap_or(200).clamp(1, MAX_LOG_LINES);
    if let Some(engine) = engines::find(&id) {
        return Ok(Json(Logs {
            text: engine.logs(&state, lines).await?,
        }));
    }
    let row = store::get(state.db()?.pool(), &id).await?;
    Ok(Json(Logs {
        text: runtime::logs(&state, &row.manifest, lines).await?,
    }))
}

/// `GET /.well-known/jwks.json`: the public key services verify `X-Omz-Actor` with.
pub(crate) async fn jwks(State(state): State<AppState>) -> Result<Json<Value>> {
    Ok(Json(signer(&state).await?.jwks()))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::operation_ids;

    #[test]
    fn operation_ids_come_from_every_path_and_method() {
        let doc = json!({"paths": {
            "/api/v1/hello/b": {"post": {"operationId": "hello.b_create"}, "parameters": []},
            "/api/v1/hello/a": {"get": {"operationId": "hello.a_list"}, "delete": {"summary": "no id"}}
        }});
        assert_eq!(
            operation_ids(Some(&doc)),
            ["hello.a_list", "hello.b_create"]
        );
        assert_eq!(operation_ids(None), Vec::<String>::new());
    }
}
