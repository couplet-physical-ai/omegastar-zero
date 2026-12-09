use serde_json::Value;
use sqlx::PgExecutor;
use uuid::Uuid;

use crate::{Actor, Result};

/// Appends an entry to `omz.audit_log` and returns its id.
/// Pass the transaction that made the change, so the change and its audit entry commit together.
pub async fn record(
    conn: impl PgExecutor<'_>,
    actor: &Actor,
    action: &str,
    target: &str,
    data: &Value,
) -> Result<Uuid> {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO omz.audit_log (id, actor_kind, actor_id, action, target, data) \
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(id)
    .bind(actor.kind())
    .bind(actor.person())
    .bind(action)
    .bind(target)
    .bind(data)
    .execute(conn)
    .await?;
    Ok(id)
}
