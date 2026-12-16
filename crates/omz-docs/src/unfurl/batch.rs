//! `POST /api/v1/docs/unfurl/batch`: distinct URLs under one deadline,
//! internal links in the request's own task and public pages fetched concurrently.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use omz_core::{AppState, Error, Result};
use tokio::sync::Semaphore;
use tokio::task::JoinHandle;
use tokio::time::{Instant, timeout_at};

use super::fetch::Policy;
use super::{
    BATCH_CONCURRENCY, BATCH_DEADLINE, LinkPreview, MAX_BATCH, MAX_DISTINCT, MAX_UNFURL_URL,
    internal, preview_for,
};
use crate::caller::Caller;

pub(super) fn too_many(message: String) -> Error {
    Error::BadRequest {
        code: "docs_too_many_urls",
        message,
    }
}

/// The distinct URLs of a batch, at most 100 entries and 20 distinct.
pub(super) fn distinct(urls: &[String]) -> Result<Vec<String>> {
    if urls.len() > MAX_BATCH {
        return Err(too_many(format!("at most {MAX_BATCH} urls")));
    }
    let set: BTreeSet<&String> = urls.iter().collect();
    if set.len() > MAX_DISTINCT {
        return Err(too_many(format!("at most {MAX_DISTINCT} distinct urls")));
    }
    Ok(set.into_iter().cloned().collect())
}

/// Distinct URLs under one deadline. Internal links are read in this request's own task, one at a time.
/// Public pages are fetched concurrently, at most 6 at a time; a fetch past the deadline runs on and warms the cache.
pub(super) async fn previews(
    state: &AppState,
    caller: &Caller,
    policy: Policy,
    urls: Vec<String>,
) -> HashMap<String, Option<LinkPreview>> {
    let deadline = Instant::now() + BATCH_DEADLINE;
    let domain = state.config().domain.clone();
    let (inner, outer): (Vec<_>, Vec<_>) = urls
        .into_iter()
        .partition(|u| reads_db(domain.as_deref(), u));
    let gate = Arc::new(Semaphore::new(BATCH_CONCURRENCY));
    let tasks: Vec<_> = outer
        .into_iter()
        .map(|u| (u.clone(), spawn_one(state, caller, policy, &gate, u)))
        .collect();
    let mut out = HashMap::new();
    for u in inner {
        let p = timeout_at(deadline, preview_for(state, caller, policy, &u)).await;
        out.insert(u, p.ok().and_then(Result::ok).flatten());
    }
    for (u, task) in tasks {
        let p = timeout_at(deadline, task)
            .await
            .ok()
            .and_then(Result::ok)
            .flatten();
        out.insert(u, p);
    }
    out
}

// A link into this server the database answers (other URLs are a web fetch or a plain link, no connection).
fn reads_db(domain: Option<&str>, url: &str) -> bool {
    let url = url.trim();
    url.len() <= MAX_UNFURL_URL && matches!(internal(domain, url), Some(Some(_)))
}

fn spawn_one(
    state: &AppState,
    caller: &Caller,
    policy: Policy,
    gate: &Arc<Semaphore>,
    url: String,
) -> JoinHandle<Option<LinkPreview>> {
    let (state, caller, gate) = (state.clone(), caller.clone(), Arc::clone(gate));
    tokio::spawn(async move {
        let _permit = gate.acquire_owned().await.ok();
        preview_for(&state, &caller, policy, &url)
            .await
            .ok()
            .flatten()
    })
}

#[cfg(test)]
mod tests {
    use super::{distinct, reads_db};

    #[test]
    fn batches_are_capped_and_deduplicated() {
        let urls: Vec<String> = ["b", "a", "b"].map(str::to_owned).to_vec();
        assert_eq!(distinct(&urls).unwrap(), vec!["a", "b"]);
        let many: Vec<String> = (0..21)
            .map(|i| format!("https://x.example.com/{i}"))
            .collect();
        assert!(distinct(&many).is_err());
        let repeated = vec!["https://x.example.com/".to_owned(); 100];
        assert_eq!(distinct(&repeated).unwrap().len(), 1);
        let over = vec!["https://x.example.com/".to_owned(); 101];
        assert!(distinct(&over).is_err());
        let id = uuid::Uuid::from_u128(3);
        assert!(reads_db(None, &format!("/d/{id}")));
        assert!(!reads_db(None, "/app/chat"));
        assert!(!reads_db(None, "https://example.com/"));
    }
}
