//! Content conversion runs on the blocking pool, never on the async runtime.
//! It covers markdown, HTML and JSON parsing, merging and diffing.
//! At most 2 large and 8 small conversions run at once, each waiting a bounded time for its slot.

use std::error;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::room;
use omz_core::{Error, Result};
use tokio::task;
use tokio::time;

/// Inputs over this many bytes are large conversions.
pub const LARGE_INPUT: usize = 1 << 20;
/// Large conversions at once.
pub const LARGE_SLOTS: usize = 2;
/// Small conversions at once.
pub const SMALL_SLOTS: usize = 8;
/// How long a conversion waits for a slot before `503 docs_busy`.
pub const SLOT_WAIT: Duration = Duration::from_secs(10);

/// The conversion slots of one server.
#[derive(Clone, Debug)]
pub struct Gates {
    pub large: Arc<Semaphore>,
    pub small: Arc<Semaphore>,
    pub wait: Duration,
}

impl Default for Gates {
    fn default() -> Self {
        Self::new(LARGE_SLOTS, SMALL_SLOTS, SLOT_WAIT)
    }
}

impl Gates {
    pub fn new(large: usize, small: usize, wait: Duration) -> Self {
        Self {
            large: Arc::new(Semaphore::new(large)),
            small: Arc::new(Semaphore::new(small)),
            wait,
        }
    }

    /// Runs `f` on the blocking pool holding a slot sized by `input_bytes`.
    /// The slot stays held until `f` ends, even when the request is gone.
    /// No slot within `wait` is `503 docs_busy`.
    pub async fn run<R: Send + 'static>(
        &self,
        input_bytes: usize,
        f: impl FnOnce() -> R + Send + 'static,
    ) -> Result<R> {
        let slot = self.slot(input_bytes).await?;
        let job = task::spawn_blocking(move || {
            let out = f();
            drop(slot);
            out
        });
        job.await
            .map_err(|e| room::internal(&format!("content conversion failed: {e}")))
    }

    /// A slot sized by `input_bytes`, for blocking work its holder runs itself, dropping the slot after.
    pub async fn slot(&self, input_bytes: usize) -> Result<OwnedSemaphorePermit> {
        let gate = if input_bytes > LARGE_INPUT {
            &self.large
        } else {
            &self.small
        };
        let slot = time::timeout(self.wait, Arc::clone(gate).acquire_owned()).await;
        slot.map_err(|elapsed| busy_after(&elapsed))?
            .map_err(|closed| busy_after(&closed))
    }
}

/// Runs O(doc) work (a whole read, encode or decode of a page) on the blocking pool, never on the async runtime.
pub async fn off_runtime<R: Send + 'static>(f: impl FnOnce() -> R + Send + 'static) -> Result<R> {
    let job = task::spawn_blocking(f);
    job.await
        .map_err(|e| room::internal(&format!("blocking job failed: {e}")))
}

/// `503 docs_busy`: every conversion slot stayed taken (the docs router adds `Retry-After: 1`).
fn busy_after(why: &dyn error::Error) -> Error {
    tracing::debug!(error = %why, "no conversion slot");
    busy()
}

pub fn busy() -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "docs_busy",
        message: "the server is converting too many large documents right now".into(),
        hint: "Retry after a second; send block ops (POST /docs/pages/{id}/ops) for a local change.",
    }
}

/// The size of a content input in bytes: a markdown / HTML string's length, else JSON's serialized length.
pub fn input_bytes(content: &Value) -> usize {
    if let Value::String(s) = content {
        return s.len();
    }
    let mut n = Counter(0);
    serde_json::to_writer(&mut n, content).map_or(usize::MAX, |()| n.0)
}

struct Counter(usize);

impl io::Write for Counter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;

    use super::{Gates, LARGE_INPUT, input_bytes};

    #[tokio::test]
    async fn inputs_past_a_mebibyte_take_a_large_slot() {
        let gates = Gates::new(1, 1, Duration::from_millis(50));
        assert_eq!(LARGE_INPUT, 1_048_576);
        let small = gates.slot(LARGE_INPUT).await.unwrap();
        assert_eq!(
            (
                gates.large.available_permits(),
                gates.small.available_permits()
            ),
            (1, 0)
        );
        let large = gates.slot(LARGE_INPUT + 1).await.unwrap();
        assert_eq!(gates.large.available_permits(), 0);
        assert!(
            gates.slot(LARGE_INPUT + 1).await.is_err(),
            "no slot is busy"
        );
        drop((small, large));
        let tiny = gates.slot(1).await.unwrap();
        assert_eq!(
            (
                gates.large.available_permits(),
                gates.small.available_permits()
            ),
            (1, 0)
        );
        drop(tiny);
        assert_eq!(gates.run(3, || 7).await.unwrap(), 7);
    }

    #[test]
    fn input_size_is_string_length_or_serialized_json_length() {
        assert_eq!(input_bytes(&json!("héllo")), 6);
        assert_eq!(input_bytes(&json!({"a": [1, 2]})), r#"{"a":[1,2]}"#.len());
    }
}
