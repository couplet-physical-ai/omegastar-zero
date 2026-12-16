//! Derived content that fell behind its stored updates is caught up.
//! That happens after a crash between a store and its derive, or a derive that timed out.
//! At boot, a sweep covers every page with updates past its `derived_seq`.
//! At stop, a bounded drain covers every loaded room.

use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt as _;
use omz_core::{AppState, Result};
use sqlx::PgPool;
use uuid::Uuid;

use crate::derive;
use crate::live;
use crate::room::store::DocRoom;
use futures_util::stream;
use tokio::time;

/// Pages read per sweep pass.
pub const SWEEP_BATCH: i64 = 100;
/// Derives a sweep or drain runs at once.
pub const AT_ONCE: usize = 2;
/// How long the drain at stop may take.
pub const DRAIN_WAIT: Duration = Duration::from_secs(3);

/// What a catch-up did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Caught {
    pub derived: usize,
    pub unchanged: usize,
    pub failed: usize,
    /// Pages left for later (the drain ran out of time)
    pub skipped: usize,
}

impl Caught {
    fn add(&mut self, o: Outcome) {
        match o {
            Outcome::Derived => self.derived += 1,
            Outcome::Unchanged => self.unchanged += 1,
            Outcome::Failed => self.failed += 1,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Derived,
    Unchanged,
    Failed,
}

/// Derives every page whose stored updates passed its derived content, in id order.
pub async fn sweep(st: &AppState) -> Result<Caught> {
    let rooms = live::rooms(st)?;
    let db = st.db()?.pool().clone();
    let mut caught = Caught::default();
    let mut after = Uuid::nil();
    loop {
        let ids = stale_pages(&db, after, SWEEP_BATCH).await?;
        let Some(last) = ids.last().copied() else {
            return Ok(caught);
        };
        after = last;
        let pages = ids.into_iter().map(|id| rooms.get(id));
        let mut runs = stream::iter(pages)
            .map(|room| async move { swept(&room).await })
            .buffer_unordered(AT_ONCE);
        while let Some(o) = runs.next().await {
            caught.add(o);
        }
    }
}

/// At stop: every loaded room whose derived content is behind is derived, within `wait` in all.
#[expect(
    clippy::cognitive_complexity,
    reason = "ported verbatim from Folio; one ordered protocol step per branch"
)]
pub async fn drain(st: &AppState, wait: Duration) -> Caught {
    let Ok(rooms) = live::rooms(st) else {
        return Caught::default();
    };
    let Ok(db) = st.db().map(|d| d.pool().clone()) else {
        return Caught::default();
    };
    let loaded: Vec<Uuid> = rooms.all().iter().map(|r| r.id).collect();
    let stale = match stale_among(&db, &loaded).await {
        Ok(ids) => ids,
        Err(e) => {
            tracing::warn!(error = %e, "finding stale pages at stop failed; the boot sweep derives them");
            return Caught {
                skipped: loaded.len(),
                ..Caught::default()
            };
        }
    };
    let total = stale.len();
    let mut caught = Caught::default();
    let pages = stale.into_iter().map(|id| rooms.get(id));
    let mut runs = stream::iter(pages)
        .map(|room| async move { swept(&room).await })
        .buffer_unordered(AT_ONCE);
    let ran = time::timeout(wait, async {
        while let Some(o) = runs.next().await {
            caught.add(o);
        }
    })
    .await;
    if ran.is_err() {
        caught.skipped = total.saturating_sub(caught.derived + caught.unchanged + caught.failed);
        tracing::warn!(
            left = caught.skipped,
            "derives left at stop; the boot sweep derives them"
        );
    }
    caught
}

async fn swept(room: &Arc<DocRoom>) -> Outcome {
    match derive::refresh_swept(room).await {
        Ok(Some(_)) => Outcome::Derived,
        Ok(None) => Outcome::Unchanged,
        Err(e) => {
            tracing::debug!(page = %room.id, error = %e, "catch-up derive failed");
            Outcome::Failed
        }
    }
}

/// Pages after `after` (id order) with a stored update past their `derived_seq`.
pub async fn stale_pages(db: &PgPool, after: Uuid, limit: i64) -> Result<Vec<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT p.id FROM omz.docs_pages p
         WHERE p.id > $1 AND p.deleted_at IS NULL
           AND (EXISTS (SELECT 1 FROM omz.docs_page_updates u WHERE u.page_id = p.id AND u.seq > p.derived_seq)
                OR EXISTS (SELECT 1 FROM omz.docs_page_state s WHERE s.page_id = p.id AND s.seq > p.derived_seq))
         ORDER BY p.id LIMIT $2",
    )
    .bind(after)
    .bind(limit)
    .fetch_all(db)
    .await?)
}

async fn stale_among(db: &PgPool, ids: &[Uuid]) -> Result<Vec<Uuid>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    Ok(sqlx::query_scalar(
        "SELECT p.id FROM omz.docs_pages p
         WHERE p.id = ANY($1) AND p.deleted_at IS NULL
           AND (EXISTS (SELECT 1 FROM omz.docs_page_updates u WHERE u.page_id = p.id AND u.seq > p.derived_seq)
                OR EXISTS (SELECT 1 FROM omz.docs_page_state s WHERE s.page_id = p.id AND s.seq > p.derived_seq))
         ORDER BY p.id",
    )
    .bind(ids)
    .fetch_all(db)
    .await?)
}
