//! Derived content: after updates land (throttled) and after every server write, the page's Yjs document is read
//! as a validated doc; derived columns and links are refreshed in one transaction (`content_rev`+1).

use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use omz_core::{Error, Result};
use omz_docmodel::{Damage, Doc, FRAGMENT, PageRead, Refs, outline, read_full, refs, to_text};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use uuid::Uuid;
use yrs::{ReadTxn as _, Transact as _};

use crate::after_derive::{self, Changed};
use crate::convert::off_runtime;
use crate::derive_state::{self, FAILING_ALERT, Got, Lane, Note};
use crate::room::store::{DocRoom, not_holding_refresh_lock};
use crate::room::{Author, FLUSH_WAIT, internal};
use std::collections;
use tokio::time;

/// Importer placeholders (`unresolved.invalid` links, `00000000-0000-8000-8000-` ids) never become rows.
pub const PLACEHOLDER_ID_PREFIX: &str = "00000000-0000-8000-8000-";
const PLACEHOLDER_HOST: &str = "unresolved.invalid";
/// Lock waits in a refresh's transaction; a refresh that times out (55P03) is left for the next edit or the sweep.
pub const DERIVE_LOCK_TIMEOUT: &str = "3s";
/// A REST write waits this long at most for its derive (past it the write answers; the derive goes on).
pub const DERIVE_WAIT_REST: Duration = Duration::from_secs(5);
/// Background derives (socket updates, the drain, the boot sweep) and a derive's own permit wait.
pub const DERIVE_WAIT_BG: Duration = Duration::from_secs(30);
/// Longest link target kept as a row.
const MAX_TARGET_CHARS: usize = 2100;

/// A heading in the outline (`#h-<block_id>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Heading {
    pub block_id: String,
    pub level: u8,
    pub text: String,
}

/// The headings of `doc` that carry an id.
pub fn headings(doc: &Doc) -> Vec<Heading> {
    let one = |h: omz_docmodel::Heading| {
        Some(Heading {
            block_id: h.block_id.or(h.id)?,
            level: h.level,
            text: h.text,
        })
    };
    outline(doc).into_iter().filter_map(one).collect()
}

/// An element a read could not show faithfully.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DamagedBlock {
    pub block_id: Option<String>,
    pub handle: String,
    /// unreadable | lossy | unknown
    pub kind: String,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_block: Option<String>,
}

/// What `docs_pages.damage` holds: the damaged elements and how many elements were not read as themselves.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Damaged {
    pub blocks: Vec<DamagedBlock>,
    pub elements: usize,
}

pub fn damaged(d: &Damage) -> Damaged {
    let one = |kind: &'static str, (id, why): (&String, &String)| DamagedBlock {
        block_id: Some(id.clone()),
        handle: id.clone(),
        kind: kind.into(),
        reason: why.clone(),
        tag: None,
        in_block: None,
    };
    let unknown = d.unknown.iter().map(|u| DamagedBlock {
        block_id: u.block_id.clone(),
        handle: u.handle.clone(),
        kind: "unknown".into(),
        reason: format!("unknown `{}` element", u.tag),
        tag: Some(u.tag.clone()),
        in_block: u.in_block.clone(),
    });
    let unreadable = d.unreadable.iter().map(|e| one("unreadable", e));
    let blocks = unreadable
        .chain(d.lossy.iter().map(|e| one("lossy", e)))
        .chain(unknown)
        .collect();
    Damaged {
        blocks,
        elements: d.elements,
    }
}

/// The page's current document as a client would show it.
pub async fn read_doc(room: &Arc<DocRoom>) -> Result<Doc> {
    Ok(read_floor(room).await?.0.doc)
}

// The read, the ticket of the last update it holds, and the last stored seq, all under one room guard.
async fn read_floor(room: &Arc<DocRoom>) -> Result<(PageRead, u64, i64)> {
    room.read_blocking(|room, g| {
        let floor = room.durable_seq();
        let txn = g.doc().transact();
        let read = match txn.get_xml_fragment(FRAGMENT) {
            Some(frag) => read_full(&txn, &frag),
            None => PageRead {
                doc: Doc::empty(),
                aliases: collections::HashMap::default(),
                damage: Damage::default(),
            },
        };
        (read, room.issued(), floor)
    })
    .await
}

/// The derived columns of one read.
struct Derived {
    doc: Doc,
    json: serde_json::Value,
    text: String,
    outline: serde_json::Value,
    damage: serde_json::Value,
}

impl Derived {
    fn of(read: PageRead) -> Result<Self> {
        let doc = read.doc;
        let (json, text) = (doc.to_json(), to_text(&doc));
        let outline = serde_json::to_value(headings(&doc))?;
        let damage = serde_json::to_value(damaged(&read.damage))?;
        Ok(Self {
            doc,
            json,
            text,
            outline,
            damage,
        })
    }
}

/// Refreshes derived content in its own task (a caller's cancel never splits it) and waits at most
/// [`DERIVE_WAIT_BG`]: the new `content_rev`, `None` when nothing changed.
pub async fn refresh(room: &Arc<DocRoom>, author: Author) -> Result<Option<i64>> {
    run(room, author, DERIVE_WAIT_BG, Lane::Interactive).await
}

/// [`refresh`] waiting at most `wait`: `docs_derive_busy` past it, and the task still commits.
pub async fn refresh_within(
    room: &Arc<DocRoom>,
    author: Author,
    wait: Duration,
) -> Result<Option<i64>> {
    run(room, author, wait, Lane::Interactive).await
}

/// The sweeper's derive: it steps aside (`docs_derive_yielded`) while an interactive derive waits.
pub async fn refresh_swept(room: &Arc<DocRoom>) -> Result<Option<i64>> {
    run(room, Author::default(), DERIVE_WAIT_BG, Lane::Sweep).await
}

async fn run(
    room: &Arc<DocRoom>,
    author: Author,
    wait: Duration,
    lane: Lane,
) -> Result<Option<i64>> {
    not_holding_refresh_lock()?;
    let running = room.store().derive().start();
    let room = Arc::clone(room);
    let task = tokio::spawn(async move {
        let _running = running;
        derive_task(&room, author, lane).await
    });
    match time::timeout(wait, task).await {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => Err(internal(&format!("derive task: {e}"))),
        Err(_) => Err(derive_busy()),
    }
}

async fn derive_task(room: &Arc<DocRoom>, author: Author, lane: Lane) -> Result<Option<i64>> {
    let held = room
        .store()
        .with_refresh_lock(room.id, refresh_held(room, author, lane))
        .await?;
    let (out, changed) = match held {
        Ok(Some(changed)) => (Ok(Some(changed.rev)), Some(changed)),
        Ok(None) => (Ok(None), None),
        Err(e) => (Err(e), None),
    };
    let n = room.store().derive().settled(room.id, out.as_ref().err());
    if n == Note::Warn {
        after_derive::failing(room);
    }
    if let Err(e) = &out {
        after_derive::errored(room, e);
    }
    note(room.id, n, &out);
    if let Some(changed) = changed {
        after_derive::changed(room, changed).await;
    }
    out
}

#[expect(
    clippy::cognitive_complexity,
    reason = "ported verbatim from Folio; one ordered protocol step per branch"
)]
fn note(page: Uuid, n: Note, out: &Result<Option<i64>>) {
    let Err(e) = out else { return };
    let class = derive_state::class_of(e);
    match n {
        Note::Quiet => {}
        Note::Warn => {
            tracing::warn!(%page, class, error = %e, "deriving the page failed; the next edit or sweep retries");
        }
        Note::Alert => {
            tracing::error!(%page, class, error = %e, failures = FAILING_ALERT, "the page keeps failing to derive");
        }
    }
}

fn derive_busy() -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "docs_derive_busy",
        message: "derived content is busy; the change is stored and is derived later".into(),
        hint: "Retry in a moment; nothing was lost.",
    }
}

fn derive_yielded() -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: derive_state::YIELDED,
        message: "the sweep stepped aside for an interactive derive".into(),
        hint: "Nothing to do: the next sweep pass derives the page.",
    }
}

/// Where a refresh's read stands in the update log: every update up to `floor` is in the read.
struct Batch<'a> {
    page: Uuid,
    d: &'a Derived,
    author: Author,
    floor: i64,
    first: bool,
}

// Never from a read older than `derived_seq`; None when nothing changed.
async fn refresh_held(room: &Arc<DocRoom>, author: Author, lane: Lane) -> Result<Option<Changed>> {
    let db = &room.store().db;
    let first = first_derive(db, room.id).await?;
    let (read, ticket, floor) = read_floor(room).await?;
    room.wait_durable(ticket, FLUSH_WAIT).await?;
    let author = newest_author(db, room.id, room.durable_seq())
        .await?
        .unwrap_or(author);
    let d = off_runtime(move || Derived::of(read)).await??;
    let floor = first.map_or(floor, |seq| seq.max(floor));
    let b = Batch {
        page: room.id,
        d: &d,
        author,
        floor,
        first: first.is_some(),
    };
    let stored = {
        let _permit = match room.store().derive().permit(lane, DERIVE_WAIT_BG).await {
            Got::Permit(p) => p,
            Got::Busy => return Err(derive_busy()),
            Got::Yield => return Err(derive_yielded()),
        };
        store(db, &b).await?
    };
    Ok(stored.map(|(rev, space_id)| Changed {
        rev,
        space_id,
        doc: d.doc,
        author,
    }))
}

// Whom the read's updates credit: the newest attributed one not derived yet (a socket edit's person).
async fn newest_author(db: &PgPool, page: Uuid, upto: i64) -> Result<Option<Author>> {
    let row: Option<(Option<Uuid>, Option<Uuid>, bool)> = sqlx::query_as(
        "SELECT u.person_id, u.api_key_id, u.via_agent FROM omz.docs_page_updates u
         JOIN omz.docs_pages p ON p.id = u.page_id
         WHERE u.page_id = $1 AND u.seq > p.derived_seq AND u.seq <= $2 AND u.person_id IS NOT NULL
         ORDER BY u.seq DESC LIMIT 1",
    )
    .bind(page)
    .bind(upto)
    .fetch_optional(db)
    .await?;
    Ok(row.map(|(person, api_key, via_agent)| Author {
        person,
        api_key,
        via_agent,
    }))
}

// A never-derived page (`derived_seq` 0): a floor taken before the read, so every update not in it gets a later seq.
async fn first_derive(db: &PgPool, page: Uuid) -> Result<Option<i64>> {
    let seq: Option<Option<i64>> = sqlx::query_scalar(
        "SELECT CASE WHEN derived_seq = 0
                THEN nextval(pg_get_serial_sequence('omz.docs_page_updates', 'seq')::regclass) END
         FROM omz.docs_pages WHERE id = $1",
    )
    .bind(page)
    .fetch_optional(db)
    .await?;
    Ok(seq.flatten())
}

type PgTx = sqlx::Transaction<'static, sqlx::Postgres>;

async fn store(db: &PgPool, b: &Batch<'_>) -> Result<Option<(i64, Uuid)>> {
    let mut tx = db.begin().await?;
    sqlx::query("SELECT set_config('lock_timeout', $1, true)")
        .bind(DERIVE_LOCK_TIMEOUT)
        .execute(&mut *tx)
        .await?;
    let rev = write_columns(&mut tx, b).await?;
    if rev.is_none() && !b.first {
        sqlx::query(
            "UPDATE omz.docs_pages SET derived_seq = $2 WHERE id = $1 AND derived_seq < $2",
        )
        .bind(b.page)
        .bind(b.floor)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        return Ok(None);
    }
    if rev.is_none() {
        sqlx::query("UPDATE omz.docs_pages SET derived_seq = $2 WHERE id = $1 AND derived_seq = 0")
            .bind(b.page)
            .bind(b.floor)
            .execute(&mut *tx)
            .await?;
    }
    replace_links(&mut tx, b.page, &refs(&b.d.doc)).await?;
    tx.commit().await?;
    Ok(rev)
}

async fn write_columns(tx: &mut PgTx, b: &Batch<'_>) -> Result<Option<(i64, Uuid)>> {
    let rev: Option<(i64, Uuid)> = sqlx::query_as(
        "UPDATE omz.docs_pages SET content_json = $2, content_text = $3, outline = $4, damage = $5, derived_seq = $6,
           content_rev = content_rev + 1, edited_at = now(),
           updated_by = coalesce($7, updated_by), updated_api_key_id = $8, updated_via_agent = $9
         WHERE id = $1 AND derived_seq <= $6
           AND (content_json IS DISTINCT FROM $2 OR content_text IS DISTINCT FROM $3 OR damage IS DISTINCT FROM $5)
         RETURNING content_rev, space_id",
    )
    .bind(b.page)
    .bind(&b.d.json)
    .bind(&b.d.text)
    .bind(&b.d.outline)
    .bind(&b.d.damage)
    .bind(b.floor)
    .bind(b.author.person)
    .bind(b.author.api_key)
    .bind(b.author.via_agent)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(rev)
}

/// `(target, kind, to_page)` rows for a page's references, placeholders skipped.
pub fn link_rows(r: &Refs) -> Vec<(String, &'static str, Option<Uuid>)> {
    let pages = r
        .page_ids
        .iter()
        .filter(|id| !id.starts_with(PLACEHOLDER_ID_PREFIX));
    let pages = pages
        .filter_map(|id| Uuid::parse_str(id).ok())
        .map(|id| (format!("page:{id}"), "page", Some(id)));
    let urls = r
        .links
        .iter()
        .filter(|u| !is_placeholder_url(u))
        .map(|u| (format!("url:{u}"), "url", None));
    let entities = r
        .entities
        .iter()
        .map(|e| (format!("entity:{e}"), "entity", None));
    pages
        .chain(urls)
        .chain(entities)
        .filter(|(t, ..)| t.len() <= MAX_TARGET_CHARS)
        .collect()
}

pub fn is_placeholder_url(url: &str) -> bool {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_lowercase))
        .is_some_and(|h| h == PLACEHOLDER_HOST || h.ends_with(".unresolved.invalid"))
}

/// Makes `page`'s link rows exactly its references'.
pub async fn replace_links(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    page: Uuid,
    r: &Refs,
) -> Result<()> {
    let rows = link_rows(r);
    let targets: Vec<String> = rows.iter().map(|r| r.0.clone()).collect();
    let kinds: Vec<String> = rows.iter().map(|r| r.1.to_owned()).collect();
    let to: Vec<Option<Uuid>> = rows.iter().map(|r| r.2).collect();
    sqlx::query("DELETE FROM omz.docs_page_links WHERE from_page = $1 AND NOT (target = ANY($2))")
        .bind(page)
        .bind(&targets)
        .execute(&mut **tx)
        .await?;
    sqlx::query(
        "INSERT INTO omz.docs_page_links (from_page, target, kind, to_page)
         SELECT $1, t, k, p FROM unnest($2::text[], $3::text[], $4::uuid[]) AS u(t, k, p)
         ON CONFLICT (from_page, target) DO NOTHING",
    )
    .bind(page)
    .bind(&targets)
    .bind(&kinds)
    .bind(&to)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use omz_docmodel::{Damage, UnknownElement};

    use omz_docmodel::Refs;
    use uuid::Uuid;

    use super::{
        Damaged, DamagedBlock, MAX_TARGET_CHARS, PLACEHOLDER_ID_PREFIX, damaged,
        is_placeholder_url, link_rows,
    };

    #[test]
    fn link_rows_skip_placeholders_and_overlong_targets() {
        let page = Uuid::now_v7();
        let long = format!("https://example.org/{}", "a".repeat(MAX_TARGET_CHARS));
        let edge = format!("https://example.org/{}", "b".repeat(MAX_TARGET_CHARS - 24));
        let refs = Refs {
            page_ids: vec![
                page.to_string(),
                format!("{PLACEHOLDER_ID_PREFIX}000000000001"),
                "not-a-uuid".into(),
            ],
            links: vec![
                "https://example.org/x".into(),
                "https://unresolved.invalid/p".into(),
                "https://a.unresolved.invalid/p".into(),
                long,
                edge.clone(),
            ],
            entities: vec!["ticket:7".into()],
            ..Refs::default()
        };
        assert_eq!(format!("url:{edge}").len(), MAX_TARGET_CHARS);
        assert_eq!(
            link_rows(&refs),
            vec![
                (format!("page:{page}"), "page", Some(page)),
                ("url:https://example.org/x".to_owned(), "url", None),
                (format!("url:{edge}"), "url", None),
                ("entity:ticket:7".to_owned(), "entity", None),
            ]
        );
        assert!(is_placeholder_url("https://UNRESOLVED.invalid/x"));
        assert!(!is_placeholder_url(
            "https://example.org/unresolved.invalid"
        ));
        assert!(!is_placeholder_url("not a url"));
    }

    #[test]
    fn damage_lists_unreadable_then_lossy_then_unknown_elements() {
        let d = Damage {
            unreadable: BTreeMap::from([("b1".to_owned(), "missing attr".to_owned())]),
            lossy: BTreeMap::from([("b2".to_owned(), "dropped atom".to_owned())]),
            unknown: vec![UnknownElement {
                tag: "chart".into(),
                block_id: None,
                path: vec![3],
                in_block: Some("b0".into()),
                handle: "chart@3".into(),
            }],
            elements: 4,
            ..Damage::default()
        };
        let block = |id: &str, kind: &str, reason: &str| DamagedBlock {
            block_id: Some(id.into()),
            handle: id.into(),
            kind: kind.into(),
            reason: reason.into(),
            tag: None,
            in_block: None,
        };
        assert_eq!(
            damaged(&d),
            Damaged {
                blocks: vec![
                    block("b1", "unreadable", "missing attr"),
                    block("b2", "lossy", "dropped atom"),
                    DamagedBlock {
                        block_id: None,
                        handle: "chart@3".into(),
                        kind: "unknown".into(),
                        reason: "unknown `chart` element".into(),
                        tag: Some("chart".into()),
                        in_block: Some("b0".into()),
                    },
                ],
                elements: 4,
            }
        );
        assert_eq!(damaged(&Damage::default()), Damaged::default());
    }
}
