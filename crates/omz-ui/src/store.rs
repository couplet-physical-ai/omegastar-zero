use chrono::{DateTime, Utc};
use omz_core::Result;
use sqlx::{PgExecutor, PgPool};
use uuid::Uuid;

use crate::layout::Layout;

/// The owner the server default is kept under; people's ids are never nil.
pub(crate) const DEFAULT_OWNER: Uuid = Uuid::nil();

/// A layout someone saved, and when.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Stored {
    pub(crate) layout: Layout,
    pub(crate) updated_at: DateTime<Utc>,
}

pub(crate) async fn load(pool: &PgPool, owner: Uuid) -> Result<Option<Stored>> {
    let row: Option<(Vec<String>, Vec<String>, DateTime<Utc>)> =
        sqlx::query_as("SELECT pinned, more, updated_at FROM omz.ui_sidebars WHERE owner = $1")
            .bind(owner)
            .fetch_optional(pool)
            .await?;
    Ok(row.map(|(pinned, more, updated_at)| Stored {
        layout: Layout { pinned, more },
        updated_at,
    }))
}

pub(crate) async fn save(
    conn: impl PgExecutor<'_>,
    owner: Uuid,
    layout: &Layout,
) -> Result<DateTime<Utc>> {
    Ok(sqlx::query_scalar(
        "INSERT INTO omz.ui_sidebars (owner, pinned, more) VALUES ($1, $2, $3) \
         ON CONFLICT (owner) DO UPDATE SET pinned = EXCLUDED.pinned, more = EXCLUDED.more, \
         updated_at = now() RETURNING updated_at",
    )
    .bind(owner)
    .bind(&layout.pinned)
    .bind(&layout.more)
    .fetch_one(conn)
    .await?)
}

pub(crate) async fn remove(pool: &PgPool, owner: Uuid) -> Result<()> {
    sqlx::query("DELETE FROM omz.ui_sidebars WHERE owner = $1")
        .bind(owner)
        .execute(pool)
        .await?;
    Ok(())
}
