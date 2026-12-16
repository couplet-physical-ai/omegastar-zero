//! Docs pages as rooms: the Yjs document of a page lives in `omz.docs_page_state` (one compacted state) plus
//! `omz.docs_page_updates` (later updates, attributed). A page without Yjs yet is seeded from its `content_json`.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use futures_util::FutureExt as _;
use futures_util::future::BoxFuture;
use omz_core::{AppState, Error, Result, WeakAppState};
use omz_docmodel::{Doc, FRAGMENT, Node, read_full, repair, write_y};
use sqlx::pool::PoolConnection;
use sqlx::{Connection as _, PgConnection, PgPool, Postgres, Row as _};
use uuid::Uuid;
use yrs::{ReadTxn as _, StateVector, Transact as _, WriteTxn as _};

use super::{Author, Room, RoomStore, db_busy};
use crate::derive;
use crate::derive_state::DeriveState;
use crate::health;
use sqlx::postgres;
use std::fmt;
use tokio::sync;

pub type DocRoom = Room<DocsStore>;

/// Largest compacted page an update that inserts may leave (413 / close 4413 `docs_page_full` past it).
pub const MAX_PAGE_BYTES: usize = 32 << 20;
/// Connections reserved for room writers: a writer stores a whole queue per round trip, so a few serve every room.
pub const WRITER_CONNECTIONS: u32 = 4;
/// Derived-content refreshes of one page run one at a time (pages share one of these locks).
pub const REFRESH_STRIPES: usize = 64;

tokio::task_local! {
    static HELD: Uuid;
}

/// The docs room store: persistence plus the derived-content refresh after updates.
#[derive(Clone)]
#[expect(clippy::rc_buffer, reason = "shared read-only bytes")]
pub struct DocsStore {
    pub db: PgPool,
    /// The room writers' own small pool (request traffic never starves keystroke storage)
    writer: PgPool,
    refreshing: Arc<Vec<sync::Mutex<()>>>,
    derive: Arc<DeriveState>,
    state: Option<WeakAppState>,
}

impl fmt::Debug for DocsStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DocsStore").finish_non_exhaustive()
    }
}

impl DocsStore {
    pub fn new(db: PgPool) -> Self {
        let refreshing = Arc::new((0..REFRESH_STRIPES).map(|_| sync::Mutex::new(())).collect());
        Self {
            writer: writer_pool(&db),
            db,
            refreshing,
            derive: Arc::default(),
            state: None,
        }
    }

    /// This store's rooms serve `state`: derives tell its events, mentions, watchers and health counters.
    #[must_use]
    pub fn serving(self, state: &AppState) -> Self {
        Self {
            state: Some(state.downgrade()),
            ..self
        }
    }

    /// The state the rooms serve, while it runs.
    pub fn state(&self) -> Option<AppState> {
        self.state.as_ref().and_then(WeakAppState::upgrade)
    }

    // A database acquire that timed out shows on the health page.
    fn counted<T>(&self, r: Result<T>) -> Result<T> {
        if let (Err(e), Some(st)) = (&r, self.state()) {
            health::note_pool_timeout(&st, e);
        }
        r
    }

    /// Derive permits, tasks and failures of this store's pages.
    pub fn derive(&self) -> &DeriveState {
        &self.derive
    }

    /// Runs `f` holding `page`'s refresh stripe.
    /// Inside it, this task taking any stripe again is an immediate error, never a hang.
    pub async fn with_refresh_lock<F: Future>(&self, page: Uuid, f: F) -> Result<F::Output> {
        not_holding_refresh_lock()?;
        let stripe = self
            .refreshing
            .get(refresh_stripe(page))
            .ok_or_else(|| super::internal("refresh stripe"))?;
        let _held = stripe.lock().await;
        Ok(HELD.scope(page, f).await)
    }
}

/// Errs at once when this task holds a refresh stripe (taking one again, or waiting on a derive, would hang).
pub fn not_holding_refresh_lock() -> Result<()> {
    let Ok(held) = HELD.try_with(|p| *p) else {
        return Ok(());
    };
    tracing::error!(%held, "refresh while holding refresh_lock");
    Err(super::internal("refresh while holding refresh_lock"))
}

/// The refresh stripe `page` shares with other pages.
#[expect(
    clippy::as_conversions,
    reason = "checked lossless here, ported verbatim from Folio"
)]
pub fn refresh_stripe(page: Uuid) -> usize {
    usize::try_from(page.as_u128() % REFRESH_STRIPES as u128).unwrap_or_default()
}

/// A small pool on the same database, for room writers only.
pub fn writer_pool(db: &PgPool) -> PgPool {
    postgres::PgPoolOptions::new()
        .max_connections(WRITER_CONNECTIONS)
        .acquire_timeout(Duration::from_secs(5))
        .connect_lazy_with(
            (*db.connect_options())
                .clone()
                .application_name("omz-docs-rooms"),
        )
}

impl RoomStore for DocsStore {
    const KIND: &'static str = "page";
    const DELETED: &'static str = "page deleted";
    const MAX_STATE_BYTES: Option<usize> = Some(MAX_PAGE_BYTES);
    const TABLE_SPANS: bool = true;

    async fn load(&self, id: Uuid, within: Duration) -> Result<Stored> {
        self.counted(bounded(&self.db, within, |db| load_or_seed(db, id).boxed()).await)
    }

    async fn append_batch(&self, id: Uuid, rows: &[(Vec<u8>, Author)]) -> Result<i64> {
        if rows.is_empty() {
            return Ok(0);
        }
        let updates: Vec<Vec<u8>> = rows.iter().map(|r| r.0.clone()).collect();
        let people: Vec<Option<Uuid>> = rows.iter().map(|r| r.1.person).collect();
        let keys: Vec<Option<Uuid>> = rows.iter().map(|r| r.1.api_key).collect();
        let agents: Vec<bool> = rows.iter().map(|r| r.1.via_agent).collect();
        let seq: Result<Option<i64>> = sqlx::query_scalar(
            r#"WITH ins AS (INSERT INTO omz.docs_page_updates (page_id, "update", person_id, api_key_id, via_agent)
                            SELECT $1, u, p, k, a FROM unnest($2::bytea[], $3::uuid[], $4::uuid[], $5::bool[])
                                 WITH ORDINALITY AS t(u, p, k, a, n) ORDER BY n
                            RETURNING seq)
               SELECT max(seq) FROM ins"#,
        )
        .bind(id)
        .bind(&updates)
        .bind(&people)
        .bind(&keys)
        .bind(&agents)
        .fetch_one(&self.writer)
        .await
        .map_err(Error::from);
        self.counted(seq)?
            .ok_or_else(|| super::internal("no seq for stored updates"))
    }

    async fn compact(&self, id: Uuid, upto: i64, state: &[u8]) -> Result<u64> {
        compact(&self.writer, id, upto, state).await
    }

    async fn on_update(&self, room: Arc<Room<Self>>) -> Result<()> {
        if let Err(e) = derive::refresh(&room, Author::default()).await {
            tracing::debug!(page = %room.id, error = %e, "derive after an update failed (the derive logged it once)");
        }
        Ok(())
    }

    async fn on_refused(&self, id: Uuid, author: Author, kind: &'static str, bytes: usize) {
        tracing::warn!(page = %id, person = ?author.person, kind, bytes, "docs socket message refused");
    }
}

/// Everything needed to rebuild a page document, oldest first.
#[derive(Debug, Default)]
pub struct Stored {
    pub snapshot: Option<(i64, Vec<u8>)>,
    pub updates: Vec<(i64, Vec<u8>)>,
}

/// Runs a room load's `read` in one transaction whose every statement ends within `within`, lock waits included.
/// A load the opener drops at its deadline is cancelled by the server too, and its connection closes.
pub async fn bounded<T>(
    db: &PgPool,
    within: Duration,
    read: impl for<'c> FnOnce(&'c mut PgConnection) -> BoxFuture<'c, Result<T>>,
) -> Result<T> {
    let mut held = LoadConn {
        conn: db.acquire().await?,
        done: false,
    };
    let out = in_bounded_tx(&mut held.conn, within, read).await;
    held.done = true;
    out
}

#[expect(
    clippy::as_conversions,
    reason = "checked lossless here, ported verbatim from Folio"
)]
async fn in_bounded_tx<T>(
    conn: &mut PgConnection,
    within: Duration,
    read: impl for<'c> FnOnce(&'c mut PgConnection) -> BoxFuture<'c, Result<T>>,
) -> Result<T> {
    let ms = within.as_millis().clamp(1, i32::MAX as u128).to_string();
    let mut tx = conn.begin().await?;
    sqlx::query("SELECT set_config('statement_timeout', $1, true)")
        .bind(ms)
        .execute(&mut *tx)
        .await?;
    let out = read(&mut tx).await.map_err(past_deadline)?;
    tx.commit().await?;
    Ok(out)
}

/// A room load's connection, closed gracefully when the opener gives up mid-statement (never back to the pool).
struct LoadConn {
    conn: PoolConnection<Postgres>,
    done: bool,
}

impl Drop for LoadConn {
    fn drop(&mut self) {
        if !self.done {
            self.conn.close_on_drop();
        }
    }
}

/// A statement the [`bounded`] timeout cancelled (57014): the open's deadline passed, so `503 db_busy` as well.
pub fn past_deadline(e: Error) -> Error {
    let Error::Db(sqlx::Error::Database(d)) = &e else {
        return e;
    };
    if d.code().as_deref() != Some("57014") {
        return e;
    }
    db_busy("opening this document")
}

async fn load_or_seed(db: &mut PgConnection, id: Uuid) -> Result<Stored> {
    let stored = stored(db, id).await?;
    if stored.snapshot.is_some() || !stored.updates.is_empty() {
        return Ok(stored);
    }
    seed(db, id).await?;
    let again = self::stored(db, id).await?;
    if again.snapshot.is_none() && again.updates.is_empty() {
        return Err(Error::NotFound { what: "page" });
    }
    Ok(again)
}

/// The page's stored rows.
pub async fn stored(db: &mut PgConnection, id: Uuid) -> Result<Stored> {
    let snapshot = sqlx::query("SELECT seq, state FROM omz.docs_page_state WHERE page_id = $1")
        .bind(id)
        .fetch_optional(&mut *db)
        .await?
        .map(|r| Ok::<_, sqlx::Error>((r.try_get::<i64, _>(0)?, r.try_get::<Vec<u8>, _>(1)?)))
        .transpose()?;
    let since = snapshot.as_ref().map_or(0, |s| s.0);
    let updates = sqlx::query_as::<_, (i64, Vec<u8>)>(
        r#"SELECT seq, "update" FROM omz.docs_page_updates WHERE page_id = $1 AND seq > $2 ORDER BY seq"#,
    )
    .bind(id)
    .bind(since)
    .fetch_all(db)
    .await?;
    Ok(Stored { snapshot, updates })
}

// Builds the first Yjs state from the page's stored content (a new or imported page); a lost race is harmless.
async fn seed(db: &mut PgConnection, id: Uuid) -> Result<()> {
    let json: Option<serde_json::Value> = sqlx::query_scalar(
        "SELECT content_json FROM omz.docs_pages WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(id)
    .fetch_optional(&mut *db)
    .await?;
    let Some(json) = json else {
        return Err(Error::NotFound { what: "page" });
    };
    let state = initial_state(&lenient(json));
    sqlx::query(
        "INSERT INTO omz.docs_page_state (page_id, seq, state) VALUES ($1, 0, $2) ON CONFLICT (page_id) DO NOTHING",
    )
    .bind(id)
    .bind(state)
    .execute(db)
    .await?;
    Ok(())
}

/// Stored content as a document; content from an older schema is repaired, never refused.
pub fn lenient(json: serde_json::Value) -> Doc {
    serde_json::from_value::<Node>(json).map_or_else(|_| Doc::empty(), repair)
}

/// A full Yjs update holding `doc` in the `default` fragment.
pub fn initial_state(doc: &Doc) -> Vec<u8> {
    seeded(doc).0
}

/// A new page's first Yjs state and the document as a read of that state shows it (block ids included).
pub fn seeded(doc: &Doc) -> (Vec<u8>, Doc) {
    let ydoc = yrs::Doc::new();
    {
        let mut txn = ydoc.transact_mut();
        let frag = txn.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut txn, &frag, doc);
    }
    let txn = ydoc.transact();
    let read = txn
        .get_xml_fragment(FRAGMENT)
        .map_or_else(Doc::empty, |frag| read_full(&txn, &frag).doc);
    (txn.encode_state_as_update_v1(&StateVector::default()), read)
}

async fn compact(db: &PgPool, id: Uuid, upto: i64, state: &[u8]) -> Result<u64> {
    let mut tx = db.begin().await?;
    sqlx::query(
        "INSERT INTO omz.docs_page_state (page_id, seq, state) VALUES ($1, $2, $3)
         ON CONFLICT (page_id) DO UPDATE SET seq = EXCLUDED.seq, state = EXCLUDED.state, updated_at = now()
         WHERE omz.docs_page_state.seq < EXCLUDED.seq",
    )
    .bind(id)
    .bind(upto)
    .bind(state)
    .execute(&mut *tx)
    .await?;
    let deleted = sqlx::query("DELETE FROM omz.docs_page_updates WHERE page_id = $1 AND seq <= $2")
        .bind(id)
        .bind(upto)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    tx.commit().await?;
    Ok(deleted)
}
