//! Asking: one pending request per person and page, its level and message updated by a new ask; the page's
//! admins hear about it. A missing, hidden, personal or trashed page, or a level already held, does nothing.

use omz_core::{AppState, Error, Result};
use serde_json::{Map, json};
use uuid::Uuid;

use super::{AskIn, MAX_MESSAGE_CHARS};
use crate::caller::{Caller, Level};
use crate::db::{self, acl};
use crate::m3::notify::{self, Kind, Outgoing};

struct Target {
    space_id: Uuid,
    acl_id: Uuid,
    space_acl: Uuid,
}

/// `POST /pages/{id}/access-requests`.
pub async fn ask(state: &AppState, caller: &Caller, page: Uuid, input: &AskIn) -> Result<()> {
    if input.level == Level::Admin {
        return Err(bad("level is view, comment or edit"));
    }
    let message = input.message.trim();
    if message.chars().count() > MAX_MESSAGE_CHARS {
        return Err(bad("message is at most 1000 characters"));
    }
    let Some(target) = target(state, page).await? else {
        return Ok(());
    };
    let held = match acl::page(state, caller, page).await {
        Ok(access) => Some(access.level),
        Err(Error::NotFound { .. }) => None,
        Err(error) => return Err(error),
    };
    if held.is_some_and(|level| level >= input.level) {
        return Ok(());
    }
    let mut tx = db::begin(state).await?;
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO omz.docs_access_requests (page_id, space_id, person_id, level, message) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (page_id, person_id) WHERE status = 'pending' \
         DO UPDATE SET level = EXCLUDED.level, message = EXCLUDED.message RETURNING id",
    )
    .bind(page)
    .bind(target.space_id)
    .bind(caller.person_id())
    .bind(input.level.rank())
    .bind(message)
    .fetch_one(&mut *tx)
    .await?;
    let mut data = Map::new();
    data.insert("page_id".to_owned(), json!(page));
    data.insert("level".to_owned(), json!(input.level.name()));
    db::audit(
        &mut tx,
        caller,
        "doc_access_request.created",
        &format!("access_request:{id}"),
        data,
    )
    .await?;
    tx.commit().await?;
    let admins = admins(state, &target).await?;
    let excerpt = notify::excerpt(message);
    let items = admins
        .into_iter()
        .map(|admin| {
            let mut item = Outgoing::new(admin, Kind::AccessRequest, page);
            item.excerpt.clone_from(&excerpt);
            item.data.insert("request_id".to_owned(), json!(id));
            item.data
                .insert("level".to_owned(), json!(input.level.name()));
            item
        })
        .collect();
    notify::send(state, caller, items).await?;
    Ok(())
}

fn bad(message: &str) -> Error {
    Error::BadRequest {
        code: "bad_request",
        message: message.to_owned(),
    }
}

/// The page in a shared space, not trashed, whoever asks.
async fn target(state: &AppState, page: Uuid) -> Result<Option<Target>> {
    let row: Option<(Uuid, Uuid, Uuid)> = sqlx::query_as(
        "SELECT p.space_id, p.acl_id, s.acl_id FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
         WHERE p.id = $1 AND p.deleted_at IS NULL AND s.deleted_at IS NULL AND s.shared",
    )
    .bind(page)
    .fetch_optional(state.db()?.pool())
    .await?;
    Ok(row.map(|(space_id, acl_id, space_acl)| Target {
        space_id,
        acl_id,
        space_acl,
    }))
}

/// Active people the page's or its space's access list names by person key at admin level.
async fn admins(state: &AppState, target: &Target) -> Result<Vec<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT DISTINCT x.id FROM omz.docs_acl_grants g JOIN omz.people x ON x.id = omz.docs_principal_id(g.principal) \
         WHERE g.acl_id = ANY($1) AND g.principal LIKE 'person:%' AND g.level = 4 AND x.active ORDER BY x.id",
    )
    .bind(vec![target.acl_id, target.space_acl])
    .fetch_all(state.db()?.pool())
    .await?)
}
