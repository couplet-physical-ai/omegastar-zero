use chrono::{DateTime, Utc};
use omz_core::{ListQuery, Page, Result};
use serde_json::{Value, json};
use sqlx::{FromRow, PgPool};
use tracing::debug;
use uuid::Uuid;

use crate::model::{
    Device, Environment, InboxItem, Notification, PersonRef, Platform, Preferences,
};

/// A device as the app registers it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NewDevice {
    pub(crate) token: String,
    pub(crate) bundle_id: String,
    pub(crate) environment: Environment,
    pub(crate) name: Option<String>,
}

#[derive(Debug, FromRow)]
struct DeviceRow {
    id: Uuid,
    token: String,
    bundle_id: String,
    environment: String,
    name: Option<String>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

impl From<DeviceRow> for Device {
    fn from(row: DeviceRow) -> Self {
        Self {
            id: row.id,
            platform: Platform::Ios,
            token: row.token,
            bundle_id: row.bundle_id,
            environment: Environment::parse(&row.environment),
            name: row.name,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

const DEVICE_COLUMNS: &str = "id, token, bundle_id, environment, name, created_at, updated_at";

/// Stores the device for `person`. A known token moves to `person` and keeps its id.
pub(crate) async fn upsert_device(pool: &PgPool, person: Uuid, new: &NewDevice) -> Result<Device> {
    let row: DeviceRow = sqlx::query_as(
        "INSERT INTO omz.notify_devices (id, person_id, platform, token, bundle_id, environment, name) \
         VALUES ($1, $2, 'ios', $3, $4, $5, $6) \
         ON CONFLICT (token) DO UPDATE SET person_id = EXCLUDED.person_id, \
         bundle_id = EXCLUDED.bundle_id, environment = EXCLUDED.environment, \
         name = COALESCE(EXCLUDED.name, omz.notify_devices.name), updated_at = now() \
         RETURNING id, token, bundle_id, environment, name, created_at, updated_at",
    )
    .bind(Uuid::now_v7())
    .bind(person)
    .bind(&new.token)
    .bind(&new.bundle_id)
    .bind(new.environment.as_str())
    .bind(&new.name)
    .fetch_one(pool)
    .await?;
    Ok(row.into())
}

pub(crate) async fn devices(pool: &PgPool, person: Uuid) -> Result<Vec<Device>> {
    let rows: Vec<DeviceRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {DEVICE_COLUMNS} FROM omz.notify_devices WHERE person_id = $1 ORDER BY id"
    )))
    .bind(person)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(Device::from).collect())
}

/// Removes `person`'s device `id`; false when they have no such device.
pub(crate) async fn delete_device(pool: &PgPool, person: Uuid, id: Uuid) -> Result<bool> {
    let done = sqlx::query("DELETE FROM omz.notify_devices WHERE id = $1 AND person_id = $2")
        .bind(id)
        .bind(person)
        .execute(pool)
        .await?;
    Ok(done.rows_affected() > 0)
}

pub(crate) async fn forget_device(pool: &PgPool, id: Uuid) -> Result<()> {
    sqlx::query("DELETE FROM omz.notify_devices WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

#[derive(Debug, FromRow)]
struct InboxRow {
    id: Uuid,
    kind: String,
    title: String,
    subtitle: Option<String>,
    body: String,
    url: String,
    actor_id: Option<Uuid>,
    actor_email: Option<String>,
    actor_name: Option<String>,
    data: Value,
    created_at: DateTime<Utc>,
    read_at: Option<DateTime<Utc>>,
}

impl From<InboxRow> for InboxItem {
    fn from(row: InboxRow) -> Self {
        let actor = row.actor_id.map(|id| PersonRef {
            id,
            email: row.actor_email.unwrap_or_default(),
            name: row.actor_name.unwrap_or_default(),
        });
        Self {
            id: row.id,
            kind: row.kind,
            title: row.title,
            subtitle: row.subtitle,
            body: row.body,
            url: row.url,
            actor,
            data: row.data,
            created_at: row.created_at,
            read_at: row.read_at,
        }
    }
}

const INBOX_COLUMNS: &str = "id, kind, title, subtitle, body, url, actor_id, actor_email, \
     actor_name, data, created_at, read_at";

pub(crate) async fn insert_inbox(
    pool: &PgPool,
    person: Uuid,
    notification: &Notification,
    actor: Option<&PersonRef>,
) -> Result<InboxItem> {
    let data = if notification.data.is_null() {
        json!({})
    } else {
        notification.data.clone()
    };
    let row: InboxRow = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "INSERT INTO omz.notify_inbox \
         (id, person_id, kind, title, subtitle, body, url, actor_id, actor_email, actor_name, data) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING {INBOX_COLUMNS}"
    )))
    .bind(Uuid::now_v7())
    .bind(person)
    .bind(notification.kind.as_str())
    .bind(&notification.title)
    .bind(&notification.subtitle)
    .bind(&notification.body)
    .bind(&notification.url)
    .bind(actor.map(|a| a.id))
    .bind(actor.map(|a| a.email.as_str()))
    .bind(actor.map(|a| a.name.as_str()))
    .bind(data)
    .fetch_one(pool)
    .await?;
    Ok(row.into())
}

/// Which inbox rows a listing returns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Filter {
    All,
    Unread,
}

/// Newest first, keyset-paginated by id.
pub(crate) async fn inbox(
    pool: &PgPool,
    person: Uuid,
    filter: Filter,
    query: &ListQuery,
) -> Result<Page<InboxItem>> {
    let after: Option<Uuid> = query.cursor_key()?;
    let rows: Vec<InboxRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {INBOX_COLUMNS} FROM omz.notify_inbox WHERE person_id = $1 \
         AND ($2::uuid IS NULL OR id < $2) AND (NOT $3 OR read_at IS NULL) \
         ORDER BY id DESC LIMIT $4"
    )))
    .bind(person)
    .bind(after)
    .bind(filter == Filter::Unread)
    .bind(query.fetch())
    .fetch_all(pool)
    .await?;
    let items = rows.into_iter().map(InboxItem::from).collect();
    Page::from_rows(items, query, |item: &InboxItem| item.id)
}

pub(crate) async fn unread_count(pool: &PgPool, person: Uuid) -> Result<i64> {
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM omz.notify_inbox WHERE person_id = $1 AND read_at IS NULL",
    )
    .bind(person)
    .fetch_one(pool)
    .await?;
    Ok(count)
}

/// Which unread rows to mark read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Selection {
    Ids(Vec<Uuid>),
    All,
    /// Rows about these chat message ids, read elsewhere.
    ChatMessages(Vec<i64>),
}

pub(crate) async fn mark_read(pool: &PgPool, person: Uuid, selection: &Selection) -> Result<u64> {
    let query = match selection {
        Selection::Ids(ids) => sqlx::query(
            "UPDATE omz.notify_inbox SET read_at = now() \
             WHERE person_id = $1 AND read_at IS NULL AND id = ANY($2)",
        )
        .bind(person)
        .bind(ids),
        Selection::All => sqlx::query(
            "UPDATE omz.notify_inbox SET read_at = now() WHERE person_id = $1 AND read_at IS NULL",
        )
        .bind(person),
        Selection::ChatMessages(ids) => sqlx::query(
            "UPDATE omz.notify_inbox SET read_at = now() \
             WHERE person_id = $1 AND read_at IS NULL AND (data->>'message_id')::bigint = ANY($2)",
        )
        .bind(person)
        .bind(ids),
    };
    Ok(query.execute(pool).await?.rows_affected())
}

pub(crate) async fn preferences(pool: &PgPool, person: Uuid) -> Result<Preferences> {
    let value: Option<Value> =
        sqlx::query_scalar("SELECT value FROM omz.notify_preferences WHERE person_id = $1")
            .bind(person)
            .fetch_optional(pool)
            .await?;
    Ok(value
        .map(serde_json::from_value)
        .transpose()?
        .unwrap_or_default())
}

pub(crate) async fn set_preferences(
    pool: &PgPool,
    person: Uuid,
    preferences: &Preferences,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO omz.notify_preferences (person_id, value) VALUES ($1, $2) \
         ON CONFLICT (person_id) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
    )
    .bind(person)
    .bind(serde_json::to_value(preferences)?)
    .execute(pool)
    .await?;
    Ok(())
}

/// The name and email of `person` from the People directory, when it has them.
pub(crate) async fn person(pool: &PgPool, id: Uuid) -> Option<PersonRef> {
    let found: Result<Option<(String, String)>, sqlx::Error> =
        sqlx::query_as("SELECT email, name FROM omz.people WHERE id = $1")
            .bind(id)
            .fetch_optional(pool)
            .await;
    match found {
        Ok(row) => row.map(|(email, name)| PersonRef { id, email, name }),
        Err(error) => {
            debug!(%error, %id, "no People directory entry for the actor");
            None
        }
    }
}

pub(crate) async fn person_by_email(pool: &PgPool, email: &str) -> Option<Uuid> {
    let found: Result<Option<Uuid>, sqlx::Error> =
        sqlx::query_scalar("SELECT id FROM omz.people WHERE lower(email) = lower($1)")
            .bind(email.trim())
            .fetch_optional(pool)
            .await;
    match found {
        Ok(id) => id,
        Err(error) => {
            debug!(%error, "cannot look a person up by email");
            None
        }
    }
}
