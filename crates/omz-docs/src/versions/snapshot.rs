//! Snapshots of a page's head (content, title and Yjs state): named ones, the one a writer takes before replacing
//! content, and a restore's. Taken under the page row lock, numbered from the page's counter.

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use serde_json::{Map, Value};
use uuid::Uuid;

use super::{VERSION_COLUMNS, Version, label};
use crate::caller::{Caller, Level};
use crate::db::{self, Tx, acl};
use crate::events;

/// What a snapshot records besides the head.
#[derive(Debug, Clone, Copy)]
pub struct Snap<'a> {
    /// auto | named | restore | agent
    pub kind: &'static str,
    pub label: Option<&'a str>,
    pub restored_from: Option<i32>,
}

/// The snapshot a writer takes before replacing content (`agent` through an agent, else `auto`). None when no label
/// is asked for and the newest version already holds the head.
pub async fn before_write(
    state: &AppState,
    caller: &Caller,
    page: Uuid,
    raw_label: Option<&str>,
) -> Result<Option<i32>> {
    let named = match raw_label.map(str::trim) {
        Some(t) if !t.is_empty() => Some(label(t)?),
        _ => None,
    };
    let snap = Snap {
        kind: if caller.via_agent() { "agent" } else { "auto" },
        label: named.as_deref(),
        restored_from: None,
    };
    let (mut tx, space) = locked(state, caller, page).await?;
    if named.is_none() && latest_holds_head(&mut tx, page).await? {
        return Ok(None);
    }
    let version = take_in(&mut tx, caller, page, &snap).await?;
    tx.commit().await?;
    events::publish_page(state, page, space, "version");
    Ok(Some(version.number))
}

/// A transaction holding `page`'s row lock, `caller` allowed to edit it, and the page's space.
pub(super) async fn locked(state: &AppState, caller: &Caller, page: Uuid) -> Result<(Tx, Uuid)> {
    let mut tx = db::begin(state).await?;
    let access = acl::page_for_update_in(&mut tx, caller, page).await?;
    access.require(Level::Edit)?;
    Ok((tx, access.space_id))
}

async fn latest_holds_head(tx: &mut Tx, page: Uuid) -> Result<bool> {
    let same: Option<bool> = sqlx::query_scalar(
        "SELECT v.content_json = p.content_json AND v.title = p.title \
         FROM omz.docs_pages p JOIN omz.docs_page_versions v ON v.page_id = p.id \
         WHERE p.id = $1 ORDER BY v.number DESC LIMIT 1",
    )
    .bind(page)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(same.unwrap_or(false))
}

/// Inserts the snapshot of `page`'s head as it is in `tx` (whose caller holds the row lock).
pub(super) async fn take_in(
    tx: &mut Tx,
    caller: &Caller,
    page: Uuid,
    s: &Snap<'_>,
) -> Result<Version> {
    let parts: Vec<Vec<u8>> = sqlx::query_scalar(
        "SELECT x.bytes FROM (SELECT 0 AS o, 0::bigint AS seq, state AS bytes FROM omz.docs_page_state WHERE page_id = $1 \
           UNION ALL SELECT 1, u.seq, u.\"update\" FROM omz.docs_page_updates u \
             WHERE u.page_id = $1 AND u.seq > coalesce((SELECT seq FROM omz.docs_page_state WHERE page_id = $1), 0)) x \
         ORDER BY x.o, x.seq",
    )
    .bind(page)
    .fetch_all(&mut **tx)
    .await?;
    let yjs = yrs::merge_updates_v1(parts.iter()).map_err(|error| Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_state_unreadable",
        message: format!("the page's stored Yjs state cannot be read: {error}"),
        hint: "Edit the page once to store a fresh state, then save the version again.",
    })?;
    let version: Version = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "WITH n AS (INSERT INTO omz.docs_page_version_counters AS c (page_id, counter) \
                    VALUES ($1, coalesce((SELECT max(number) FROM omz.docs_page_versions WHERE page_id = $1), 0) + 1) \
                    ON CONFLICT (page_id) DO UPDATE SET counter = c.counter + 1 RETURNING counter), \
         v AS (INSERT INTO omz.docs_page_versions AS v (page_id, number, kind, label, title, content_json, state, \
                                                        content_rev, author_id, api_key_id, via_agent, restored_from) \
               SELECT p.id, n.counter, $2, $3, p.title, p.content_json, $4, p.content_rev, $5, $6, $7, $8 \
               FROM omz.docs_pages p, n WHERE p.id = $1 RETURNING v.*) \
         SELECT {VERSION_COLUMNS} FROM v"
    )))
    .bind(page)
    .bind(s.kind)
    .bind(s.label)
    .bind(yjs)
    .bind(caller.person_id())
    .bind(caller.api_key_id())
    .bind(caller.via_agent())
    .bind(s.restored_from)
    .fetch_one(&mut **tx)
    .await?;
    Ok(version)
}

/// A `named` snapshot of the page's current content, title and Yjs state (its stored state and later updates).
pub async fn named(state: &AppState, caller: &Caller, page: Uuid, label: &str) -> Result<Version> {
    let (mut tx, space) = locked(state, caller, page).await?;
    let snap = Snap {
        kind: "named",
        label: Some(label),
        restored_from: None,
    };
    let version = take_in(&mut tx, caller, page, &snap).await?;
    let mut data = Map::new();
    data.insert("number".to_owned(), Value::from(version.number));
    db::audit(
        &mut tx,
        caller,
        "docs.version_named",
        &format!("page:{page}"),
        data,
    )
    .await?;
    tx.commit().await?;
    events::publish_page(state, page, space, "version");
    Ok(version)
}

/// Takes the name off version `n` of `page`. The snapshot itself stays as it was.
pub async fn unname(state: &AppState, caller: &Caller, page: Uuid, n: i32) -> Result<Version> {
    let (mut tx, space) = locked(state, caller, page).await?;
    let was: Option<Option<String>> = sqlx::query_scalar(
        "SELECT label FROM omz.docs_page_versions WHERE page_id = $1 AND number = $2 FOR UPDATE",
    )
    .bind(page)
    .bind(n)
    .fetch_optional(&mut *tx)
    .await?;
    let was = was.ok_or(Error::NotFound { what: "version" })?;
    let version: Version = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "UPDATE omz.docs_page_versions v SET label = NULL WHERE v.page_id = $1 AND v.number = $2 \
         RETURNING {VERSION_COLUMNS}"
    )))
    .bind(page)
    .bind(n)
    .fetch_one(&mut *tx)
    .await?;
    if let Some(label) = was {
        let mut data = Map::new();
        data.insert("number".to_owned(), Value::from(n));
        data.insert("label".to_owned(), Value::from(label));
        db::audit(
            &mut tx,
            caller,
            "docs.version_unnamed",
            &format!("page:{page}"),
            data,
        )
        .await?;
    }
    tx.commit().await?;
    events::publish_page(state, page, space, "version");
    Ok(version)
}
