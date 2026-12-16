//! What follows a derive that changed a page, whichever writer it came from (REST, block ops, a restore, a socket
//! edit, the sweep): the page event, then the body's mention notifications and the watchers, credited to the person
//! whose update it folded in last. None of it can undo the derive; failures are logged.

use std::sync::Arc;
use std::sync::atomic::Ordering;

use omz_core::{AppState, Result};
use omz_docmodel::Doc;
use uuid::Uuid;

use crate::caller::Caller;
use crate::events::{self, DocsEvent};
use crate::health;
use crate::m3::mentions;
use crate::room::Author;
use crate::room::store::DocRoom;
use crate::watch;

/// A derive that wrote new content.
#[derive(Debug)]
pub struct Changed {
    pub rev: i64,
    pub space_id: Uuid,
    pub doc: Doc,
    pub author: Author,
}

/// Publishes the page event, then tells the people the body newly names and the page's watchers.
pub async fn changed(room: &Arc<DocRoom>, c: Changed) {
    let Some(state) = room.store().state() else {
        return;
    };
    events::publish(
        &state,
        DocsEvent::Page {
            page_id: room.id,
            space_id: c.space_id,
            op: "content",
            content_rev: Some(c.rev),
        },
    );
    let Some(person) = c.author.person else {
        return;
    };
    if let Err(e) = tell(&state, person, room.id, &c.doc).await {
        tracing::warn!(page = %room.id, error = %e, "mention and watch notices after a derive failed");
    }
}

/// A derive that failed: a timed-out database acquire is counted.
pub fn errored(room: &Arc<DocRoom>, e: &omz_core::Error) {
    if let Some(state) = room.store().state() {
        health::note_pool_timeout(&state, e);
    }
}

/// The page's derive started failing.
pub fn failing(room: &Arc<DocRoom>) {
    if let Some(state) = room.store().state() {
        health::counters(&state)
            .derive_failing_pages
            .fetch_add(1, Ordering::Relaxed);
    }
}

async fn tell(state: &AppState, person: Uuid, page: Uuid, doc: &Doc) -> Result<()> {
    let Some(caller) = Caller::reader(state, person).await? else {
        return Ok(());
    };
    mentions::body_saved(state, &caller, page, doc).await?;
    watch::page_edited(state, &caller, page).await?;
    Ok(())
}
