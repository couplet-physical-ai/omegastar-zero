use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use sqlx::PgExecutor;

use crate::Result;

/// Set to `true` by setup once the first admin exists; the server then starts in ready mode.
pub const SETUP_COMPLETE: &str = "setup.complete";

/// Reads the JSON value stored under `key` in `omz.settings`.
pub async fn get<T: DeserializeOwned>(conn: impl PgExecutor<'_>, key: &str) -> Result<Option<T>> {
    let value: Option<Value> = sqlx::query_scalar("SELECT value FROM omz.settings WHERE key = $1")
        .bind(key)
        .fetch_optional(conn)
        .await?;
    Ok(value.map(serde_json::from_value).transpose()?)
}

/// Stores `value` as JSON under `key`, replacing what was there.
pub async fn set<T: Serialize>(conn: impl PgExecutor<'_>, key: &str, value: &T) -> Result<()> {
    sqlx::query(
        "INSERT INTO omz.settings (key, value) VALUES ($1, $2) \
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
    )
    .bind(key)
    .bind(serde_json::to_value(value)?)
    .execute(conn)
    .await?;
    Ok(())
}
