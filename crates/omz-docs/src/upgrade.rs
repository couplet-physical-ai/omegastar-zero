//! The one-time conversion of v0.1 Docs data, kept in `omz.docs_v1_*` by migration 8002, into the v0.2 schema.
//! Ids stay the same, so v0.1 links and notification URLs keep working.
//!
//! It runs in the background once the server has its database, and stops for good once the setting
//! [`DONE`] is written. Pages convert in batches of [`BATCH`], one transaction each; a page that already exists
//! is skipped, so a run that stopped part way resumes where it ended, and a second run changes nothing.
//! The `docs_v1_*` tables are left as they are.

mod content;
#[cfg(test)]
mod pg_tests;
mod plan;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

use chrono::{DateTime, Utc};
use omz_core::{Actor, AppState, Result, audit, settings};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{FromRow, PgPool};
use tokio::time;
use uuid::Uuid;
use yrs::{ReadTxn, StateVector, Transact};

use crate::blobs::BlobStore;
use crate::caller::Level;
use crate::config;
use crate::db::Tx;
use crate::hub::hub;
use crate::pages::{self, Prepared};
use content::{Person, Refs};
use plan::{Placed, Shape, bounded};

/// The setting that records a finished conversion, with its counts.
pub const DONE: &str = "docs.v1_converted";

/// Pages converted per transaction.
pub const BATCH: usize = 200;

/// How long the background run waits before trying again when the database is not ready or a run failed.
const RETRY: Duration = Duration::from_secs(30);

/// A fallback page keeps at most this many characters of its v0.1 text.
const FALLBACK_CHARS: usize = 1_000_000;

/// What one conversion wrote.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Report {
    pub spaces: u64,
    pub pages: u64,
    pub versions: u64,
    pub comments: u64,
    pub attachments: u64,
    pub templates: u64,
    pub stars: u64,
    pub visits: u64,
    /// Pages with blocks outside the v0.2 schema: repaired, or kept as text in a warning panel.
    pub damaged: Vec<Uuid>,
}

/// Converts v0.1 data in the background of `state`'s docs hub, retrying every 30 s until one run finishes.
pub fn spawn(state: &AppState) {
    let state = state.clone();
    hub(&state).spawn(move |mut stopping| async move {
        loop {
            match run(&state).await {
                Ok(true) => return,
                Ok(false) => {}
                Err(error) => tracing::warn!(%error, "docs: converting v0.1 data failed; retrying"),
            }
            tokio::select! {
                () = stopping.wait() => return,
                () = time::sleep(RETRY) => {}
            }
        }
    });
}

/// One attempt: `false` while the database or the docs tables are not there yet.
async fn run(state: &AppState) -> Result<bool> {
    let Ok(db) = state.db() else {
        return Ok(false);
    };
    let ready: bool = sqlx::query_scalar(
        "SELECT to_regclass('omz.docs_v1_pages') IS NOT NULL AND to_regclass('omz.docs_page_versions') IS NOT NULL",
    )
    .fetch_one(db.pool())
    .await?;
    if !ready {
        return Ok(false);
    }
    if let Some(report) = from_v1(state).await? {
        tracing::info!(
            spaces = report.spaces,
            pages = report.pages,
            damaged = report.damaged.len(),
            "docs: converted v0.1 data"
        );
    }
    Ok(true)
}

/// Converts every v0.1 row not converted yet. `None` when an earlier run already finished.
pub async fn from_v1(state: &AppState) -> Result<Option<Report>> {
    let pool = state.db()?.pool();
    if settings::get::<Value>(pool, DONE).await?.is_some() {
        return Ok(None);
    }
    let people: HashSet<Uuid> = sqlx::query_scalar("SELECT id FROM omz.people")
        .fetch_all(pool)
        .await?
        .into_iter()
        .collect();
    let mut report = Report::default();
    spaces(pool, &people, &mut report).await?;
    all_pages(state, &people, &mut report).await?;
    report.templates = templates(pool).await?;
    report.stars = stars(pool).await?;
    report.visits = visits(pool).await?;
    finish(pool, &report).await?;
    Ok(Some(report))
}

async fn finish(pool: &PgPool, report: &Report) -> Result<()> {
    let mut tx = pool.begin().await?;
    let mut data = serde_json::to_value(report)?;
    if let Some(map) = data.as_object_mut() {
        map.insert("at".to_owned(), json!(Utc::now()));
    }
    settings::set(&mut *tx, DONE, &data).await?;
    audit::record(&mut *tx, &Actor::Setup, "docs.v1_converted", "docs", &data).await?;
    tx.commit().await?;
    if !report.damaged.is_empty() {
        tracing::warn!(
            pages = ?report.damaged,
            "docs: v0.1 pages had content outside the v0.2 schema; their originals stay in omz.docs_v1_pages"
        );
    }
    Ok(())
}

fn known(people: &HashSet<Uuid>, id: Uuid) -> Option<Uuid> {
    people.contains(&id).then_some(id)
}

#[derive(FromRow)]
struct V1Space {
    id: Uuid,
    key: String,
    name: String,
    description: String,
    icon: Option<String>,
    visibility: String,
    created_by: Uuid,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

async fn spaces(pool: &PgPool, people: &HashSet<Uuid>, report: &mut Report) -> Result<()> {
    let rows: Vec<V1Space> = sqlx::query_as(
        "SELECT v.id, v.key, v.name, v.description, v.icon, v.visibility, v.created_by, v.created_at, v.updated_at \
         FROM omz.docs_v1_spaces v \
         WHERE NOT EXISTS (SELECT 1 FROM omz.docs_spaces s WHERE s.id = v.id) ORDER BY v.created_at, v.id",
    )
    .fetch_all(pool)
    .await?;
    let mut taken: HashSet<String> = sqlx::query_scalar("SELECT key FROM omz.docs_spaces")
        .fetch_all(pool)
        .await?
        .into_iter()
        .collect();
    for space in rows {
        let key = plan::space_key(&space.key, &taken);
        taken.insert(key.clone());
        let mut tx = pool.begin().await?;
        let grants = space_grants(&mut tx, &space, people).await?;
        let acl: Uuid = sqlx::query_scalar("INSERT INTO omz.docs_acls DEFAULT VALUES RETURNING id")
            .fetch_one(&mut *tx)
            .await?;
        let (principals, levels): (Vec<String>, Vec<i16>) =
            grants.into_iter().map(|(p, l)| (p, l.rank())).unzip();
        sqlx::query(
            "INSERT INTO omz.docs_acl_grants (acl_id, principal, level, granted_by) \
             SELECT $1, p, l, $4 FROM unnest($2::text[], $3::smallint[]) AS g(p, l)",
        )
        .bind(acl)
        .bind(&principals)
        .bind(&levels)
        .bind(known(people, space.created_by))
        .execute(&mut *tx)
        .await?;
        insert_space(&mut tx, &space, &key, acl, people).await?;
        tx.commit().await?;
        report.spaces += 1;
    }
    Ok(())
}

async fn insert_space(
    tx: &mut Tx,
    space: &V1Space,
    key: &str,
    acl: Uuid,
    people: &HashSet<Uuid>,
) -> Result<()> {
    let name = bounded(&space.name, 200).unwrap_or_else(|| key.to_owned());
    let description: String = space.description.chars().take(4000).collect();
    let icon = space.icon.as_deref().and_then(|i| bounded(i, 64));
    sqlx::query(
        "INSERT INTO omz.docs_spaces (id, key, name, description, icon, kind, acl_id, created_by, created_at, \
           updated_at) VALUES ($1, $2, $3, $4, $5, 'team', $6, $7, $8, $9)",
    )
    .bind(space.id)
    .bind(key)
    .bind(name)
    .bind(description)
    .bind(icon)
    .bind(acl)
    .bind(known(people, space.created_by))
    .bind(space.created_at)
    .bind(space.updated_at)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO omz.docs_space_aliases (old_key, space_id) VALUES ($1, $2) ON CONFLICT (old_key) DO NOTHING",
    )
    .bind(&space.key)
    .bind(space.id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// The grants of a converted space: everyone edits an `everyone` space; a members-only space gives its members
/// and groups view (`read`) or edit (`write`). Its creator administers it. People that People does not list
/// are left out.
async fn space_grants(
    tx: &mut Tx,
    space: &V1Space,
    people: &HashSet<Uuid>,
) -> Result<BTreeMap<String, Level>> {
    let mut grants = BTreeMap::new();
    let mut grant = |principal: String, level: Level| {
        let at = grants.entry(principal).or_insert(level);
        *at = (*at).max(level);
    };
    if space.visibility == "everyone" {
        grant("everyone".to_owned(), Level::Edit);
    } else {
        let members: Vec<(Uuid, String)> = sqlx::query_as(
            "SELECT person_id, level FROM omz.docs_v1_space_members WHERE space_id = $1",
        )
        .bind(space.id)
        .fetch_all(&mut **tx)
        .await?;
        for (person, level) in members {
            if people.contains(&person) {
                grant(format!("person:{person}"), plan::level(&level));
            }
        }
        let groups: Vec<(String, String)> = sqlx::query_as(
            "SELECT group_key, level FROM omz.docs_v1_space_groups WHERE space_id = $1",
        )
        .bind(space.id)
        .fetch_all(&mut **tx)
        .await?;
        for (group, level) in groups {
            if let Some(role) = plan::role_key(&group) {
                grant(role, plan::level(&level));
            }
        }
    }
    if people.contains(&space.created_by) {
        grant(format!("person:{}", space.created_by), Level::Admin);
    }
    Ok(grants)
}

/// For each v0.1 space, the `@name`s that named one person who could read it in v0.1: anyone in an `everyone`
/// space, else its creator and members. A name is a lower-case email address or its part before the `@`; a name
/// two such people share is left out, so its text stays text.
async fn names(pool: &PgPool) -> Result<HashMap<Uuid, HashMap<String, Person>>> {
    let rows: Vec<(Uuid, Uuid, String, String)> = sqlx::query_as(
        "SELECT s.id, p.id, lower(p.email), p.name FROM omz.docs_v1_spaces s JOIN omz.people p \
           ON s.visibility = 'everyone' OR s.created_by = p.id OR EXISTS \
           (SELECT 1 FROM omz.docs_v1_space_members m WHERE m.space_id = s.id AND m.person_id = p.id)",
    )
    .fetch_all(pool)
    .await?;
    let mut seen: HashMap<Uuid, HashMap<String, Option<Person>>> = HashMap::new();
    for (space, id, email, name) in rows {
        let local = email.split('@').next().unwrap_or_default().to_owned();
        let names = seen.entry(space).or_default();
        for key in [email, local].into_iter().filter(|k| !k.is_empty()) {
            let person = Person {
                id,
                name: name.clone(),
            };
            names
                .entry(key)
                .and_modify(|at| {
                    if at.as_ref().is_some_and(|p| p.id != id) {
                        *at = None;
                    }
                })
                .or_insert(Some(person));
        }
    }
    Ok(seen
        .into_iter()
        .map(|(space, names)| {
            (
                space,
                names
                    .into_iter()
                    .filter_map(|(k, p)| p.map(|p| (k, p)))
                    .collect(),
            )
        })
        .collect())
}

#[derive(FromRow)]
struct V1Shape {
    id: Uuid,
    space_id: Uuid,
    parent_id: Option<Uuid>,
    position: i64,
    trashed: bool,
}

async fn all_pages(state: &AppState, people: &HashSet<Uuid>, report: &mut Report) -> Result<()> {
    let pool = state.db()?.pool();
    let names = names(pool).await?;
    let shapes: Vec<V1Shape> = sqlx::query_as(
        "SELECT id, space_id, parent_id, position, deleted_at IS NOT NULL AS trashed FROM omz.docs_v1_pages",
    )
    .fetch_all(pool)
    .await?;
    let shapes: Vec<Shape> = shapes
        .into_iter()
        .map(|s| Shape {
            id: s.id,
            space_id: s.space_id,
            parent_id: s.parent_id,
            position: s.position,
            trashed: s.trashed,
        })
        .collect();
    let (order, placed) = plan::place(&shapes)?;
    let done: HashSet<Uuid> =
        sqlx::query_scalar("SELECT id FROM omz.docs_pages WHERE id = ANY($1)")
            .bind(&order)
            .fetch_all(pool)
            .await?
            .into_iter()
            .collect();
    let todo: Vec<Uuid> = order.into_iter().filter(|id| !done.contains(id)).collect();
    for batch in todo.chunks(BATCH) {
        let mut tx = pool.begin().await?;
        for id in batch {
            if let Some(at) = placed.get(id) {
                page(state, &mut tx, (*id, at), (people, &names), report).await?;
            }
        }
        tx.commit().await?;
    }
    Ok(())
}

#[derive(FromRow)]
struct V1Page {
    id: Uuid,
    space_id: Uuid,
    title: String,
    content: Value,
    plain_text: String,
    created_by: Uuid,
    updated_by: Uuid,
    updated_at: DateTime<Utc>,
    version: i32,
    deleted_at: Option<DateTime<Utc>>,
    acl_id: Option<Uuid>,
    first_at: Option<DateTime<Utc>>,
}

async fn page(
    state: &AppState,
    tx: &mut Tx,
    (id, at): (Uuid, &Placed),
    (people, names): (&HashSet<Uuid>, &HashMap<Uuid, HashMap<String, Person>>),
    report: &mut Report,
) -> Result<()> {
    let row: Option<V1Page> = sqlx::query_as(
        "SELECT p.id, p.space_id, p.title, p.content, p.plain_text, p.created_by, p.updated_by, p.updated_at, \
           p.version, p.deleted_at, s.acl_id, \
           (SELECT min(r.created_at) FROM omz.docs_v1_revisions r WHERE r.page_id = p.id) AS first_at \
         FROM omz.docs_v1_pages p LEFT JOIN omz.docs_spaces s ON s.id = p.space_id \
         WHERE p.id = $1 AND NOT EXISTS (SELECT 1 FROM omz.docs_pages d WHERE d.id = p.id)",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(row) = row else {
        return Ok(());
    };
    let Some(acl) = row.acl_id else {
        return Ok(());
    };
    let files = files(state, tx, row.id, people).await?;
    let refs = Refs {
        files: files.iter().map(|f| (f.id, f.file)).collect(),
        names: names.get(&row.space_id).cloned().unwrap_or_default(),
    };
    let converted = content::page(&row.content, &refs, &row.plain_text);
    let prepared = pages::prepare(&converted.doc).ok();
    if converted.damaged > 0 || prepared.is_none() {
        report.damaged.push(row.id);
    }
    let doc = match prepared {
        Some(p) => (p, converted.doc),
        None => fallback(&row.plain_text)?,
    };
    insert_page(tx, &row, (at, acl), &doc.0, people).await?;
    sqlx::query("INSERT INTO omz.docs_page_state (page_id, seq, state) VALUES ($1, 0, $2)")
        .bind(row.id)
        .bind(y_state(&doc.1))
        .execute(&mut **tx)
        .await?;
    attach(tx, row.id, &files).await?;
    report.attachments += u64::try_from(files.len()).unwrap_or(u64::MAX);
    mention(
        tx,
        (row.id, None),
        &omz_docmodel::mentions(&doc.1),
        known(people, row.updated_by),
    )
    .await?;
    report.versions += versions(tx, row.id, &refs, people).await?;
    report.comments += comments(tx, row.id, &refs, people).await?;
    report.pages += 1;
    Ok(())
}

fn fallback(text: &str) -> Result<(Prepared, omz_docmodel::Doc)> {
    let text: String = text.chars().take(FALLBACK_CHARS).collect();
    let doc = omz_docmodel::repair(omz_docmodel::Node::element(
        "doc",
        serde_json::Map::new(),
        vec![content::unreadable(&text)],
    ));
    Ok((pages::prepare(&doc)?, doc))
}

async fn insert_page(
    tx: &mut Tx,
    row: &V1Page,
    (at, acl): (&Placed, Uuid),
    p: &Prepared,
    people: &HashSet<Uuid>,
) -> Result<()> {
    let trash_root = row.deleted_at.map(|_| at.trash_root.unwrap_or(row.id));
    let title = bounded(&row.title, 500).unwrap_or_default();
    sqlx::query(
        "INSERT INTO omz.docs_pages (id, space_id, parent_id, position, title, acl_id, owner_id, created_by, \
           updated_by, content_rev, content_json, content_text, outline, edited_at, deleted_at, trash_root, \
           created_at, updated_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $13)",
    )
    .bind(row.id)
    .bind(row.space_id)
    .bind(at.parent_id)
    .bind(&at.position)
    .bind(title)
    .bind(acl)
    .bind(known(people, row.created_by))
    .bind(known(people, row.updated_by))
    .bind(i64::from(row.version))
    .bind(&p.json)
    .bind(&p.text)
    .bind(&p.outline)
    .bind(row.updated_at)
    .bind(row.deleted_at)
    .bind(trash_root)
    .bind(row.first_at.map_or(row.updated_at, |first| first.min(row.updated_at)))
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// The active people of `ids` as mentioned on `page` (in its body, or in comment `comment`).
async fn mention(
    tx: &mut Tx,
    (page, comment): (Uuid, Option<Uuid>),
    ids: &[Uuid],
    by: Option<Uuid>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO omz.docs_mentions (page_id, comment_id, person_id, mentioned_by) \
         SELECT $1, $2, p.id, $4 FROM omz.people p WHERE p.id = ANY($3) AND p.active ON CONFLICT DO NOTHING",
    )
    .bind(page)
    .bind(comment)
    .bind(ids)
    .bind(by)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[derive(FromRow)]
struct V1Attachment {
    id: Uuid,
    file_name: String,
    content_type: String,
    bytes: Vec<u8>,
    uploaded_by: Uuid,
    created_at: DateTime<Utc>,
}

/// A v0.1 attachment saved as a v0.2 file.
struct Saved {
    id: Uuid,
    file: Uuid,
    name: String,
    mime: String,
    size: i64,
    by: Option<Uuid>,
    at: DateTime<Utc>,
}

/// Saves the bytes of every attachment of `page` in the configured store.
async fn files(
    state: &AppState,
    tx: &mut Tx,
    page: Uuid,
    people: &HashSet<Uuid>,
) -> Result<Vec<Saved>> {
    let rows: Vec<V1Attachment> = sqlx::query_as(
        "SELECT id, file_name, content_type, bytes, uploaded_by, created_at FROM omz.docs_v1_attachments \
         WHERE page_id = $1 ORDER BY created_at, id",
    )
    .bind(page)
    .fetch_all(&mut **tx)
    .await?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let store = BlobStore::of(state, config::blob_store(&mut **tx).await?);
    let mut saved = Vec::with_capacity(rows.len());
    for row in rows {
        let sum = store.put(tx, &row.bytes).await?;
        let size = i64::try_from(row.bytes.len()).unwrap_or(i64::MAX);
        let by = known(people, row.uploaded_by);
        let file: Uuid = sqlx::query_scalar(
            "INSERT INTO omz.docs_files (sha256, size_bytes, content_type, store, person_id, created_at) \
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
        )
        .bind(sum.as_slice())
        .bind(size)
        .bind(&row.content_type)
        .bind(store.kind().name())
        .bind(by)
        .bind(row.created_at)
        .fetch_one(&mut **tx)
        .await?;
        saved.push(Saved {
            id: row.id,
            file,
            name: bounded(&row.file_name, 255).unwrap_or_else(|| "file".to_owned()),
            mime: row.content_type,
            size,
            by,
            at: row.created_at,
        });
    }
    Ok(saved)
}

async fn attach(tx: &mut Tx, page: Uuid, files: &[Saved]) -> Result<()> {
    for f in files {
        sqlx::query(
            "INSERT INTO omz.docs_page_attachments (id, page_id, blob_id, filename, mime, size_bytes, created_by, \
               created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)",
        )
        .bind(f.id)
        .bind(page)
        .bind(f.file)
        .bind(&f.name)
        .bind(&f.mime)
        .bind(f.size)
        .bind(f.by)
        .bind(f.at)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

#[derive(FromRow)]
struct V1Revision {
    version: i32,
    title: String,
    content: Value,
    author_id: Uuid,
    created_at: DateTime<Utc>,
}

/// Each v0.1 revision of `page` as an automatic version with the same number, author and time.
async fn versions(tx: &mut Tx, page: Uuid, refs: &Refs, people: &HashSet<Uuid>) -> Result<u64> {
    let rows: Vec<V1Revision> = sqlx::query_as(
        "SELECT version, title, content, author_id, created_at FROM omz.docs_v1_revisions \
         WHERE page_id = $1 ORDER BY version",
    )
    .bind(page)
    .fetch_all(&mut **tx)
    .await?;
    let mut last = 0;
    for row in &rows {
        let doc = content::page(&row.content, refs, &content::all_text(&row.content)).doc;
        sqlx::query(
            "INSERT INTO omz.docs_page_versions (page_id, number, kind, title, content_json, state, content_rev, \
               author_id, contributors, created_at) \
             VALUES ($1, $2, 'auto', $3, $4, $5, $6, $7, CASE WHEN $7::uuid IS NULL THEN '{}'::uuid[] ELSE ARRAY[$7::uuid] END, $8)",
        )
        .bind(page)
        .bind(row.version)
        .bind(bounded(&row.title, 500).unwrap_or_default())
        .bind(doc.to_json())
        .bind(y_state(&doc))
        .bind(i64::from(row.version))
        .bind(known(people, row.author_id))
        .bind(row.created_at)
        .execute(&mut **tx)
        .await?;
        last = last.max(row.version);
    }
    if last > 0 {
        sqlx::query(
            "INSERT INTO omz.docs_page_version_counters (page_id, counter) VALUES ($1, $2)",
        )
        .bind(page)
        .bind(last)
        .execute(&mut **tx)
        .await?;
    }
    Ok(u64::try_from(rows.len()).unwrap_or(u64::MAX))
}

/// A full Yjs update holding `doc`, as the editor's collaboration document stores it.
pub fn y_state(doc: &omz_docmodel::Doc) -> Vec<u8> {
    let ydoc = yrs::Doc::new();
    let frag = ydoc.get_or_insert_xml_fragment(omz_docmodel::FRAGMENT);
    omz_docmodel::write_y(&mut ydoc.transact_mut(), &frag, doc);
    ydoc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

#[derive(FromRow)]
struct V1Comment {
    id: Uuid,
    anchor_text: Option<String>,
    body: String,
    author_id: Uuid,
    resolved: bool,
    created_at: DateTime<Utc>,
}

/// Each v0.1 comment of `page` as a page-level thread of its own; its quoted text is kept as the quote.
/// `@name` and `[@Name](person:<uuid>)` mentions become mention nodes.
async fn comments(tx: &mut Tx, page: Uuid, refs: &Refs, people: &HashSet<Uuid>) -> Result<u64> {
    let rows: Vec<V1Comment> = sqlx::query_as(
        "SELECT id, anchor_text, body, author_id, resolved, created_at FROM omz.docs_v1_comments \
         WHERE page_id = $1 ORDER BY created_at, id",
    )
    .bind(page)
    .fetch_all(&mut **tx)
    .await?;
    for row in &rows {
        let read = omz_docmodel::from_markdown(&content::comment_markdown(&row.body));
        let doc = content::page(&read.to_json(), refs, &row.body).doc;
        let author = known(people, row.author_id);
        let imported = author.map_or_else(
            || Some(json!({"source": "omz-v0.1", "author_id": row.author_id})),
            |_| None,
        );
        sqlx::query(
            "INSERT INTO omz.docs_comments (id, page_id, thread_id, kind, body_json, body_text, quote, resolved_at, \
               resolved_by, author_id, imported_from, created_at, updated_at) \
             VALUES ($1, $2, $1, 'page', $3, $4, $5, $6, $7, $8, $9, $10, $10)",
        )
        .bind(row.id)
        .bind(page)
        .bind(doc.to_json())
        .bind(omz_docmodel::to_text(&doc))
        .bind(row.anchor_text.as_deref().and_then(|q| bounded(q, 4000)))
        .bind(row.resolved.then_some(row.created_at))
        .bind(author.filter(|_| row.resolved))
        .bind(author)
        .bind(imported)
        .bind(row.created_at)
        .execute(&mut **tx)
        .await?;
        mention(
            tx,
            (page, Some(row.id)),
            &omz_docmodel::mentions(&doc),
            author,
        )
        .await?;
    }
    Ok(u64::try_from(rows.len()).unwrap_or(u64::MAX))
}

#[derive(FromRow)]
struct V1Template {
    id: Uuid,
    space_id: Uuid,
    title: String,
    description: String,
    content: Value,
    created_by: Uuid,
    created_at: DateTime<Utc>,
}

/// Each v0.1 template as a template of its converted space.
async fn templates(pool: &PgPool) -> Result<u64> {
    let rows: Vec<V1Template> = sqlx::query_as(
        "SELECT t.id, t.space_id, t.title, t.description, t.content, t.created_by, t.created_at \
         FROM omz.docs_v1_templates t \
         WHERE EXISTS (SELECT 1 FROM omz.docs_spaces s WHERE s.id = t.space_id) \
           AND NOT EXISTS (SELECT 1 FROM omz.docs_templates d WHERE d.id = t.id)",
    )
    .fetch_all(pool)
    .await?;
    let mut tx = pool.begin().await?;
    for row in &rows {
        let doc = content::page(
            &row.content,
            &Refs::default(),
            &content::all_text(&row.content),
        )
        .doc;
        sqlx::query(
            "INSERT INTO omz.docs_templates (id, space_id, name, description, content_json, created_by, created_at, \
               updated_at) \
             SELECT $1, $2, $3, $4, $5, (SELECT p.id FROM omz.people p WHERE p.id = $6), $7, $7",
        )
        .bind(row.id)
        .bind(row.space_id)
        .bind(bounded(&row.title, 200).unwrap_or_else(|| "Untitled".to_owned()))
        .bind(row.description.chars().take(2000).collect::<String>())
        .bind(doc.to_json())
        .bind(row.created_by)
        .bind(row.created_at)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(u64::try_from(rows.len()).unwrap_or(u64::MAX))
}

/// v0.1 favorites as page stars of people People still lists.
async fn stars(pool: &PgPool) -> Result<u64> {
    let done = sqlx::query(
        "INSERT INTO omz.docs_stars (person_id, target_kind, target_id, created_at) \
         SELECT f.person_id, 'page', f.page_id, f.created_at FROM omz.docs_v1_favorites f \
         JOIN omz.people p ON p.id = f.person_id JOIN omz.docs_pages d ON d.id = f.page_id \
         ON CONFLICT DO NOTHING",
    )
    .execute(pool)
    .await?;
    Ok(done.rows_affected())
}

/// v0.1 recent views as visits.
async fn visits(pool: &PgPool) -> Result<u64> {
    let done = sqlx::query(
        "INSERT INTO omz.docs_visits (person_id, page_id, visited_at) \
         SELECT r.person_id, r.page_id, r.viewed_at FROM omz.docs_v1_recent_views r \
         JOIN omz.people p ON p.id = r.person_id JOIN omz.docs_pages d ON d.id = r.page_id \
         ON CONFLICT DO NOTHING",
    )
    .execute(pool)
    .await?;
    Ok(done.rows_affected())
}
