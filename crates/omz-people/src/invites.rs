//! Invite links: `https://<server>/join/<token>` signs a new person in once and makes them choose a password.
//!
//! Only the SHA-256 of the token is stored. The link's one-time password is derived from the token, so
//! nothing stores it and Keycloak never holds it: an expired, used or revoked link signs nobody in.

use std::collections::HashMap;

use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use chrono::{DateTime, Duration, Utc};
use omz_core::config::Secret;
use omz_core::{Actor, AppState, Error, Result, audit};
use omz_identity::kc::{Keycloak, UserPatch};
use serde_json::json;
use sqlx::{FromRow, PgConnection, PgPool};
use uuid::Uuid;

use crate::emails;
use crate::model::{
    AcceptInvite, InviteOptions, InviteState, InviteStatus, InviteView, IssuedInvite, Person,
};
use crate::store;
use crate::validation::normalize_email;

pub(crate) const DEFAULT_DAYS: u32 = 7;
pub(crate) const MAX_DAYS: u32 = 30;

#[derive(Debug, Clone, FromRow)]
struct WaitingRow {
    person_id: Uuid,
    id: Uuid,
    email_editable: bool,
    created_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, FromRow)]
struct InviteRow {
    id: Uuid,
    person_id: Uuid,
    email_editable: bool,
    created_by: Option<Uuid>,
    expires_at: DateTime<Utc>,
    used_at: Option<DateTime<Utc>>,
    revoked_at: Option<DateTime<Utc>>,
}

/// Days a new link works, checked.
pub(crate) fn days(options: &InviteOptions) -> Result<u32> {
    let days = options.expires_in_days.unwrap_or(DEFAULT_DAYS);
    if (1..=MAX_DAYS).contains(&days) {
        Ok(days)
    } else {
        Err(Error::BadRequest {
            code: "invalid_expiry",
            message: format!("an invite link works for 1 to {MAX_DAYS} days"),
        })
    }
}

/// The link of `token` on the server at `origin`.
pub(crate) fn link(origin: &str, token: &str) -> String {
    format!("{}/join/{token}", origin.trim_end_matches('/'))
}

/// The host part of `origin`, as the invite page names the server.
pub(crate) fn host(origin: &str) -> String {
    let rest = origin.split_once("://").map_or(origin, |(_, rest)| rest);
    rest.trim_end_matches('/').to_owned()
}

/// Makes a new invite link for a person who has not joined; any earlier link stops working.
pub(crate) async fn issue(
    state: &AppState,
    actor: &Actor,
    headers: &HeaderMap,
    person_id: Uuid,
    options: &InviteOptions,
) -> Result<IssuedInvite> {
    let days = days(options)?;
    let pool = state.db()?.pool();
    let person = store::find_person(pool, person_id).await?;
    if !person.active {
        return Err(Error::Conflict {
            code: "person_inactive",
            message: format!("{} is deactivated", person.name),
        });
    }
    if person.joined_at.is_some() {
        return Err(Error::Conflict {
            code: "already_joined",
            message: format!("{} has already joined", person.name),
        });
    }
    let origin = omz_identity::public_origin(state, headers).await?;
    let token = omz_identity::random_token("")?;
    let id = Uuid::now_v7();
    let email_editable = options.email_editable.unwrap_or(false);
    let expires_at = Utc::now() + Duration::days(i64::from(days));
    let mut tx = pool.begin().await?;
    let replaced = revoke_open(&mut tx, person_id).await?;
    sqlx::query(
        "INSERT INTO omz.people_invites (id, person_id, token_hash, email_editable, created_by, expires_at) \
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(id)
    .bind(person_id)
    .bind(omz_identity::token_hash(&token))
    .bind(email_editable)
    .bind(actor.person())
    .bind(expires_at)
    .execute(&mut *tx)
    .await?;
    audit::record(
        &mut *tx,
        actor,
        "people.invite_create",
        &format!("person:{person_id}"),
        &json!({"invite_id": id, "expires_at": expires_at, "email_editable": email_editable, "replaced": replaced}),
    )
    .await?;
    tx.commit().await?;
    Ok(IssuedInvite {
        id,
        url: link(&origin, &token),
        email_editable,
        expires_at,
    })
}

async fn revoke_open(conn: &mut PgConnection, person_id: Uuid) -> Result<u64> {
    Ok(sqlx::query(
        "UPDATE omz.people_invites SET revoked_at = now() \
         WHERE person_id = $1 AND used_at IS NULL AND revoked_at IS NULL",
    )
    .bind(person_id)
    .execute(&mut *conn)
    .await?
    .rows_affected())
}

/// Withdraws the person's waiting invite link.
pub(crate) async fn revoke(state: &AppState, actor: &Actor, person_id: Uuid) -> Result<()> {
    let mut tx = state.db()?.pool().begin().await?;
    if revoke_open(&mut tx, person_id).await? == 0 {
        return Err(Error::NotFound { what: "invite" });
    }
    audit::record(
        &mut *tx,
        actor,
        "people.invite_revoke",
        &format!("person:{person_id}"),
        &serde_json::Value::Null,
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

fn gone(code: &'static str, message: &str, hint: &'static str) -> Error {
    Error::Domain {
        status: StatusCode::GONE,
        code,
        message: message.to_owned(),
        hint,
    }
}

const ASK_AGAIN: &str = "Ask the person who invited you for a new link.";

/// `Ok` while the invite link works; else why it does not: used, replaced or withdrawn, or expired.
fn check(row: &InviteRow, person: &Person, now: DateTime<Utc>) -> Result<()> {
    if row.used_at.is_some() {
        Err(gone(
            "invite_used",
            "this invite link was already used",
            "Sign in with your email and the password you chose.",
        ))
    } else if row.revoked_at.is_some() || !person.active {
        Err(gone(
            "invite_revoked",
            "this invite link was replaced or withdrawn",
            ASK_AGAIN,
        ))
    } else if row.expires_at <= now {
        Err(gone(
            "invite_expired",
            "this invite link expired",
            ASK_AGAIN,
        ))
    } else {
        Ok(())
    }
}

/// The invite of `token` and its person, while the link works.
async fn find_open(pool: &PgPool, token: &Secret) -> Result<(InviteRow, Person)> {
    let row: InviteRow = sqlx::query_as(
        "SELECT id, person_id, email_editable, created_by, expires_at, used_at, revoked_at \
         FROM omz.people_invites WHERE token_hash = $1",
    )
    .bind(omz_identity::token_hash(token.expose()))
    .fetch_optional(pool)
    .await?
    .ok_or(Error::NotFound { what: "invite" })?;
    let person = store::find_person(pool, row.person_id).await?;
    check(&row, &person, Utc::now())?;
    Ok((row, person))
}

/// What the invite page shows for `token`.
pub(crate) async fn open(
    state: &AppState,
    headers: &HeaderMap,
    token: &Secret,
) -> Result<InviteView> {
    let pool = state.db()?.pool();
    let (row, person) = find_open(pool, token).await?;
    let invited_by = match row.created_by {
        Some(id) => store::find_person(pool, id).await.ok().map(|p| p.name),
        None => None,
    };
    let origin = omz_identity::public_origin(state, headers).await?;
    Ok(InviteView {
        name: person.name,
        email: person.email,
        email_editable: row.email_editable,
        expires_at: row.expires_at,
        server: host(&origin),
        invited_by,
        password: omz_identity::invite_password(token.expose()),
    })
}

/// The email the person keeps: theirs, or the one they typed when the invite allows it.
fn chosen_email(row: &InviteRow, person: &Person, typed: Option<&str>) -> Result<Option<String>> {
    let Some(typed) = typed else {
        return Ok(None);
    };
    let email = normalize_email(typed)?;
    if email.eq_ignore_ascii_case(&person.email) {
        return Ok(None);
    }
    if !row.email_editable {
        return Err(Error::BadRequest {
            code: "email_locked",
            message: "this invite does not let you change the email".to_owned(),
        });
    }
    Ok(Some(email))
}

/// Signs the person in with the link, after they chose their own password; the link is used up.
pub(crate) async fn accept(state: &AppState, request: &AcceptInvite) -> Result<Response> {
    let pool = state.db()?.pool();
    let (row, person) = find_open(pool, &request.token).await?;
    let expected = omz_identity::invite_password(request.token.expose());
    if !omz_identity::same_secret(&expected, request.password.expose()) {
        return Err(Error::Unauthorized);
    }
    let new_email = chosen_email(&row, &person, request.email.as_deref())?;
    if let Some(email) = &new_email {
        emails::ensure_free(state, &mut *pool.acquire().await?, email).await?;
    }
    let Some(new_password) = &request.new_password else {
        return Err(Error::Domain {
            status: StatusCode::FORBIDDEN,
            code: "password_change_required",
            message: "choose your own password to finish".to_owned(),
            hint: "Send the request again with new_password.",
        });
    };
    omz_identity::check_new_password("new_password", new_password.expose())?;
    claim(pool, row.id).await?;
    if let Err(error) = set_up_account(state, &person, new_email.as_deref(), new_password).await {
        unclaim(pool, row.id).await?;
        return Err(error);
    }
    record_join(pool, &person, &row, new_email.as_deref()).await?;
    omz_identity::sign_in(state, person.id).await
}

/// Marks the link used, once: a second accept of the same link gets 410.
async fn claim(pool: &PgPool, id: Uuid) -> Result<()> {
    let claimed = sqlx::query(
        "UPDATE omz.people_invites SET used_at = now() \
         WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()",
    )
    .bind(id)
    .execute(pool)
    .await?;
    if claimed.rows_affected() == 0 {
        return Err(gone(
            "invite_used",
            "this invite link was already used",
            "Sign in with your email and the password you chose.",
        ));
    }
    Ok(())
}

async fn unclaim(pool: &PgPool, id: Uuid) -> Result<()> {
    sqlx::query("UPDATE omz.people_invites SET used_at = NULL WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Keycloak's side: the new email when there is one, then the person's own password.
async fn set_up_account(
    state: &AppState,
    person: &Person,
    new_email: Option<&str>,
    password: &Secret,
) -> Result<()> {
    let kc = Keycloak::new(state).await?;
    if let Some(email) = new_email {
        let patch = UserPatch {
            email: Some(email.to_owned()),
            ..UserPatch::default()
        };
        let updated = kc.update_user(person.id, &patch).await;
        if let Err(Error::Conflict { .. }) = updated {
            return Err(emails::taken(email));
        }
        updated?;
    }
    kc.set_password(person.id, password).await?;
    omz_identity::forget_user(person.id);
    Ok(())
}

async fn record_join(
    pool: &PgPool,
    person: &Person,
    row: &InviteRow,
    new_email: Option<&str>,
) -> Result<()> {
    let mut tx = pool.begin().await?;
    let actor = Actor::User {
        id: person.id,
        email: new_email.unwrap_or(&person.email).to_owned(),
        roles: Vec::new(),
    };
    if let Some(email) = new_email {
        emails::set_primary_row(&mut tx, person.id, email).await?;
        emails::record_primary_change(&mut tx, &actor, person.id, &person.email, email).await?;
    }
    sqlx::query("UPDATE omz.people SET joined_at = now(), updated_at = now() WHERE id = $1")
        .bind(person.id)
        .execute(&mut *tx)
        .await?;
    audit::record(
        &mut *tx,
        &actor,
        "people.invite_accept",
        &format!("person:{}", person.id),
        &json!({"invite_id": row.id, "email_changed": new_email.is_some()}),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// The waiting invite of each person who has not joined.
pub(crate) async fn fill(pool: &PgPool, people: &mut [Person]) -> Result<()> {
    let ids: Vec<Uuid> = people
        .iter()
        .filter(|person| person.joined_at.is_none())
        .map(|person| person.id)
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let rows: Vec<WaitingRow> = sqlx::query_as(
        "SELECT DISTINCT ON (person_id) person_id, id, email_editable, created_at, expires_at \
         FROM omz.people_invites WHERE person_id = ANY($1) AND used_at IS NULL AND revoked_at IS NULL \
         ORDER BY person_id, created_at DESC",
    )
    .bind(&ids)
    .fetch_all(pool)
    .await?;
    let now = Utc::now();
    let mut found: HashMap<Uuid, InviteStatus> = rows
        .into_iter()
        .map(|row| {
            let state = if row.expires_at > now {
                InviteState::Open
            } else {
                InviteState::Expired
            };
            (
                row.person_id,
                InviteStatus {
                    id: row.id,
                    state,
                    email_editable: row.email_editable,
                    created_at: row.created_at,
                    expires_at: row.expires_at,
                },
            )
        })
        .collect();
    for person in people {
        person.invite = found.remove(&person.id);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use chrono::{Duration, Utc};
    use uuid::Uuid;

    use super::{InviteRow, check, chosen_email, days, host, link};
    use crate::model::{InviteOptions, Person, ProfileRow};

    fn person() -> Person {
        let row = ProfileRow {
            id: Uuid::now_v7(),
            email: "lin@example.com".to_owned(),
            name: "Lin".to_owned(),
            title: None,
            department_id: None,
            manager_id: None,
            phone: None,
            location: None,
            timezone: None,
            pronouns: None,
            bio: None,
            status_text: None,
            status_emoji: None,
            start_date: None,
            provisioning_status: "ready".to_owned(),
            active: true,
            joined_at: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };
        Person::from_row(row)
    }

    fn row() -> InviteRow {
        InviteRow {
            id: Uuid::now_v7(),
            person_id: Uuid::now_v7(),
            email_editable: false,
            created_by: None,
            expires_at: Utc::now() + Duration::days(1),
            used_at: None,
            revoked_at: None,
        }
    }

    fn code(result: omz_core::Result<()>) -> &'static str {
        match result {
            Ok(()) => "ok",
            Err(omz_core::Error::Domain { code, .. }) => code,
            Err(other) => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn links_last_one_to_thirty_days() {
        let with = |days| InviteOptions {
            expires_in_days: days,
            email_editable: None,
        };
        assert_eq!(days(&with(None)).unwrap(), 7);
        assert_eq!(days(&with(Some(1))).unwrap(), 1);
        assert_eq!(days(&with(Some(30))).unwrap(), 30);
        assert!(days(&with(Some(0))).is_err());
        assert!(days(&with(Some(31))).is_err());
    }

    #[test]
    fn links_point_at_the_join_page_of_the_server() {
        assert_eq!(
            link("https://work.example.com/", "abc"),
            "https://work.example.com/join/abc"
        );
        assert_eq!(
            link("https://203.0.113.7:7443", "abc"),
            "https://203.0.113.7:7443/join/abc"
        );
        assert_eq!(host("https://203.0.113.7:7443/"), "203.0.113.7:7443");
        assert_eq!(host("work.example.com"), "work.example.com");
    }

    #[test]
    fn used_revoked_and_expired_links_say_why() {
        let now = Utc::now();
        let open = row();
        let active = person();
        let inactive = Person {
            active: false,
            ..person()
        };
        assert_eq!(code(check(&open, &active, now)), "ok");
        let used = InviteRow {
            used_at: Some(now),
            ..open
        };
        assert_eq!(code(check(&used, &active, now)), "invite_used");
        let revoked = InviteRow {
            revoked_at: Some(now),
            ..open
        };
        assert_eq!(code(check(&revoked, &active, now)), "invite_revoked");
        assert_eq!(code(check(&open, &inactive, now)), "invite_revoked");
        let expired = InviteRow {
            expires_at: now,
            ..open
        };
        assert_eq!(code(check(&expired, &active, now)), "invite_expired");
    }

    #[test]
    fn the_email_changes_only_when_the_invite_allows_it() {
        let lin = person();
        let locked = row();
        let editable = InviteRow {
            email_editable: true,
            ..locked
        };
        assert_eq!(chosen_email(&locked, &lin, None).unwrap(), None);
        assert_eq!(
            chosen_email(&locked, &lin, Some(" LIN@example.com ")).unwrap(),
            None
        );
        assert!(matches!(
            chosen_email(&locked, &lin, Some("lin@other.example")),
            Err(omz_core::Error::BadRequest {
                code: "email_locked",
                ..
            })
        ));
        assert_eq!(
            chosen_email(&editable, &lin, Some("Lin@Other.example")).unwrap(),
            Some("lin@other.example".to_owned())
        );
        assert!(chosen_email(&editable, &lin, Some("not an email")).is_err());
    }
}
