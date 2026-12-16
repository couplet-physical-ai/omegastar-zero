//! Deciding: only pending requests, only by an admin of the page.
//! A grant puts the requester's person key into the page's governing access list,
//! closes the request and tells the requester, all in one transaction.

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use serde_json::{Map, json};
use uuid::Uuid;

use super::{AccessRequest, STALE_INACTIVE, STALE_MOVED, not_found, read};
use crate::caller::{Caller, Level};
use crate::db::acl::{self, PageAccess};
use crate::db::{self, Tx, grants};
use crate::m3::notify::{self, Kind, Outgoing};
use crate::principals::person_key;

struct Request {
    page_id: Uuid,
    space_id: Uuid,
    person_id: Uuid,
    level: i16,
    status: String,
}

fn decided() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_request_decided",
        message: "this access request was already decided".to_owned(),
        hint: "Re-read GET /api/v1/docs/access-requests?status=all; only pending requests can be decided.",
    }
}

fn stale(hint: &'static str) -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_request_stale",
        message: "this access request no longer applies".to_owned(),
        hint,
    }
}

/// The request and the caller's admin access to its page; a request on a page they cannot view is 404.
async fn ready(state: &AppState, caller: &Caller, id: Uuid) -> Result<(Request, PageAccess)> {
    let row: Option<(Option<Uuid>, Uuid, Uuid, i16, String)> = sqlx::query_as(
        "SELECT page_id, space_id, person_id, level, status FROM omz.docs_access_requests WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(state.db()?.pool())
    .await?;
    let Some((Some(page_id), space_id, person_id, level, status)) = row else {
        return Err(not_found());
    };
    let access = match acl::page(state, caller, page_id).await {
        Ok(access) => access,
        Err(Error::NotFound { .. }) => return Err(not_found()),
        Err(error) => return Err(error),
    };
    access.require(Level::Admin)?;
    let request = Request {
        page_id,
        space_id,
        person_id,
        level,
        status,
    };
    if request.status != "pending" {
        return Err(decided());
    }
    Ok((request, access))
}

async fn close(tx: &mut Tx, caller: &Caller, id: Uuid, status: &str, level: Level) -> Result<()> {
    let done = sqlx::query(
        "UPDATE omz.docs_access_requests SET status = $2, level = $3, decided_by = $4 \
         WHERE id = $1 AND status = 'pending'",
    )
    .bind(id)
    .bind(status)
    .bind(level.rank())
    .bind(caller.person_id())
    .execute(&mut **tx)
    .await?;
    if done.rows_affected() == 0 {
        return Err(decided());
    }
    Ok(())
}

async fn audit(
    tx: &mut Tx,
    caller: &Caller,
    action: &str,
    id: Uuid,
    (page, level): (Uuid, Level),
) -> Result<()> {
    let mut data = Map::new();
    data.insert("page_id".to_owned(), json!(page));
    data.insert("level".to_owned(), json!(level.name()));
    db::audit(tx, caller, action, &format!("access_request:{id}"), data).await?;
    Ok(())
}

/// A request whose page left its space, or whose requester left, is stale.
async fn still_applies(state: &AppState, request: &Request, access: &PageAccess) -> Result<()> {
    if access.space_id != request.space_id {
        return Err(stale(STALE_MOVED));
    }
    let active: Option<bool> = sqlx::query_scalar("SELECT active FROM omz.people WHERE id = $1")
        .bind(request.person_id)
        .fetch_optional(state.db()?.pool())
        .await?;
    if active == Some(true) {
        Ok(())
    } else {
        Err(stale(STALE_INACTIVE))
    }
}

/// `list` with `person` at `level` at least.
fn with_person(list: &mut Vec<(String, Level)>, person: Uuid, level: Level) {
    let key = person_key(person);
    match list.iter_mut().find(|(principal, _)| *principal == key) {
        Some((_, held)) => *held = (*held).max(level),
        None => list.push((key, level)),
    }
}

/// `POST /access-requests/{id}/grant`.
pub async fn grant(
    state: &AppState,
    caller: &Caller,
    id: Uuid,
    level: Option<Level>,
) -> Result<AccessRequest> {
    let (request, access) = ready(state, caller, id).await?;
    let level = level
        .or_else(|| Level::from_rank(request.level))
        .unwrap_or(Level::View);
    if level == Level::Admin {
        return Err(Error::BadRequest {
            code: "bad_request",
            message: "level is view, comment or edit".to_owned(),
        });
    }
    still_applies(state, &request, &access).await?;
    let mut told = Outgoing::new(request.person_id, Kind::AccessGranted, request.page_id);
    told.data.insert("level".to_owned(), json!(level.name()));
    told.data.insert("request_id".to_owned(), json!(id));
    let plan = notify::prepare_deferred(state, &[caller.person_id()], vec![told]).await?;
    let mut tx = db::begin(state).await?;
    let held = acl::page_for_update_in(&mut tx, caller, request.page_id).await?;
    held.require(Level::Admin)?;
    if held.space_id != request.space_id {
        return Err(stale(STALE_MOVED));
    }
    acl::hold_for_change(&mut tx, held.acl_id).await?;
    let mut list: Vec<(String, Level)> = sqlx::query_as::<_, (String, i16)>(
        "SELECT principal, level FROM omz.docs_acl_grants WHERE acl_id = $1 ORDER BY principal",
    )
    .bind(held.acl_id)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .filter_map(|(principal, rank)| Level::from_rank(rank).map(|level| (principal, level)))
    .collect();
    with_person(&mut list, request.person_id, level);
    grants::replace(&mut tx, held.acl_id, &list, Some(caller.person_id())).await?;
    close(&mut tx, caller, id, "granted", level).await?;
    let sent = notify::insert_in(&mut tx, caller, &plan).await?;
    audit(
        &mut tx,
        caller,
        "doc_access_request.granted",
        id,
        (request.page_id, level),
    )
    .await?;
    tx.commit().await?;
    notify::announce(state, caller.person_id(), &sent).await;
    read(state, id).await
}

/// `POST /access-requests/{id}/deny`.
pub async fn deny(state: &AppState, caller: &Caller, id: Uuid) -> Result<AccessRequest> {
    let (request, _) = ready(state, caller, id).await?;
    let level = Level::from_rank(request.level).unwrap_or(Level::View);
    let mut tx = db::begin(state).await?;
    acl::page_in(&mut tx, caller, request.page_id)
        .await?
        .require(Level::Admin)?;
    close(&mut tx, caller, id, "denied", level).await?;
    audit(
        &mut tx,
        caller,
        "doc_access_request.denied",
        id,
        (request.page_id, level),
    )
    .await?;
    tx.commit().await?;
    read(state, id).await
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::with_person;
    use crate::caller::Level;
    use crate::principals::person_key;

    #[test]
    fn a_grant_raises_a_held_level_and_never_lowers_it() {
        let a = Uuid::from_u128(0xa);
        let mut list = vec![("everyone".to_owned(), Level::View)];
        with_person(&mut list, a, Level::Comment);
        assert_eq!(list.last(), Some(&(person_key(a), Level::Comment)));
        with_person(&mut list, a, Level::View);
        assert_eq!(list.len(), 2);
        assert_eq!(list.last(), Some(&(person_key(a), Level::Comment)));
        with_person(&mut list, a, Level::Edit);
        assert_eq!(list.last(), Some(&(person_key(a), Level::Edit)));
    }
}
