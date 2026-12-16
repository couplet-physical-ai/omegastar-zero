//! `GET /api/v1/docs/admin/health`: the Docs counters an operator reads after a deploy, as integers only (no ids, no
//! text). Other parts of the crate bump the counters through [`counters`].

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use chrono::Utc;
use omz_core::{AppState, Error, Result};
use serde::Serialize;
use utoipa::{OpenApi, ToSchema};

use crate::caller::Caller;
use crate::m3::events::streams;

/// The live counters of one server.
#[derive(Debug)]
pub struct Counters {
    pub unaudited_writes: AtomicU64,
    pub pending_completions: AtomicU64,
    pub derive_failing_pages: AtomicU64,
    pub pool_timeouts: AtomicU64,
    started_at: i64,
}

impl Default for Counters {
    fn default() -> Self {
        Self {
            unaudited_writes: AtomicU64::new(0),
            pending_completions: AtomicU64::new(0),
            derive_failing_pages: AtomicU64::new(0),
            pool_timeouts: AtomicU64::new(0),
            started_at: Utc::now().timestamp(),
        }
    }
}

/// Counts `e` when it is a database acquire that timed out.
pub fn note_pool_timeout(state: &AppState, e: &Error) {
    if matches!(e, Error::Db(sqlx::Error::PoolTimedOut)) {
        counters(state)
            .pool_timeouts
            .fetch_add(1, Ordering::Relaxed);
    }
}

/// The counters of `state`; the first call pins the start time, so the server calls it once at start.
pub fn counters(state: &AppState) -> Arc<Counters> {
    state.extension(Counters::default)
}

/// The Docs health counters since this server started.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Health {
    /// Writes stored without their audit row (each also logged at error)
    pub unaudited_writes: u64,
    /// Writes answered 202 whose audit row still waits for the store
    pub pending_completions: u64,
    /// Pages whose derived content failed to refresh at least once in a row
    pub derive_failing_pages: u64,
    /// Database acquires that timed out
    pub pool_timeouts: u64,
    /// Live event streams
    pub event_streams: u64,
    /// When this server started (Unix seconds)
    pub process_started_at: i64,
}

#[derive(OpenApi)]
#[openapi(paths(health_get), components(schemas(Health)))]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/admin/health", get(health_get))
        .with_state(state)
}

#[utoipa::path(get, path = "/api/v1/docs/admin/health", operation_id = "docs.health", tag = "docs",
    summary = "Read the Docs health counters (docs admins)",
    description = "Integers only, counted since this server started: unaudited_writes, pending_completions, \
derive_failing_pages, pool_timeouts, event_streams and process_started_at (Unix seconds). Needs docs:admin (or \
admin). Writes nothing. Errors: 403 docs_admin_required.",
    responses((status = 200, body = Health)))]
async fn health_get(State(state): State<AppState>, caller: Caller) -> Result<Json<Health>> {
    if !caller.docs_admin() {
        return Err(Error::Domain {
            status: StatusCode::FORBIDDEN,
            code: "docs_admin_required",
            message: "the Docs health counters need docs:admin".to_owned(),
            hint: "Ask an admin for the docs:admin permission.",
        });
    }
    Ok(Json(health(&state)))
}

/// The counters now.
pub fn health(state: &AppState) -> Health {
    let counters = counters(state);
    Health {
        unaudited_writes: counters.unaudited_writes.load(Ordering::Relaxed),
        pending_completions: counters.pending_completions.load(Ordering::Relaxed),
        derive_failing_pages: counters.derive_failing_pages.load(Ordering::Relaxed),
        pool_timeouts: counters.pool_timeouts.load(Ordering::Relaxed),
        event_streams: u64::try_from(streams::live(state)).unwrap_or(u64::MAX),
        process_started_at: counters.started_at,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::Ordering;

    use axum::http::StatusCode;
    use chrono::Utc;

    use omz_core::auth::setup_authenticator;
    use omz_core::{AppState, Config, Error};

    use super::{Health, counters, health, note_pool_timeout};
    use crate::m3::events::streams;
    use crate::m3::search::fixture::{ANA, RW, TestDb, user};

    #[test]
    fn only_a_timed_out_acquire_counts_as_a_pool_timeout() {
        let state =
            AppState::new(Config::default(), vec![crate::spec()], setup_authenticator).unwrap();
        note_pool_timeout(&state, &Error::Db(sqlx::Error::PoolTimedOut));
        note_pool_timeout(&state, &Error::Db(sqlx::Error::RowNotFound));
        note_pool_timeout(&state, &Error::NotReady);
        assert_eq!(counters(&state).pool_timeouts.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn docs_admins_read_the_counters() {
        let Some(db) = TestDb::create().await else {
            return;
        };
        let started = counters(&db.state).started_at;
        assert!((Utc::now().timestamp() - started).abs() < 60);
        counters(&db.state)
            .unaudited_writes
            .fetch_add(2, Ordering::Relaxed);
        counters(&db.state)
            .pending_completions
            .fetch_add(3, Ordering::Relaxed);
        counters(&db.state)
            .derive_failing_pages
            .fetch_add(4, Ordering::Relaxed);
        counters(&db.state)
            .pool_timeouts
            .fetch_add(5, Ordering::Relaxed);
        let joined = streams::join(&db.state, ANA, &[]).unwrap();
        let expected = Health {
            unaudited_writes: 2,
            pending_completions: 3,
            derive_failing_pages: 4,
            pool_timeouts: 5,
            event_streams: 1,
            process_started_at: started,
        };
        assert_eq!(health(&db.state), expected);
        let (status, body) = db
            .get(user(ANA, &["docs:admin"]), "/api/v1/docs/admin/health")
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, serde_json::to_value(&expected).unwrap());
        let (status, body) = db.get(user(ANA, &RW), "/api/v1/docs/admin/health").await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::FORBIDDEN, Some("docs_admin_required"))
        );
        drop(joined);
        assert_eq!(health(&db.state).event_streams, 0);
        db.close().await;
    }
}
