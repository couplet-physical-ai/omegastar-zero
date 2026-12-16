//! Page embeddings for meaning-based re-ranking. They need both pgvector (migration 8020) and an embeddings
//! endpoint in the `docs.embeddings` setting; without either, search ranks words and trigrams only.
//! Embeddings are derived data like the content columns: no audit row, and a newer `content_rev` is never
//! overwritten.

use std::result::Result as StdResult;
use std::time::Duration;

use omz_core::{AppState, Result, settings};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgExecutor};
use tokio::select;
use tokio::time::{Instant, sleep};
use uuid::Uuid;

use crate::hub::{Stopping, hub};

/// The setting naming the embeddings endpoint.
pub const SETTING: &str = "docs.embeddings";
/// Components of every embedding (the column is `vector(1024)`).
pub const DIMS: usize = 1024;
/// Body characters embedded after the title.
pub const EMBED_CHARS: i32 = 8000;
/// Most pages one pass embeds.
pub const MAX_BATCH: i64 = 500;
/// The bound on one endpoint call.
pub const CALL_TIMEOUT: Duration = Duration::from_secs(10);
const EVERY: Duration = Duration::from_secs(30);
const SETUP_EVERY: Duration = Duration::from_secs(600);

/// `docs.embeddings`: an OpenAI-compatible `POST …/embeddings` endpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Endpoint {
    /// The full URL, for example `http://127.0.0.1:11434/v1/embeddings`
    pub url: String,
    pub model: String,
    /// Sent as a bearer token when set
    #[serde(default)]
    pub api_key: Option<String>,
}

/// Text to a unit vector of [`DIMS`] components, or nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Embedder {
    Off,
    Http(Endpoint),
    /// Tests: a deterministic vector per text, where shared words give nearby vectors
    #[cfg(test)]
    Fake,
}

/// Why an endpoint gave no embedding.
#[derive(Debug, thiserror::Error)]
pub enum EmbedError {
    #[error("the embeddings endpoint failed: {0}")]
    Call(#[from] reqwest::Error),
    #[error("the embeddings endpoint answered {0} components, not 1024")]
    Dims(usize),
    #[error("the embeddings endpoint answered no embedding")]
    Empty,
}

#[derive(Serialize)]
struct Request<'a> {
    model: &'a str,
    input: &'a str,
    dimensions: usize,
    encoding_format: &'static str,
}

#[derive(Deserialize)]
struct Response {
    data: Vec<Datum>,
}

#[derive(Deserialize)]
struct Datum {
    embedding: Vec<f32>,
}

impl Embedder {
    /// The embedder the `docs.embeddings` setting names; `Off` when unset or blank.
    pub async fn configured(conn: impl PgExecutor<'_>) -> Result<Self> {
        let endpoint = settings::get::<Endpoint>(conn, SETTING).await?;
        Ok(endpoint
            .filter(|e| !e.url.trim().is_empty() && !e.model.trim().is_empty())
            .map_or(Self::Off, Self::Http))
    }

    /// The embedding of `text`; `Ok(None)` when off.
    pub async fn embed(&self, text: &str) -> StdResult<Option<Vec<f32>>, EmbedError> {
        match self {
            Self::Off => Ok(None),
            Self::Http(endpoint) => call(endpoint, text).await.map(Some),
            #[cfg(test)]
            Self::Fake => Ok(Some(fake(text))),
        }
    }
}

async fn call(endpoint: &Endpoint, text: &str) -> StdResult<Vec<f32>, EmbedError> {
    let client = reqwest::Client::builder().timeout(CALL_TIMEOUT).build()?;
    let mut request = client.post(endpoint.url.trim()).json(&Request {
        model: endpoint.model.trim(),
        input: text,
        dimensions: DIMS,
        encoding_format: "float",
    });
    if let Some(key) = endpoint.api_key.as_deref().filter(|k| !k.is_empty()) {
        request = request.bearer_auth(key);
    }
    let answer: Response = request.send().await?.error_for_status()?.json().await?;
    let vector = answer
        .data
        .into_iter()
        .next()
        .map(|d| d.embedding)
        .ok_or(EmbedError::Empty)?;
    if vector.len() != DIMS {
        return Err(EmbedError::Dims(vector.len()));
    }
    Ok(normalise(vector))
}

/// Where pgvector's type and operators live, quoted, once the embedding column exists.
pub async fn schema(conn: &mut PgConnection) -> Result<Option<String>> {
    let (schema, column): (Option<String>, bool) = sqlx::query_as(
        "SELECT quote_ident(omz.docs_vector_schema()), EXISTS (SELECT 1 FROM pg_attribute \
           WHERE attrelid = 'omz.docs_pages'::regclass AND attname = 'embedding' AND NOT attisdropped)",
    )
    .fetch_one(conn)
    .await?;
    Ok(schema.filter(|_| column))
}

/// The query's embedding and pgvector's schema, when both exist. An endpoint failure costs only the re-ranking.
pub(super) async fn for_query(state: &AppState, text: &str) -> Result<Option<Meaning>> {
    let pool = state.db()?.pool();
    let mut conn = pool.acquire().await?;
    let Some(schema) = schema(&mut conn).await? else {
        return Ok(None);
    };
    let embedder = Embedder::configured(&mut *conn).await?;
    drop(conn);
    Ok(with(&embedder, schema, text).await)
}

pub(super) async fn with(embedder: &Embedder, schema: String, text: &str) -> Option<Meaning> {
    match embedder.embed(text).await {
        Ok(vector) => vector.map(|vector| Meaning { schema, vector }),
        Err(error) => {
            tracing::warn!(%error, "docs: search runs without meaning re-ranking");
            None
        }
    }
}

/// A query embedding and the schema its operators are named through.
#[derive(Debug, Clone)]
pub(super) struct Meaning {
    pub(super) schema: String,
    pub(super) vector: Vec<f32>,
}

impl Meaning {
    /// The score term added to a candidate's rank: 0.3 times its cosine similarity, never below zero.
    pub(super) fn term(&self, param: u8) -> String {
        let s = &self.schema;
        format!(
            " + 0.3 * greatest(coalesce(1 - (p.embedding OPERATOR({s}.<=>) ${param}::float4[]::{s}.vector), 0), 0)"
        )
    }
}

/// Embeds up to `batch` stale pages with `embedder`; returns how many were stored (0 when off or without pgvector).
pub async fn embed_pending(state: &AppState, embedder: &Embedder, batch: i64) -> Result<usize> {
    let pool = state.db()?.pool();
    let Some(schema) = schema(&mut *pool.acquire().await?).await? else {
        return Ok(0);
    };
    let rows: Vec<(Uuid, i64, String, String)> = sqlx::query_as(
        "SELECT id, content_rev, title, left(content_text, $2) FROM omz.docs_pages \
         WHERE deleted_at IS NULL AND embedded_rev < content_rev ORDER BY edited_at, id LIMIT $1",
    )
    .bind(batch.clamp(1, MAX_BATCH))
    .bind(EMBED_CHARS)
    .fetch_all(pool)
    .await?;
    let store = format!(
        "UPDATE omz.docs_pages SET embedding = $3::float4[]::{schema}.vector, embedded_rev = $2 \
         WHERE id = $1 AND content_rev = $2"
    );
    let mut stored = 0;
    for (id, rev, title, body) in rows {
        let vector = match embedder.embed(&format!("{title}\n{body}")).await {
            Ok(Some(vector)) => vector,
            Ok(None) => return Ok(stored),
            Err(error) => {
                tracing::warn!(%error, "docs: page embeddings paused");
                return Ok(stored);
            }
        };
        let done = sqlx::query(AssertSqlSafe(store.clone()))
            .bind(id)
            .bind(rev)
            .bind(&vector)
            .execute(pool)
            .await?;
        stored += usize::from(done.rows_affected() > 0);
    }
    Ok(stored)
}

/// Every 30 s, embeds stale pages while an endpoint is configured. Every 10 minutes it also retries
/// `omz.docs_vector_setup()`, so pgvector installed after the migration is used without a restart.
pub fn run(state: &AppState) {
    let state = state.clone();
    hub(&state).spawn(|mut stopping: Stopping| async move {
        let mut setup_at: Option<Instant> = None;
        loop {
            select! {
                () = stopping.wait() => return,
                () = sleep(EVERY) => {}
            }
            if let Err(error) = pass(&state, &mut setup_at).await {
                tracing::warn!(%error, "docs: page embedding pass failed");
            }
        }
    });
}

async fn pass(state: &AppState, setup_at: &mut Option<Instant>) -> Result<()> {
    let pool = state.db()?.pool();
    let embedder = Embedder::configured(pool).await?;
    if embedder == Embedder::Off {
        return Ok(());
    }
    if setup_at.is_none_or(|at| at.elapsed() >= SETUP_EVERY) {
        *setup_at = Some(Instant::now());
        sqlx::query("SELECT omz.docs_vector_setup()")
            .execute(pool)
            .await?;
    }
    let stored = embed_pending(state, &embedder, MAX_BATCH).await?;
    if stored > 0 {
        tracing::debug!(stored, "docs: pages embedded");
    }
    Ok(())
}

/// Sum of one SHA-256-seeded pseudo-random vector per lowercase word, normalised: shared words give nearby vectors.
#[cfg(test)]
pub fn fake(text: &str) -> Vec<f32> {
    use sha2::{Digest, Sha256};
    let lower = text.to_lowercase();
    let mut words: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    if words.is_empty() {
        words.push(&lower);
    }
    let mut sum = vec![0f32; DIMS];
    for word in words {
        let seed = Sha256::digest(word.as_bytes());
        let parts = (0u32..64).flat_map(|block| {
            let digest = Sha256::new()
                .chain_update(seed)
                .chain_update(block.to_le_bytes())
                .finalize();
            digest
                .as_chunks::<2>()
                .0
                .iter()
                .map(|pair| f32::from(u16::from_le_bytes(*pair)) / 32768.0 - 1.0)
                .collect::<Vec<_>>()
        });
        sum.iter_mut().zip(parts).for_each(|(s, w)| *s += w);
    }
    normalise(sum)
}

fn normalise(v: Vec<f32>) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm == 0.0 {
        return v;
    }
    v.into_iter().map(|x| x / norm).collect()
}

#[cfg(test)]
mod tests {
    use super::{DIMS, Embedder, Endpoint, fake, normalise};

    #[test]
    fn fake_vectors_are_unit_length_and_shared_words_are_nearer() {
        let dot = |a: &[f32], b: &[f32]| a.iter().zip(b).map(|(x, y)| x * y).sum::<f32>();
        let a = fake("release train");
        assert_eq!(a.len(), DIMS);
        assert!((dot(&a, &a) - 1.0).abs() < 1e-4);
        let near = fake("release checklist");
        let far = fake("lunch menu");
        assert!(dot(&a, &near) > dot(&a, &far) + 0.2);
    }

    #[test]
    fn normalising_keeps_direction_and_leaves_zero_alone() {
        assert_eq!(normalise(vec![3.0, 4.0]), vec![0.6, 0.8]);
        assert_eq!(normalise(vec![0.0, 0.0]), vec![0.0, 0.0]);
    }

    #[tokio::test]
    async fn off_embeds_nothing_and_the_key_is_optional() {
        assert_eq!(Embedder::Off.embed("x").await.unwrap(), None);
        let endpoint: Endpoint = serde_json::from_value(serde_json::json!({
            "url": "http://127.0.0.1:9/v1/embeddings", "model": "m"
        }))
        .unwrap();
        assert_eq!(endpoint.api_key, None);
    }
}
