use axum::Json;
use axum::extract::{Path, State};
use omz_core::{Actor, AppState, Error, Result, audit, settings};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgExecutor;
use utoipa::ToSchema;

use crate::apis::openapi::kind_schema;
use crate::apis::spec::FieldKind;
use crate::apis::values;
use crate::body::Body;
use crate::error::signed_in;
use crate::paged::Paged;

pub(crate) const MAX_BATCH_OPS: &str = "apis.max_batch_ops";
pub(crate) const URL_HOSTS: &str = "plugins.url_hosts";
pub(crate) const MAX_BUNDLE_MB: &str = "plugins.max_bundle_mb";

struct Definition {
    key: &'static str,
    description: &'static str,
    kind: fn() -> FieldKind,
    default: fn() -> Value,
}

const DEFINITIONS: [Definition; 6] = [
    Definition {
        key: "workspace.name",
        description: "The name the app shows for this workspace.",
        kind: || FieldKind::String {
            max: Some(80),
            sequence: None,
        },
        default: || json!("Omegastar Zero"),
    },
    Definition {
        key: "layout.home",
        description: "The layout address the app opens first, such as page:home; the first space when empty.",
        kind: || FieldKind::String {
            max: Some(200),
            sequence: None,
        },
        default: || json!(""),
    },
    Definition {
        key: MAX_BATCH_OPS,
        description: "The most ops one _batch request of a config API may hold.",
        kind: || FieldKind::Integer {
            min: Some(1),
            max: Some(1000),
        },
        default: || json!(100),
    },
    Definition {
        key: URL_HOSTS,
        description: "Hosts a remote plugin's URL may point at; any host when empty.",
        kind: || FieldKind::Array {
            items: Box::new(FieldKind::String {
                max: Some(253),
                sequence: None,
            }),
        },
        default: || json!([]),
    },
    Definition {
        key: MAX_BUNDLE_MB,
        description: "The largest plugin bundle upload, in MiB.",
        kind: || FieldKind::Integer {
            min: Some(1),
            max: Some(200),
        },
        default: || json!(20),
    },
    Definition {
        key: "docs.blob_store",
        description: "Where Docs keeps new uploads: pg in the database, backed up with it; fs as files under \
                      docs-blobs in the data directory, which then joins the backup set. Older files stay readable.",
        kind: || FieldKind::Enum {
            values: vec!["pg".to_owned(), "fs".to_owned()],
        },
        default: || json!("pg"),
    },
];

/// A platform setting: its value, default and the schema values must fit.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct Setting {
    pub key: String,
    pub description: String,
    /// JSON Schema of the value.
    pub schema: Value,
    pub value: Value,
    pub default: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct SettingValue {
    pub value: Value,
}

fn definition(key: &str) -> Result<&'static Definition> {
    DEFINITIONS
        .iter()
        .find(|d| d.key == key)
        .ok_or(Error::NotFound { what: "setting" })
}

fn stored_key(key: &str) -> String {
    format!("platform.{key}")
}

async fn read(conn: impl PgExecutor<'_>, definition: &Definition) -> Result<Setting> {
    let stored: Option<Value> = settings::get(conn, &stored_key(definition.key)).await?;
    let default = (definition.default)();
    Ok(Setting {
        key: definition.key.to_owned(),
        description: definition.description.to_owned(),
        schema: kind_schema(&(definition.kind)()),
        value: stored.unwrap_or_else(|| default.clone()),
        default,
    })
}

/// The current value of `key`, stored or default.
pub(crate) async fn value(conn: impl PgExecutor<'_>, key: &str) -> Result<Value> {
    Ok(read(conn, definition(key)?).await?.value)
}

/// [`MAX_BATCH_OPS`] as a count.
pub(crate) async fn max_batch_ops(conn: impl PgExecutor<'_>) -> Result<usize> {
    let value = value(conn, MAX_BATCH_OPS).await?;
    Ok(value
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(1))
}

#[utoipa::path(get, path = "/api/v1/platform/settings", tag = "platform",
    operation_id = "platform.settings.list", summary = "List the platform settings with their values and schemas",
    responses((status = 200, body = Paged<Setting>)))]
pub(crate) async fn list(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Paged<Setting>>> {
    signed_in(&actor)?;
    let pool = state.db()?.pool();
    let mut items = Vec::with_capacity(DEFINITIONS.len());
    for definition in &DEFINITIONS {
        items.push(read(pool, definition).await?);
    }
    Ok(Json(Paged {
        items,
        next_cursor: None,
    }))
}

#[utoipa::path(get, path = "/api/v1/platform/settings/{key}", tag = "platform",
    operation_id = "platform.settings.get", summary = "Get one platform setting",
    params(("key" = String, Path)), responses((status = 200, body = Setting)))]
pub(crate) async fn get(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
) -> Result<Json<Setting>> {
    signed_in(&actor)?;
    Ok(Json(read(state.db()?.pool(), definition(&key)?).await?))
}

#[utoipa::path(put, path = "/api/v1/platform/settings/{key}", tag = "platform",
    operation_id = "platform.settings.set", summary = "Set a platform setting (admin)",
    params(("key" = String, Path)), request_body = SettingValue, responses((status = 200, body = Setting)))]
pub(crate) async fn set(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
    Body(body): Body<SettingValue>,
) -> Result<Json<Setting>> {
    actor.require("platform:admin")?;
    let definition = definition(&key)?;
    if body.value.is_null() {
        return Err(values::Bad::at("value", "must not be null; DELETE resets a setting").into());
    }
    let value = values::check("value", &(definition.kind)(), &body.value)?;
    let mut tx = state.db()?.pool().begin().await?;
    settings::set(&mut *tx, &stored_key(definition.key), &value).await?;
    audit::record(
        &mut *tx,
        &actor,
        "platform.settings.set",
        &format!("platform/settings/{key}"),
        &json!({ "value": value }),
    )
    .await?;
    let setting = read(&mut *tx, definition).await?;
    tx.commit().await?;
    Ok(Json(setting))
}

#[utoipa::path(delete, path = "/api/v1/platform/settings/{key}", tag = "platform",
    operation_id = "platform.settings.reset", summary = "Reset a platform setting to its default (admin)",
    params(("key" = String, Path)), responses((status = 200, body = Setting)))]
pub(crate) async fn reset(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
) -> Result<Json<Setting>> {
    actor.require("platform:admin")?;
    let definition = definition(&key)?;
    let mut tx = state.db()?.pool().begin().await?;
    sqlx::query("DELETE FROM omz.settings WHERE key = $1")
        .bind(stored_key(definition.key))
        .execute(&mut *tx)
        .await?;
    audit::record(
        &mut *tx,
        &actor,
        "platform.settings.reset",
        &format!("platform/settings/{key}"),
        &json!({}),
    )
    .await?;
    let setting = read(&mut *tx, definition).await?;
    tx.commit().await?;
    Ok(Json(setting))
}
