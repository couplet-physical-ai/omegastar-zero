//! The search statements, in one read-only snapshot under a statement timeout.
//! They read the caller's access keys, then the visible candidates (words, else title typos),
//! then the ranked page with highlights.
//!
//! Candidates come from an index (migration 8011).
//! It is probed once per group of access keys,
//! and its value holds each page's words or title trigrams plus its access lexemes, so hidden pages are never read.
//! Without `pg_trgm` the typo stage is a plain title match over the pages the same keys reach.
//! With a query embedding (pgvector, migration 8020) each candidate's score adds 0.3 times its cosine similarity.

use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use omz_core::{AppState, Error, Result};
use sqlx::postgres::PgArguments;
use sqlx::query::QueryAs;
use sqlx::{AssertSqlSafe, FromRow, PgConnection, Postgres, Transaction};
use uuid::Uuid;

use super::embed::Meaning;
use super::params::Plan;
use crate::caller::Caller;
use crate::principals::like_escape;

/// Most word matches one search ranks; past it the response says `partial`.
pub const CANDIDATE_CAP: i64 = 5000;
/// Most typo candidates one search ranks; past it the response says `partial`.
pub const TYPO_CAP: i64 = 500;
/// Bound on each search statement; past it the answer is 503 `docs_search_busy`.
pub const STATEMENT_TIMEOUT: &str = "2s";

/// How the database matches title typos.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Trigrams {
    /// `pg_trgm`, installed in this (quoted) schema, with the title trigram index of migration 8011.
    Schema(String),
    /// No `pg_trgm`: titles containing the text.
    Ilike,
}

impl Trigrams {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Schema(_) => "trigram",
            Self::Ilike => "ilike",
        }
    }

    /// What this database offers, read from `pg_extension` and the migrated objects.
    pub async fn detect(conn: &mut PgConnection) -> Result<Self> {
        let (schema, indexed): (Option<String>, bool) = sqlx::query_as(
            "SELECT quote_ident(omz.docs_trgm_schema()), \
                    to_regprocedure('omz.docs_title_trigrams(text,uuid,uuid)') IS NOT NULL",
        )
        .fetch_one(conn)
        .await?;
        Ok(match schema {
            Some(schema) if indexed => Self::Schema(schema),
            Some(_) | None => Self::Ilike,
        })
    }
}

/// One ranked hit; `*_marked` carry `ts_headline`'s sentinels.
#[derive(Debug, FromRow)]
pub(super) struct Row {
    pub(super) id: Uuid,
    pub(super) score: f64,
    pub(super) title: String,
    pub(super) icon: Option<String>,
    pub(super) space_key: String,
    pub(super) space_name: String,
    pub(super) parent_id: Option<Uuid>,
    pub(super) status: String,
    pub(super) edited_at: DateTime<Utc>,
    pub(super) created_by: Option<Uuid>,
    pub(super) title_marked: String,
    pub(super) body_marked: String,
    pub(super) matched: String,
}

/// Up to `limit + 1` ranked rows and whether candidates were cut at a cap.
#[derive(Debug)]
pub(super) struct Found {
    pub(super) rows: Vec<Row>,
    pub(super) partial: bool,
    pub(super) trigrams: Trigrams,
}

#[derive(Debug, FromRow)]
struct Cand {
    id: Uuid,
    score: f64,
}

/// The caller's access keys, sorted, so a capped candidate list repeats across the pages of one search.
#[derive(Debug, FromRow)]
struct Keys {
    /// Every access list the caller holds a grant on (none for a server admin), deleted spaces' lists left out
    acls: Vec<Uuid>,
    /// Spaces the caller administers (every live space for a server admin)
    spaces: Vec<Uuid>,
    /// Live spaces the search may return pages from (all, or those named by `space=`)
    live: Vec<Uuid>,
}

pub(super) async fn run(
    state: &AppState,
    caller: &Caller,
    plan: &Plan,
    meaning: Option<&Meaning>,
) -> Result<Found> {
    let mut tx = bounded(state).await?;
    let found = search(&mut tx, caller, plan, meaning).await.map_err(busy)?;
    tx.commit().await?;
    Ok(found)
}

/// A read-only snapshot whose statements stop at [`STATEMENT_TIMEOUT`]; serial, without JIT.
async fn bounded(state: &AppState) -> Result<Transaction<'static, Postgres>> {
    let mut tx = state
        .db()?
        .pool()
        .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .await?;
    sqlx::query(
        "SELECT set_config('statement_timeout', $1, true), \
                set_config('max_parallel_workers_per_gather', '0', true), \
                set_config('jit', 'off', true)",
    )
    .bind(STATEMENT_TIMEOUT)
    .execute(&mut *tx)
    .await?;
    Ok(tx)
}

/// 503 `docs_search_busy`: a statement ran past the timeout.
pub fn search_busy() -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "docs_search_busy",
        message: "the search took longer than its time limit".to_owned(),
        hint: "Retry in a second; more words, a space or a label make the search cheaper.",
    }
}

/// A statement cancelled by the timeout (SQLSTATE 57014) becomes [`search_busy`]; anything else is unchanged.
pub fn busy(error: Error) -> Error {
    let Error::Db(sqlx::Error::Database(db)) = &error else {
        return error;
    };
    if db.code().as_deref() != Some("57014") {
        return error;
    }
    tracing::warn!(
        timeout = STATEMENT_TIMEOUT,
        "docs: search statement timed out"
    );
    search_busy()
}

async fn search(
    conn: &mut PgConnection,
    caller: &Caller,
    plan: &Plan,
    meaning: Option<&Meaning>,
) -> Result<Found> {
    let trigrams = Trigrams::detect(&mut *conn).await?;
    let keys = keys(&mut *conn, caller, plan).await?;
    let words = words(&mut *conn, &keys, plan, meaning, CANDIDATE_CAP + 1).await?;
    let (found, partial, typo) = if !words.is_empty() || plan.fuzzy.is_none() {
        let (found, partial) = capped(words, CANDIDATE_CAP);
        (found, partial, false)
    } else {
        let typos = typos(&mut *conn, &trigrams, &keys, plan, (meaning, TYPO_CAP + 1)).await?;
        let (found, partial) = capped(typos, TYPO_CAP);
        (found, partial, true)
    };
    if found.is_empty() {
        return Ok(Found {
            rows: Vec::new(),
            partial,
            trigrams,
        });
    }
    let fuzzy = plan.fuzzy.as_deref().filter(|_| typo);
    let rows = ranked(&mut *conn, &trigrams, plan, &found, fuzzy).await?;
    Ok(Found {
        rows,
        partial,
        trigrams,
    })
}

fn capped(mut found: Vec<Cand>, cap: i64) -> (Vec<Cand>, bool) {
    let cap = usize::try_from(cap).unwrap_or(usize::MAX);
    let partial = found.len() > cap;
    found.truncate(cap);
    (found, partial)
}

async fn keys(conn: &mut PgConnection, caller: &Caller, plan: &Plan) -> Result<Keys> {
    Ok(sqlx::query_as(
        "SELECT (SELECT coalesce(array_agg(l.acl_id ORDER BY l.acl_id), '{}') FROM omz.docs_acl_levels($1) l \
                 WHERE NOT $2 AND l.acl_id NOT IN \
                   (SELECT d.acl_id FROM omz.docs_spaces d WHERE d.deleted_at IS NOT NULL)) AS acls, \
                (SELECT coalesce(array_agg(s.id ORDER BY s.id), '{}') FROM omz.docs_spaces s \
                 WHERE s.deleted_at IS NULL AND (s.shared OR s.owner_id = $4) \
                   AND ($2 OR s.acl_id IN (SELECT l.acl_id FROM omz.docs_acl_levels($1) l WHERE l.level = 4))) \
                  AS spaces, \
                (SELECT coalesce(array_agg(s.id ORDER BY s.id), '{}') FROM omz.docs_spaces s \
                 WHERE s.deleted_at IS NULL AND (s.shared OR s.owner_id = $4) \
                   AND (cardinality($3::text[]) = 0 \
                        OR s.key IN (SELECT omz.docs_space_key(k) FROM unnest($3::text[]) k))) AS live",
    )
    .bind(caller.keys())
    .bind(caller.super_admin())
    .bind(&plan.spaces)
    .bind(caller.person_id())
    .fetch_one(conn)
    .await?)
}

// The access probe: quoted literals of stored ids (never query text), at most 64 per group.
const ACCESS_GROUPS: &str = "k AS (SELECT g.by_space, \
       string_agg(quote_literal(CASE WHEN g.by_space THEN 'spc ' ELSE 'acl ' END || g.id::text), ' | ' \
                  ORDER BY g.n)::tsquery AS aq \
     FROM (SELECT a.id, a.n, false AS by_space FROM unnest($3::uuid[]) WITH ORDINALITY a(id, n) \
           UNION ALL SELECT b.id, b.n, true FROM unnest($4::uuid[]) WITH ORDINALITY b(id, n)) g \
     GROUP BY g.by_space, (g.n - 1) / 64 ORDER BY g.by_space, (g.n - 1) / 64)";

// Filters wrapped in `IS TRUE`, so no other index (labels, author, space, edit time) drives the scan from hidden
// pages. An unknown or inactive author matches nothing, by the same path as a known one.
const FILTERS: &str = "AND (p.space_id = ANY($5)) IS TRUE \
       AND (cardinality($6::text[]) = 0 OR (EXISTS (SELECT 1 FROM omz.docs_page_labels pl \
              JOIN omz.docs_labels l ON l.id = pl.label_id WHERE pl.page_id = p.id AND l.name = ANY($6))) IS TRUE) \
       AND (($7::uuid IS NULL AND $8::text IS NULL) \
            OR (p.created_by = (SELECT pe.id FROM omz.people pe \
                  WHERE pe.id = coalesce($7, (SELECT e.id FROM omz.people e WHERE lower(e.email) = $8)) \
                    AND pe.active)) IS TRUE) \
       AND ($9::timestamptz IS NULL OR (p.edited_at > $9) IS TRUE)";

const WORDS_QUERY: &str = "WITH q AS NOT MATERIALIZED ( \
       SELECT CASE WHEN $2 = 'body' THEN regexp_replace(b::text, '(''(?:[^'']|'''')*'')', '\\1:B', 'g')::tsquery \
                   ELSE b END AS tq \
       FROM (SELECT CASE WHEN numnode(e) > 0 THEN e ELSE s END AS b \
             FROM (SELECT websearch_to_tsquery('english', $1) AS e, websearch_to_tsquery('simple', $1) AS s) w0) w)";

async fn words(
    conn: &mut PgConnection,
    keys: &Keys,
    plan: &Plan,
    meaning: Option<&Meaning>,
    limit: i64,
) -> Result<Vec<Cand>> {
    let near = near(meaning);
    let sql = format!(
        "{WORDS_QUERY}, {ACCESS_GROUPS} \
         SELECT x.id, x.score FROM k CROSS JOIN LATERAL ( \
           SELECT p.id, round((CASE WHEN $2 = 'title' THEN ts_rank_cd(setweight(to_tsvector('simple', p.title), 'A') \
                                      || setweight(to_tsvector('english', p.title), 'A'), q.tq, 32) \
                                    ELSE ts_rank_cd(p.search, q.tq, 32) END{near})::numeric, 6)::float8 AS score \
           FROM omz.docs_pages p CROSS JOIN q \
           WHERE (p.search || omz.docs_access_lexemes(p.acl_id, p.space_id)) @@ (q.tq && k.aq) \
             AND numnode(q.tq) > 0 AND p.deleted_at IS NULL AND NOT (k.by_space AND p.acl_id = ANY($3)) \
             AND ($2 <> 'title' OR (setweight(to_tsvector('simple', p.title), 'A') \
                    || setweight(to_tsvector('english', p.title), 'A')) @@ q.tq) \
             {FILTERS} \
           OFFSET 0) x \
         LIMIT $10"
    );
    let query = sqlx::query_as(AssertSqlSafe(sql))
        .bind(&plan.q)
        .bind(plan.scope.as_str())
        .bind(&keys.acls)
        .bind(&keys.spaces)
        .bind(&keys.live)
        .bind(&plan.labels)
        .bind(plan.author_id())
        .bind(plan.author_email())
        .bind(plan.after)
        .bind(limit);
    Ok(with_vector(query, meaning).fetch_all(conn).await?)
}

// The meaning term of a candidate's score (parameter $11), or nothing without an embedding.
fn near(meaning: Option<&Meaning>) -> String {
    meaning.map_or_default(|m| m.term(11))
}

type CandQuery<'q> = QueryAs<'q, Postgres, Cand, PgArguments>;

fn with_vector<'q>(query: CandQuery<'q>, meaning: Option<&Meaning>) -> CandQuery<'q> {
    match meaning {
        Some(m) => query.bind(m.vector.clone()),
        None => query,
    }
}

async fn typos(
    conn: &mut PgConnection,
    trigrams: &Trigrams,
    keys: &Keys,
    plan: &Plan,
    (meaning, limit): (Option<&Meaning>, i64),
) -> Result<Vec<Cand>> {
    let text = plan.fuzzy.as_deref().unwrap_or_default();
    let near = near(meaning);
    let sql = match trigrams {
        Trigrams::Schema(s) => trigram_typos(s, &near),
        Trigrams::Ilike => ilike_typos(&near),
    };
    let needle = match trigrams {
        Trigrams::Schema(_) => text.to_owned(),
        Trigrams::Ilike => like_escape(text),
    };
    let query = sqlx::query_as(AssertSqlSafe(sql))
        .bind(needle)
        .bind(plan.scope.as_str())
        .bind(&keys.acls)
        .bind(&keys.spaces)
        .bind(&keys.live)
        .bind(&plan.labels)
        .bind(plan.author_id())
        .bind(plan.author_email())
        .bind(plan.after)
        .bind(limit);
    Ok(with_vector(query, meaning).fetch_all(conn).await?)
}

// `cover` needs, from every group of n-k+1 of the text's n trigrams, one in the title: a title sharing k of them
// (word_similarity at or above the threshold) always passes. `<%` itself is only rechecked.
fn trigram_typos(s: &str, near: &str) -> String {
    format!(
        "WITH t AS MATERIALIZED ( \
           SELECT g, greatest(cardinality(g) - need + 1, 1) AS w FROM ( \
             SELECT g, greatest(floor(coalesce(current_setting('pg_trgm.word_similarity_threshold', true)::float8, 0.6) \
                                      * cardinality(g)), 1)::int AS need \
             FROM (SELECT {s}.show_trgm($1) AS g) t0) t1), \
         cover AS MATERIALIZED ( \
           SELECT string_agg('(' || (SELECT string_agg(quote_literal(t.g[1 + (i * t.w + j) % cardinality(t.g)]), ' | ') \
                                     FROM generate_series(0, t.w - 1) j) || ')', ' & ')::tsquery AS tq \
           FROM t, generate_series(0, (cardinality(t.g) + t.w - 1) / t.w - 1) i), \
         {ACCESS_GROUPS} \
         SELECT x.id, x.score FROM k CROSS JOIN LATERAL ( \
           SELECT p.id, round((0.6 * {s}.word_similarity($1, p.title){near})::numeric, 6)::float8 AS score \
           FROM omz.docs_pages p CROSS JOIN cover \
           WHERE omz.docs_title_trigrams(p.title, p.acl_id, p.space_id) @@ (cover.tq && k.aq) \
             AND ($1 OPERATOR({s}.<%) p.title) IS TRUE AND p.deleted_at IS NULL \
             AND NOT (k.by_space AND p.acl_id = ANY($3)) AND $2 <> 'body' \
             {FILTERS} \
           OFFSET 0) x \
         LIMIT $10"
    )
}

// Without pg_trgm: titles containing the text, a prefix match first. The same access keys decide.
fn ilike_typos(near: &str) -> String {
    format!(
        "SELECT p.id, round(((CASE WHEN p.title ILIKE $1 || '%' THEN 0.6 ELSE 0.3 END){near})::numeric, 6)::float8 \
           AS score \
         FROM omz.docs_pages p \
         WHERE p.deleted_at IS NULL AND $2 <> 'body' AND p.title ILIKE '%' || $1 || '%' \
           AND (p.acl_id = ANY($3) OR p.space_id = ANY($4)) \
           {FILTERS} \
         ORDER BY score DESC, p.id DESC \
         LIMIT $10"
    )
}

// One page of the scored candidates past the cursor, with highlights. in=body weights every term `:B`.
async fn ranked(
    conn: &mut PgConnection,
    trigrams: &Trigrams,
    plan: &Plan,
    found: &[Cand],
    fuzzy: Option<&str>,
) -> Result<Vec<Row>> {
    let ids: Vec<Uuid> = found.iter().map(|cand| cand.id).collect();
    let scores: Vec<f64> = found.iter().map(|cand| cand.score).collect();
    let title_typo = match trigrams {
        Trigrams::Schema(s) => format!("$4 OPERATOR({s}.<%) p.title"),
        Trigrams::Ilike => "p.title ILIKE '%' || $10 || '%'".to_owned(),
    };
    let sql = format!(
        "WITH q AS NOT MATERIALIZED ( \
           SELECT CASE WHEN $3 = 'body' \
                       THEN regexp_replace(b::text, '(''(?:[^'']|'''')*'')', '\\1:B', 'g')::tsquery \
                       ELSE b END AS tq, cfg, hq \
           FROM (SELECT CASE WHEN numnode(e) > 0 THEN e ELSE s END AS b, \
                        (CASE WHEN numnode(e) > 0 THEN 'english' ELSE 'simple' END)::regconfig AS cfg, \
                        CASE WHEN numnode(he) > 0 THEN he ELSE hs END AS hq \
                 FROM (SELECT websearch_to_tsquery('english', $1) AS e, websearch_to_tsquery('simple', $1) AS s, \
                              websearch_to_tsquery('english', $2) AS he, \
                              websearch_to_tsquery('simple', $2) AS hs) w0) w), \
         top AS (SELECT h.id, h.score FROM unnest($5::uuid[], $6::float8[]) AS h(id, score) \
                 WHERE (h.score, h.id) < ($7::float8, $8::uuid) ORDER BY h.score DESC, h.id DESC LIMIT $9) \
         SELECT t.id, t.score, p.title, p.icon, sp.key AS space_key, sp.name AS space_name, p.parent_id, p.status, \
                p.edited_at, p.created_by, \
                ts_headline(q.cfg, translate(p.title, U&'\\E000\\E001', ''), q.hq, \
                            U&'HighlightAll=true, StartSel=\\E000, StopSel=\\E001') AS title_marked, \
                ts_headline(q.cfg, translate(left(p.content_text, 16000), U&'\\E000\\E001', ''), q.hq, \
                            U&'MaxWords=35, MinWords=15, ShortWord=2, MaxFragments=2, FragmentDelimiter=\" … \", \
                               StartSel=\\E000, StopSel=\\E001') AS body_marked, \
                CASE WHEN $3 <> 'body' AND ((setweight(to_tsvector('simple', p.title), 'A') \
                            || setweight(to_tsvector('english', p.title), 'A')) @@ q.tq \
                          OR coalesce({title_typo}, false)) THEN 'title' \
                     ELSE 'body' END AS matched \
         FROM top t CROSS JOIN q JOIN omz.docs_pages p ON p.id = t.id \
         JOIN omz.docs_spaces sp ON sp.id = p.space_id \
         ORDER BY t.score DESC, t.id DESC"
    );
    Ok(sqlx::query_as(AssertSqlSafe(sql))
        .bind(&plan.q)
        .bind(&plan.hq)
        .bind(plan.scope.as_str())
        .bind(fuzzy)
        .bind(&ids)
        .bind(&scores)
        .bind(plan.before.0)
        .bind(plan.before.1)
        .bind(plan.list.fetch())
        .bind(fuzzy.map(like_escape))
        .fetch_all(conn)
        .await?)
}

#[cfg(test)]
mod tests {
    use super::{Cand, Trigrams, capped};
    use uuid::Uuid;

    #[test]
    fn candidates_past_the_cap_are_cut_and_reported() {
        let cands = |n: u128| {
            (0..n)
                .map(|i| Cand {
                    id: Uuid::from_u128(i),
                    score: 1.0,
                })
                .collect::<Vec<_>>()
        };
        let (kept, partial) = capped(cands(3), 2);
        assert_eq!((kept.len(), partial), (2, true));
        let (kept, partial) = capped(cands(2), 2);
        assert_eq!((kept.len(), partial), (2, false));
    }

    #[test]
    fn the_fuzzy_mode_names_itself() {
        assert_eq!(Trigrams::Schema("public".to_owned()).name(), "trigram");
        assert_eq!(Trigrams::Ilike.name(), "ilike");
    }
}
