//! The installed service modules and their kept secrets, in `omz.services_modules` and `omz.services_secrets`.

use chrono::{DateTime, Utc};
use omz_core::{AppState, Error, ModuleState, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::types::Json;
use sqlx::{FromRow, PgExecutor};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::crypto::{decrypt, encrypt, random_hex};
use crate::database::Access;
use crate::manifest::Manifest;

/// The secret that holds the service's database password.
pub(crate) const DB_PASSWORD: &str = "OMZ_DB_PASSWORD";
/// The secret that holds the service's `OMZ_MODULE_TOKEN`.
pub(crate) const MODULE_TOKEN: &str = "OMZ_MODULE_TOKEN";

/// Where a manifest came from, so `update` can read it again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum Source {
    /// Sent in the request body.
    Inline,
    /// Fetched from an `http(s)` URL.
    Url(String),
    /// Read from `/omz-module.json` inside an image.
    Image(String),
}

/// What the service is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Installing,
    Running,
    Unhealthy,
    Stopped,
    Failed,
}

impl Status {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Installing => "installing",
            Self::Running => "running",
            Self::Unhealthy => "unhealthy",
            Self::Stopped => "stopped",
            Self::Failed => "failed",
        }
    }

    fn parse(text: &str) -> Self {
        match text {
            "installing" => Self::Installing,
            "running" => Self::Running,
            "unhealthy" => Self::Unhealthy,
            "stopped" => Self::Stopped,
            _ => Self::Failed,
        }
    }
}

#[derive(Debug, Clone, FromRow)]
pub(crate) struct Row {
    pub(crate) id: String,
    #[sqlx(json)]
    pub(crate) manifest: Manifest,
    #[sqlx(json)]
    pub(crate) source: Source,
    pub(crate) port: i32,
    pub(crate) enabled: bool,
    status: String,
    pub(crate) detail: String,
    pub(crate) openapi: Option<Json<Value>>,
    pub(crate) db_role: Option<String>,
    pub(crate) service_user: Option<Uuid>,
    pub(crate) token_key: Option<Uuid>,
    pub(crate) events_cursor: Option<Uuid>,
    pub(crate) installed_at: DateTime<Utc>,
    pub(crate) updated_at: DateTime<Utc>,
}

const COLUMNS: &str = "id, manifest, source, port, enabled, status, detail, openapi, db_role, service_user, \
     token_key, events_cursor, installed_at, updated_at";

impl Row {
    pub(crate) fn status(&self) -> Status {
        Status::parse(&self.status)
    }

    /// The TCP port the service listens on.
    pub(crate) fn port(&self) -> u16 {
        u16::try_from(self.port).unwrap_or_default()
    }

    pub(crate) fn access(&self) -> Option<Access> {
        match (&self.db_role, self.manifest.database) {
            (Some(role), true) => Some(Access::Own { role: role.clone() }),
            (None, true) => Some(Access::Shared),
            (_, false) => None,
        }
    }
}

pub(crate) async fn all(conn: impl PgExecutor<'_>) -> Result<Vec<Row>> {
    Ok(sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS} FROM omz.services_modules ORDER BY id"
    )))
    .fetch_all(conn)
    .await?)
}

pub(crate) async fn find(conn: impl PgExecutor<'_>, id: &str) -> Result<Option<Row>> {
    Ok(sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS} FROM omz.services_modules WHERE id = $1"
    )))
    .bind(id)
    .fetch_optional(conn)
    .await?)
}

pub(crate) async fn get(conn: impl PgExecutor<'_>, id: &str) -> Result<Row> {
    find(conn, id).await?.ok_or(Error::NotFound {
        what: "service module",
    })
}

/// The enabled service whose API prefix owns `path`.
pub(crate) async fn owning(conn: impl PgExecutor<'_>, path: &str) -> Result<Option<Row>> {
    let Some(id) = path
        .strip_prefix("/api/v1/")
        .map(|rest| rest.split('/').next().unwrap_or(rest))
    else {
        return Ok(None);
    };
    find(conn, id).await
}

/// Inserts or replaces the row of `manifest`, keeping its enabled state and event cursor.
pub(crate) async fn save(
    conn: impl PgExecutor<'_>,
    manifest: &Manifest,
    source: &Source,
    port: u16,
    access: Option<&Access>,
) -> Result<()> {
    let role = match access {
        Some(Access::Own { role }) => Some(role.as_str()),
        Some(Access::Shared) | None => None,
    };
    sqlx::query(
        "INSERT INTO omz.services_modules (id, name, version, manifest, source, port, db_role) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) \
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, version = EXCLUDED.version, \
         manifest = EXCLUDED.manifest, source = EXCLUDED.source, port = EXCLUDED.port, \
         db_role = EXCLUDED.db_role, updated_at = now()",
    )
    .bind(&manifest.id)
    .bind(&manifest.name)
    .bind(&manifest.version)
    .bind(Json(manifest))
    .bind(Json(source))
    .bind(i32::from(port))
    .bind(role)
    .execute(conn)
    .await?;
    Ok(())
}

pub(crate) async fn set_status(
    conn: impl PgExecutor<'_>,
    id: &str,
    status: Status,
    detail: &str,
) -> Result<()> {
    sqlx::query(
        "UPDATE omz.services_modules SET status = $2, detail = $3, updated_at = now() WHERE id = $1",
    )
    .bind(id)
    .bind(status.as_str())
    .bind(detail)
    .execute(conn)
    .await?;
    Ok(())
}

pub(crate) async fn set_enabled(
    conn: impl PgExecutor<'_>,
    id: &str,
    state: ModuleState,
) -> Result<()> {
    sqlx::query("UPDATE omz.services_modules SET enabled = $2, updated_at = now() WHERE id = $1")
        .bind(id)
        .bind(state.is_enabled())
        .execute(conn)
        .await?;
    Ok(())
}

pub(crate) async fn set_openapi(conn: impl PgExecutor<'_>, id: &str, doc: &Value) -> Result<()> {
    sqlx::query("UPDATE omz.services_modules SET openapi = $2 WHERE id = $1")
        .bind(id)
        .bind(Json(doc))
        .execute(conn)
        .await?;
    Ok(())
}

pub(crate) async fn set_identity(
    conn: impl PgExecutor<'_>,
    id: &str,
    user: Uuid,
    key: Uuid,
) -> Result<()> {
    sqlx::query("UPDATE omz.services_modules SET service_user = $2, token_key = $3 WHERE id = $1")
        .bind(id)
        .bind(user)
        .bind(key)
        .execute(conn)
        .await?;
    Ok(())
}

pub(crate) async fn set_cursor(conn: impl PgExecutor<'_>, id: &str, cursor: Uuid) -> Result<()> {
    sqlx::query("UPDATE omz.services_modules SET events_cursor = $2 WHERE id = $1")
        .bind(id)
        .bind(cursor)
        .execute(conn)
        .await?;
    Ok(())
}

pub(crate) async fn delete(conn: impl PgExecutor<'_>, id: &str) -> Result<()> {
    sqlx::query("DELETE FROM omz.services_modules WHERE id = $1")
        .bind(id)
        .execute(conn)
        .await?;
    Ok(())
}

/// Ports taken by installed services.
pub(crate) async fn ports(conn: impl PgExecutor<'_>) -> Result<Vec<u16>> {
    let ports: Vec<i32> = sqlx::query_scalar("SELECT port FROM omz.services_modules")
        .fetch_all(conn)
        .await?;
    Ok(ports
        .into_iter()
        .filter_map(|p| u16::try_from(p).ok())
        .collect())
}

/// The kept secret `name` of `module`.
pub async fn secret(state: &AppState, module: &str, name: &str) -> Result<Option<String>> {
    let stored: Option<Vec<u8>> = sqlx::query_scalar(
        "SELECT value FROM omz.services_secrets WHERE module = $1 AND name = $2",
    )
    .bind(module)
    .bind(name)
    .fetch_optional(state.db()?.pool())
    .await?;
    match stored {
        Some(stored) => {
            let plain = decrypt(state, &stored).await?;
            Ok(Some(String::from_utf8_lossy(&plain).into_owned()))
        }
        None => Ok(None),
    }
}

/// Keeps `value` as secret `name` of `module`, sealed with the server key, over any earlier value.
pub async fn put_secret(state: &AppState, module: &str, name: &str, value: &str) -> Result<()> {
    let sealed = encrypt(state, value.as_bytes()).await?;
    sqlx::query(
        "INSERT INTO omz.services_secrets (module, name, value) VALUES ($1, $2, $3) \
         ON CONFLICT (module, name) DO UPDATE SET value = EXCLUDED.value",
    )
    .bind(module)
    .bind(name)
    .bind(sealed)
    .execute(state.db()?.pool())
    .await?;
    Ok(())
}

/// The kept secret `name`, made from 32 random bytes the first time.
pub async fn ensure_secret(state: &AppState, module: &str, name: &str) -> Result<String> {
    if let Some(value) = secret(state, module, name).await? {
        return Ok(value);
    }
    let value = random_hex(32)?;
    put_secret(state, module, name, &value).await?;
    Ok(value)
}

pub(crate) async fn delete_secret(
    conn: impl PgExecutor<'_>,
    module: &str,
    name: &str,
) -> Result<()> {
    sqlx::query("DELETE FROM omz.services_secrets WHERE module = $1 AND name = $2")
        .bind(module)
        .bind(name)
        .execute(conn)
        .await?;
    Ok(())
}

pub(crate) async fn purge_secrets(conn: impl PgExecutor<'_>, module: &str) -> Result<()> {
    sqlx::query("DELETE FROM omz.services_secrets WHERE module = $1")
        .bind(module)
        .execute(conn)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::Status;

    #[test]
    fn statuses_read_back_as_written() {
        for status in [
            Status::Installing,
            Status::Running,
            Status::Unhealthy,
            Status::Stopped,
            Status::Failed,
        ] {
            assert_eq!(Status::parse(status.as_str()), status);
        }
        assert_eq!(Status::parse("unknown"), Status::Failed);
    }
}
