use omz_core::{Error, ListQuery, Page, Result};
use sqlx::{AssertSqlSafe, FromRow, PgConnection, PgPool};
use uuid::Uuid;

use crate::model::{Person, ProfileRow, UpdatePerson};

const PROFILE_COLUMNS: &str = "id, email, name, title, department_id, manager_id, phone, location, timezone, pronouns, bio, status_text, status_emoji, start_date, provisioning_status, active, joined_at, created_at, updated_at";

#[derive(Debug, Clone)]
pub(crate) struct ListFilters<'a> {
    pub search: Option<&'a str>,
    pub department_id: Option<Uuid>,
    pub manager_id: Option<Uuid>,
    pub active: Option<bool>,
    pub member_ids: Option<&'a [Uuid]>,
}

#[derive(Debug, Clone, FromRow)]
pub(crate) struct Photo {
    pub bytes: Option<Vec<u8>>,
    pub content_type: Option<String>,
    pub version: i32,
    pub name: String,
}

pub(crate) async fn find(conn: &mut PgConnection, id: Uuid) -> Result<Option<ProfileRow>> {
    let sql = AssertSqlSafe(format!(
        "SELECT {PROFILE_COLUMNS} FROM omz.people WHERE id = $1"
    ));
    Ok(sqlx::query_as::<_, ProfileRow>(sql)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?)
}

pub(crate) async fn find_person(pool: &PgPool, id: Uuid) -> Result<Person> {
    let mut conn = pool.acquire().await?;
    let row = find(&mut conn, id)
        .await?
        .ok_or(Error::NotFound { what: "person" })?;
    Ok(Person::from_row(row))
}

pub(crate) async fn list(
    pool: &PgPool,
    query: &ListQuery,
    filters: ListFilters<'_>,
) -> Result<Page<Person>> {
    let cursor = query.cursor_key::<Uuid>()?;
    let search = filters
        .search
        .map(|term| format!("%{}%", escape_like(term)));
    let sql = AssertSqlSafe(format!(
        "SELECT {PROFILE_COLUMNS} FROM omz.people \
         WHERE ($1::uuid IS NULL OR id > $1) \
           AND ($2::text IS NULL OR name ILIKE $2 ESCAPE E'\\\\' OR email ILIKE $2 ESCAPE E'\\\\' OR title ILIKE $2 ESCAPE E'\\\\' \
                OR EXISTS (SELECT 1 FROM omz.people_emails e WHERE e.person_id = omz.people.id AND e.email ILIKE $2 ESCAPE E'\\\\')) \
           AND ($3::uuid IS NULL OR department_id = $3) \
           AND ($4::uuid IS NULL OR manager_id = $4) \
           AND ($5::boolean IS NULL OR active = $5) \
           AND ($6::uuid[] IS NULL OR id = ANY($6)) \
         ORDER BY id ASC LIMIT $7"
    ));
    let rows = sqlx::query_as::<_, ProfileRow>(sql)
        .bind(cursor)
        .bind(search)
        .bind(filters.department_id)
        .bind(filters.manager_id)
        .bind(filters.active)
        .bind(filters.member_ids)
        .bind(query.fetch())
        .fetch_all(pool)
        .await?;
    Page::from_rows(
        rows.into_iter().map(Person::from_row).collect(),
        query,
        |person| person.id,
    )
}

fn escape_like(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ProfileInsert<'a> {
    pub id: Uuid,
    pub email: &'a str,
    pub name: &'a str,
    pub title: Option<&'a str>,
    pub department_id: Option<Uuid>,
    pub manager_id: Option<Uuid>,
    /// Added with a password, so already able to sign in; otherwise invited.
    pub joined: bool,
}

pub(crate) async fn insert(conn: &mut PgConnection, profile: ProfileInsert<'_>) -> Result<()> {
    sqlx::query(
        "INSERT INTO omz.people (id, email, name, title, department_id, manager_id, joined_at) \
         VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7 THEN now() END)",
    )
    .bind(profile.id)
    .bind(profile.email)
    .bind(profile.name)
    .bind(profile.title)
    .bind(profile.department_id)
    .bind(profile.manager_id)
    .bind(profile.joined)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

pub(crate) async fn update(conn: &mut PgConnection, id: Uuid, update: &UpdatePerson) -> Result<()> {
    sqlx::query(
        "UPDATE omz.people SET \
         name = COALESCE($2, name), title = COALESCE($3, title), \
         department_id = CASE WHEN $4 THEN $5 ELSE department_id END, \
         manager_id = CASE WHEN $6 THEN $7 ELSE manager_id END, \
         phone = COALESCE($8, phone), location = COALESCE($9, location), \
         timezone = COALESCE($10, timezone), pronouns = COALESCE($11, pronouns), \
         bio = COALESCE($12, bio), status_text = COALESCE($13, status_text), \
         status_emoji = COALESCE($14, status_emoji), start_date = COALESCE($15, start_date), \
         updated_at = now() WHERE id = $1",
    )
    .bind(id)
    .bind(&update.name)
    .bind(&update.title)
    .bind(update.department_id.is_some())
    .bind(update.department_id.flatten())
    .bind(update.manager_id.is_some())
    .bind(update.manager_id.flatten())
    .bind(&update.phone)
    .bind(&update.location)
    .bind(&update.timezone)
    .bind(&update.pronouns)
    .bind(&update.bio)
    .bind(&update.status_text)
    .bind(&update.status_emoji)
    .bind(update.start_date)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

pub(crate) async fn deactivate(conn: &mut PgConnection, id: Uuid) -> Result<()> {
    sqlx::query("UPDATE omz.people SET active = false, updated_at = now() WHERE id = $1")
        .bind(id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Deletes the profile row. Emails and invites go with it.
/// Reports keep a blank manager, and teams and departments a blank lead.
pub(crate) async fn delete(conn: &mut PgConnection, id: Uuid) -> Result<()> {
    let deleted = sqlx::query("DELETE FROM omz.people WHERE id = $1")
        .bind(id)
        .execute(&mut *conn)
        .await?
        .rows_affected();
    if deleted == 0 {
        return Err(Error::NotFound { what: "person" });
    }
    Ok(())
}

pub(crate) async fn provisioning_status(
    conn: &mut PgConnection,
    id: Uuid,
    status: &str,
) -> Result<()> {
    sqlx::query("UPDATE omz.people SET provisioning_status = $2, updated_at = now() WHERE id = $1")
        .bind(id)
        .bind(status)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

pub(crate) async fn photo(conn: &mut PgConnection, id: Uuid) -> Result<Photo> {
    sqlx::query_as::<_, Photo>(
        "SELECT photo AS bytes, photo_content_type AS content_type, \
         photo_version AS version, name FROM omz.people WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(Error::NotFound { what: "person" })
}

pub(crate) async fn set_photo(
    conn: &mut PgConnection,
    id: Uuid,
    bytes: &[u8],
    content_type: &str,
) -> Result<i32> {
    let version: i32 = sqlx::query_scalar(
        "UPDATE omz.people SET photo = $2, photo_content_type = $3, \
         photo_version = photo_version + 1, updated_at = now() WHERE id = $1 RETURNING photo_version",
    )
    .bind(id)
    .bind(bytes)
    .bind(content_type)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(Error::NotFound { what: "person" })?;
    Ok(version)
}

pub(crate) async fn clear_photo(conn: &mut PgConnection, id: Uuid) -> Result<i32> {
    let version: i32 = sqlx::query_scalar(
        "UPDATE omz.people SET photo = NULL, photo_content_type = NULL, \
         photo_version = photo_version + 1, updated_at = now() WHERE id = $1 RETURNING photo_version",
    )
    .bind(id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(Error::NotFound { what: "person" })?;
    Ok(version)
}

pub(crate) async fn reports(pool: &PgPool, manager_id: Uuid) -> Result<Vec<Person>> {
    let sql = AssertSqlSafe(format!(
        "SELECT {PROFILE_COLUMNS} FROM omz.people \
         WHERE manager_id = $1 AND active = true ORDER BY id ASC"
    ));
    let rows = sqlx::query_as::<_, ProfileRow>(sql)
        .bind(manager_id)
        .fetch_all(pool)
        .await?;
    Ok(rows.into_iter().map(Person::from_row).collect())
}

pub(crate) async fn all(pool: &PgPool) -> Result<Vec<Person>> {
    let sql = AssertSqlSafe(format!(
        "SELECT {PROFILE_COLUMNS} FROM omz.people WHERE active = true ORDER BY id ASC"
    ));
    let rows = sqlx::query_as::<_, ProfileRow>(sql).fetch_all(pool).await?;
    Ok(rows.into_iter().map(Person::from_row).collect())
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum GroupTable {
    Team,
    Department,
}

impl GroupTable {
    fn table(self) -> &'static str {
        match self {
            Self::Team => "omz.people_teams",
            Self::Department => "omz.people_departments",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct GroupMirror<'a> {
    pub id: Uuid,
    pub name: &'a str,
    pub description: Option<&'a str>,
    pub lead_id: Option<Uuid>,
}

pub(crate) async fn upsert_group(
    conn: &mut PgConnection,
    table: GroupTable,
    group: GroupMirror<'_>,
) -> Result<()> {
    let sql = AssertSqlSafe(format!(
        "INSERT INTO {} (id, name, description, lead_id) VALUES ($1, $2, $3, $4) \
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, \
         description = EXCLUDED.description, lead_id = EXCLUDED.lead_id, updated_at = now()",
        table.table()
    ));
    sqlx::query(sql)
        .bind(group.id)
        .bind(group.name)
        .bind(group.description)
        .bind(group.lead_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

pub(crate) async fn ensure_group(
    conn: &mut PgConnection,
    table: GroupTable,
    id: Uuid,
    name: &str,
) -> Result<()> {
    let sql = AssertSqlSafe(format!(
        "INSERT INTO {} (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
        table.table()
    ));
    sqlx::query(sql)
        .bind(id)
        .bind(name)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

pub(crate) async fn group_metadata(
    conn: &mut PgConnection,
    table: GroupTable,
    id: Uuid,
) -> Result<Option<(Option<String>, Option<Uuid>)>> {
    let sql = AssertSqlSafe(format!(
        "SELECT description, lead_id FROM {} WHERE id = $1",
        table.table()
    ));
    Ok(sqlx::query_as(sql)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?)
}

pub(crate) async fn delete_group_mirror(
    conn: &mut PgConnection,
    table: GroupTable,
    id: Uuid,
) -> Result<()> {
    let sql = AssertSqlSafe(format!("DELETE FROM {} WHERE id = $1", table.table()));
    sqlx::query(sql).bind(id).execute(&mut *conn).await?;
    Ok(())
}

pub(crate) async fn update_group_metadata(
    conn: &mut PgConnection,
    table: GroupTable,
    id: Uuid,
    description: Option<&str>,
    lead_id: Option<Uuid>,
) -> Result<()> {
    let sql = AssertSqlSafe(format!(
        "UPDATE {} SET description = $2, lead_id = $3, updated_at = now() WHERE id = $1",
        table.table()
    ));
    let result = sqlx::query(sql)
        .bind(id)
        .bind(description)
        .bind(lead_id)
        .execute(&mut *conn)
        .await?;
    if result.rows_affected() == 0 {
        return Err(Error::NotFound { what: "group" });
    }
    Ok(())
}
