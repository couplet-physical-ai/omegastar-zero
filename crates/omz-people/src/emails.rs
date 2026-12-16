//! A person's emails. The primary one is `omz.people.email`; the others live in `omz.people_emails`
//! and in the Keycloak attribute `secondary_emails`, which lets them sign in too.

use std::collections::{BTreeMap, HashMap};

use omz_core::{Actor, AppState, Error, Result, audit};
use omz_identity::kc::{Keycloak, SECONDARY_EMAILS, UserPatch};
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::model::Person;
use crate::store;
use crate::validation::normalize_email;

/// Every person's secondary emails among `ids`, oldest first.
pub(crate) async fn secondary(pool: &PgPool, ids: &[Uuid]) -> Result<HashMap<Uuid, Vec<String>>> {
    let rows: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT person_id, email FROM omz.people_emails \
         WHERE person_id = ANY($1) ORDER BY created_at, email",
    )
    .bind(ids)
    .fetch_all(pool)
    .await?;
    let mut found: HashMap<Uuid, Vec<String>> = HashMap::new();
    for (id, email) in rows {
        found.entry(id).or_default().push(email);
    }
    Ok(found)
}

async fn secondary_of(conn: &mut PgConnection, id: Uuid) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar(
        "SELECT email FROM omz.people_emails WHERE person_id = $1 ORDER BY created_at, email",
    )
    .bind(id)
    .fetch_all(&mut *conn)
    .await?)
}

/// The person `email` belongs to, as primary or secondary email. `email` is lowercased.
pub(crate) async fn owner(conn: &mut PgConnection, email: &str) -> Result<Option<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT id FROM omz.people WHERE lower(email) = $1 \
         UNION ALL SELECT person_id FROM omz.people_emails WHERE email = $1 LIMIT 1",
    )
    .bind(email)
    .fetch_optional(&mut *conn)
    .await?)
}

pub(crate) fn taken(email: &str) -> Error {
    Error::Conflict {
        code: "email_taken",
        message: format!("{email} already belongs to a person"),
    }
}

/// Fails with 409 `email_taken` when `email` is already anyone's, here or in Keycloak.
pub(crate) async fn ensure_free(
    state: &AppState,
    conn: &mut PgConnection,
    email: &str,
) -> Result<()> {
    if owner(conn, email).await?.is_some() {
        return Err(taken(email));
    }
    let kc = Keycloak::new(state).await?;
    if kc.user_by_email(email).await?.is_some() || kc.user_by_alias(email).await?.is_some() {
        return Err(taken(email));
    }
    Ok(())
}

/// Keycloak's copy: the primary email when it changes, and the secondary ones that sign in.
pub(crate) async fn sync_keycloak(
    state: &AppState,
    id: Uuid,
    primary: Option<&str>,
    secondary: &[String],
) -> Result<()> {
    let patch = UserPatch {
        email: primary.map(str::to_owned),
        attributes: Some(BTreeMap::from([(
            SECONDARY_EMAILS.to_owned(),
            secondary.to_vec(),
        )])),
        ..UserPatch::default()
    };
    let result = Keycloak::new(state).await?.update_user(id, &patch).await;
    omz_identity::forget_user(id);
    match (result, primary) {
        (Err(Error::Conflict { .. }), Some(email)) => Err(taken(email)),
        (result, _) => result,
    }
}

fn unique_violation(error: sqlx::Error, email: &str) -> Error {
    if let sqlx::Error::Database(db) = &error
        && db.is_unique_violation()
    {
        taken(email)
    } else {
        error.into()
    }
}

/// Adds `raw` to the person's secondary emails.
pub(crate) async fn add(state: &AppState, actor: &Actor, id: Uuid, raw: &str) -> Result<()> {
    let email = normalize_email(raw)?;
    let pool = state.db()?.pool();
    store::find_person(pool, id).await?;
    let mut tx = pool.begin().await?;
    ensure_free(state, &mut tx, &email).await?;
    sqlx::query("INSERT INTO omz.people_emails (email, person_id) VALUES ($1, $2)")
        .bind(&email)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(|error| unique_violation(error, &email))?;
    let secondary = secondary_of(&mut tx, id).await?;
    sync_keycloak(state, id, None, &secondary).await?;
    audit::record(
        &mut *tx,
        actor,
        "people.email_add",
        &format!("person:{id}"),
        &json!({"email": email}),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Removes one of the person's secondary emails; the primary one cannot go.
pub(crate) async fn remove(state: &AppState, actor: &Actor, id: Uuid, raw: &str) -> Result<()> {
    let email = raw.trim().to_lowercase();
    let pool = state.db()?.pool();
    let person = store::find_person(pool, id).await?;
    if person.email.eq_ignore_ascii_case(&email) {
        return Err(primary_stays());
    }
    let mut tx = pool.begin().await?;
    let removed = sqlx::query("DELETE FROM omz.people_emails WHERE person_id = $1 AND email = $2")
        .bind(id)
        .bind(&email)
        .execute(&mut *tx)
        .await?;
    if removed.rows_affected() == 0 {
        return Err(Error::NotFound { what: "email" });
    }
    let secondary = secondary_of(&mut tx, id).await?;
    sync_keycloak(state, id, None, &secondary).await?;
    audit::record(
        &mut *tx,
        actor,
        "people.email_remove",
        &format!("person:{id}"),
        &json!({"email": email}),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

fn primary_stays() -> Error {
    Error::Conflict {
        code: "primary_email",
        message: "the primary email cannot be removed; make another email primary first".to_owned(),
    }
}

/// Makes one of the person's secondary emails the primary one; the old primary becomes secondary.
pub(crate) async fn make_primary(
    state: &AppState,
    actor: &Actor,
    id: Uuid,
    raw: &str,
) -> Result<()> {
    let email = raw.trim().to_lowercase();
    let pool = state.db()?.pool();
    let person = store::find_person(pool, id).await?;
    if person.email.eq_ignore_ascii_case(&email) {
        return Ok(());
    }
    let old = person.email.to_lowercase();
    let mut tx = pool.begin().await?;
    let moved = sqlx::query("DELETE FROM omz.people_emails WHERE person_id = $1 AND email = $2")
        .bind(id)
        .bind(&email)
        .execute(&mut *tx)
        .await?;
    if moved.rows_affected() == 0 {
        return Err(Error::NotFound { what: "email" });
    }
    sqlx::query("INSERT INTO omz.people_emails (email, person_id) VALUES ($1, $2)")
        .bind(&old)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(|error| unique_violation(error, &old))?;
    set_primary_row(&mut tx, id, &email).await?;
    let secondary = secondary_of(&mut tx, id).await?;
    sync_keycloak(state, id, Some(&email), &secondary).await?;
    record_primary_change(&mut tx, actor, id, &old, &email).await?;
    tx.commit().await?;
    Ok(())
}

/// The audit entry of a new primary email; services that follow people get it as `person.updated`.
pub(crate) async fn record_primary_change(
    conn: &mut PgConnection,
    actor: &Actor,
    id: Uuid,
    from: &str,
    to: &str,
) -> Result<()> {
    audit::record(
        &mut *conn,
        actor,
        "people.email_primary",
        &format!("person:{id}"),
        &json!({"fields": ["email"], "from": from, "to": to}),
    )
    .await?;
    Ok(())
}

pub(crate) async fn set_primary_row(conn: &mut PgConnection, id: Uuid, email: &str) -> Result<()> {
    sqlx::query("UPDATE omz.people SET email = $2, updated_at = now() WHERE id = $1")
        .bind(id)
        .bind(email)
        .execute(&mut *conn)
        .await
        .map_err(|error| unique_violation(error, email))?;
    Ok(())
}

/// Fills `secondary_emails` of each person.
pub(crate) async fn fill(pool: &PgPool, people: &mut [Person]) -> Result<()> {
    let ids: Vec<Uuid> = people.iter().map(|person| person.id).collect();
    let mut found = secondary(pool, &ids).await?;
    for person in people {
        person.secondary_emails = found.remove(&person.id).unwrap_or_default();
    }
    Ok(())
}
