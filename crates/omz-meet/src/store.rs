//! Room records in `omz.meet_rooms`. A Jitsi room exists only while people are in it;
//! the record keeps its name, title, schedule and guest setting between calls.

use chrono::{DateTime, Utc};
use omz_core::{Error, Result};
use sqlx::error::ErrorKind;
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

const COLUMNS: &str =
    "id, slug, title, created_by, guests_allowed, starts_at, ends_at, created_at, updated_at";

#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub(crate) struct RoomRow {
    pub(crate) id: Uuid,
    pub(crate) slug: String,
    pub(crate) title: String,
    pub(crate) created_by: Uuid,
    pub(crate) guests_allowed: bool,
    pub(crate) starts_at: Option<DateTime<Utc>>,
    pub(crate) ends_at: Option<DateTime<Utc>>,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NewRoom {
    pub(crate) slug: String,
    pub(crate) title: String,
    pub(crate) created_by: Uuid,
    pub(crate) guests_allowed: bool,
    pub(crate) starts_at: Option<DateTime<Utc>>,
    pub(crate) ends_at: Option<DateTime<Utc>>,
}

/// Fields to change; `Some(None)` clears a time.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[expect(
    clippy::option_option,
    reason = "a PATCH tells an omitted time from one cleared with null"
)]
pub(crate) struct Patch {
    pub(crate) title: Option<String>,
    pub(crate) guests_allowed: Option<bool>,
    pub(crate) starts_at: Option<Option<DateTime<Utc>>>,
    pub(crate) ends_at: Option<Option<DateTime<Utc>>>,
}

/// What a room name refers to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Named {
    Room(Box<RoomRow>),
    /// Only deleted records have this name: joining is refused.
    Deleted,
    /// No record, such as a call that chat's video button started.
    Unknown,
}

/// The `status` filter of the room list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum When {
    Scheduled,
    Ended,
    /// Rooms with people in them now, by name.
    Live,
}

impl When {
    fn as_str(self) -> &'static str {
        match self {
            Self::Scheduled => "scheduled",
            Self::Ended => "ended",
            Self::Live => "live",
        }
    }
}

fn slug_taken(error: sqlx::Error) -> Error {
    if let sqlx::Error::Database(db) = &error
        && db.kind() == ErrorKind::UniqueViolation
    {
        return Error::Conflict {
            code: "slug_taken",
            message: "another meeting already has this name".to_owned(),
        };
    }
    Error::Db(error)
}

pub(crate) async fn insert(pool: &PgPool, room: &NewRoom) -> Result<RoomRow> {
    sqlx::query_as::<_, RoomRow>(sqlx::AssertSqlSafe(format!(
        "INSERT INTO omz.meet_rooms (id, slug, title, created_by, guests_allowed, starts_at, ends_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING {COLUMNS}"
    )))
    .bind(Uuid::now_v7())
    .bind(&room.slug)
    .bind(&room.title)
    .bind(room.created_by)
    .bind(room.guests_allowed)
    .bind(room.starts_at)
    .bind(room.ends_at)
    .fetch_one(pool)
    .await
    .map_err(slug_taken)
}

pub(crate) async fn get(pool: &PgPool, id: Uuid) -> Result<Option<RoomRow>> {
    Ok(sqlx::query_as::<_, RoomRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS} FROM omz.meet_rooms WHERE id = $1 AND deleted_at IS NULL"
    )))
    .bind(id)
    .fetch_optional(pool)
    .await?)
}

pub(crate) async fn named(pool: &PgPool, slug: &str) -> Result<Named> {
    let live = sqlx::query_as::<_, RoomRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS} FROM omz.meet_rooms WHERE slug = $1 AND deleted_at IS NULL"
    )))
    .bind(slug)
    .fetch_optional(pool)
    .await?;
    if let Some(room) = live {
        return Ok(Named::Room(Box::new(room)));
    }
    let deleted: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM omz.meet_rooms WHERE slug = $1 AND deleted_at IS NOT NULL)",
    )
    .bind(slug)
    .fetch_one(pool)
    .await?;
    Ok(if deleted {
        Named::Deleted
    } else {
        Named::Unknown
    })
}

/// Filters and keyset of a list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Filter {
    pub(crate) when: Option<When>,
    pub(crate) now: DateTime<Utc>,
    /// Room names with people in them, for [`When::Live`].
    pub(crate) live: Vec<String>,
    /// `(created_at, id)` of the last row of the previous page.
    pub(crate) after: Option<(DateTime<Utc>, Uuid)>,
    pub(crate) fetch: i64,
}

/// Rooms, newest first.
pub(crate) async fn list(pool: &PgPool, filter: &Filter) -> Result<Vec<RoomRow>> {
    let (after_at, after_id) = filter.after.unzip();
    Ok(sqlx::query_as::<_, RoomRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS} FROM omz.meet_rooms WHERE deleted_at IS NULL \
         AND ($1::timestamptz IS NULL OR (created_at, id) < ($1, $2)) \
         AND ($3::text IS NULL \
              OR ($3 = 'scheduled' AND starts_at > $4) \
              OR ($3 = 'ended' AND ends_at <= $4) \
              OR ($3 = 'live' AND slug = ANY($5))) \
         ORDER BY created_at DESC, id DESC LIMIT $6"
    )))
    .bind(after_at)
    .bind(after_id)
    .bind(filter.when.map(When::as_str))
    .bind(filter.now)
    .bind(&filter.live)
    .bind(filter.fetch)
    .fetch_all(pool)
    .await?)
}

pub(crate) async fn update(pool: &PgPool, id: Uuid, patch: &Patch) -> Result<Option<RoomRow>> {
    Ok(sqlx::query_as::<_, RoomRow>(sqlx::AssertSqlSafe(format!(
        "UPDATE omz.meet_rooms SET \
           title = COALESCE($2, title), \
           guests_allowed = COALESCE($3, guests_allowed), \
           starts_at = CASE WHEN $4 THEN $5 ELSE starts_at END, \
           ends_at = CASE WHEN $6 THEN $7 ELSE ends_at END, \
           updated_at = now() \
         WHERE id = $1 AND deleted_at IS NULL RETURNING {COLUMNS}"
    )))
    .bind(id)
    .bind(&patch.title)
    .bind(patch.guests_allowed)
    .bind(patch.starts_at.is_some())
    .bind(patch.starts_at.flatten())
    .bind(patch.ends_at.is_some())
    .bind(patch.ends_at.flatten())
    .fetch_optional(pool)
    .await?)
}

/// Marks the room deleted; its name then refuses joins.
pub(crate) async fn delete(pool: &PgPool, id: Uuid) -> Result<bool> {
    let done = sqlx::query(
        "UPDATE omz.meet_rooms SET deleted_at = now(), updated_at = now() \
         WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(id)
    .execute(pool)
    .await?;
    Ok(done.rows_affected() == 1)
}
