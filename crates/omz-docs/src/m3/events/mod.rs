//! `GET /api/v1/docs/events`: server-sent events. `ready` first, then `docs` frames this caller may see at the moment
//! each is sent, `resync` after a gap, and keepalive comments.

pub mod filter;
pub mod streams;

use std::convert::Infallible;
use std::result;
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use futures_util::Stream;
use futures_util::stream;
use omz_core::{Actor, AppState, Result};
use tokio::time::{self, Instant, Interval, MissedTickBehavior};
use utoipa::OpenApi;
use uuid::Uuid;

pub use filter::Wire;

use crate::caller::{Caller, Origin};
use crate::hub::{Stopping, hub};
use crate::live;

#[cfg(test)]
mod access_pg_tests;
#[cfg(test)]
mod pg_tests;

/// Comment lines keep proxies from closing an idle stream.
pub const KEEPALIVE: Duration = Duration::from_secs(15);
/// How often a stream re-resolves its credential: new keys apply; a revoked credential or an inactive person ends it.
pub const REVALIDATE: Duration = Duration::from_secs(300);

#[derive(OpenApi)]
#[openapi(paths(events_get), components(schemas(Wire)))]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/events", get(events_get))
        .with_state(state)
}

#[utoipa::path(get, path = "/api/v1/docs/events", operation_id = "docs.events", tag = "docs",
    summary = "Stream Docs changes you can see as server-sent events",
    description = "Server-sent events: `ready` ({}) first, then `docs` frames carrying ids only (tree, page, comment, \
space and your notification changes), each sent only if you can see its page and space at that moment; `access` \
frames ({page_id, space_id, my_level}, null = lost) when your level on a page or space you were told about changes; \
`resync` ({}) when your stream fell behind and you should re-read; `keepalive` comments every 15 s. Every 300 s the \
stream re-checks your credential and ends when it no longer holds. Writes nothing. Errors: 403 without docs:read, \
429 docs_too_many_streams past 5 streams per person.",
    responses((status = 200, content_type = "text/event-stream", body = Wire)))]
async fn events_get(
    State(state): State<AppState>,
    actor: Actor,
    headers: HeaderMap,
    caller: Caller,
) -> Result<Response> {
    caller.read()?;
    let joined = streams::join(&state, caller.person_id(), caller.keys())?;
    let stopping = hub(&state).stopping();
    let every = revalidate_every(&state);
    let check = Revalidate {
        cred: live::credential(&headers),
        origin: caller.origin(),
        person: caller.person_id(),
        state,
        actor,
    };
    let sse = Sse::new(feed(joined, stopping, check, every))
        .keep_alive(KeepAlive::new().interval(KEEPALIVE).text("keepalive"));
    let no_buffer = (
        HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );
    Ok((
        [
            (header::CACHE_CONTROL, HeaderValue::from_static("no-cache")),
            no_buffer,
        ],
        sse,
    )
        .into_response())
}

/// How often a server's streams re-check their credential: [`REVALIDATE`] unless set before the first stream.
#[derive(Debug, Clone, Copy)]
pub struct RevalidateEvery(pub Duration);

fn revalidate_every(state: &AppState) -> Duration {
    state.extension(|| RevalidateEvery(REVALIDATE)).0
}

#[derive(Debug)]
struct Revalidate {
    state: AppState,
    cred: HeaderMap,
    actor: Actor,
    origin: Origin,
    person: Uuid,
}

impl Revalidate {
    // Fresh principals, never the cache: a revoked credential, another principal or an inactive person ends it.
    async fn still_valid(&self, sub: &streams::Sub) -> bool {
        let Ok(now) = (self.state.authenticator())(&self.state, &self.cred).await else {
            return false;
        };
        if !live::same_principal(&now, &self.actor) {
            return false;
        }
        match Caller::resolve_fresh(&self.state, &now, self.origin).await {
            Ok(c) if c.read().is_ok() && c.person_id() == self.person => {
                sub.set_keys(c.keys());
                true
            }
            Ok(_) | Err(_) => false,
        }
    }
}

#[derive(Debug)]
struct Feed {
    joined: streams::Joined,
    stopping: Stopping,
    check: Revalidate,
    revalidate: Interval,
    ready: bool,
}

enum Step {
    Send(Event),
    Idle,
    Check,
    End,
}

fn feed(
    joined: streams::Joined,
    stopping: Stopping,
    check: Revalidate,
    every: Duration,
) -> impl Stream<Item = result::Result<Event, Infallible>> {
    let mut revalidate = time::interval_at(Instant::now() + every, every);
    revalidate.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let start = Feed {
        joined,
        stopping,
        check,
        revalidate,
        ready: false,
    };
    stream::unfold(start, |mut feed| async move {
        next(&mut feed).await.map(|event| (Ok(event), feed))
    })
}

async fn next(feed: &mut Feed) -> Option<Event> {
    if !feed.ready {
        feed.ready = true;
        return Some(Event::default().event("ready").data("{}"));
    }
    loop {
        match step(feed).await {
            Step::Send(event) => return Some(event),
            Step::End => return None,
            Step::Check if !feed.check.still_valid(&feed.joined.sub).await => return None,
            Step::Check | Step::Idle => {}
        }
    }
}

// A lagged stream drops what is queued and says `resync`; live frames follow from the next event on.
async fn step(feed: &mut Feed) -> Step {
    let data = tokio::select! {
        biased;
        () = feed.stopping.wait() => return Step::End,
        _ = feed.revalidate.tick() => return Step::Check,
        () = feed.joined.sub.woken() => None,
        received = feed.joined.rx.recv() => match received {
            Some(data) => Some(data),
            None => return Step::End,
        },
    };
    if feed.joined.sub.take_lag() {
        for _ in 0..streams::QUEUE {
            if feed.joined.rx.try_recv().is_err() {
                break;
            }
        }
        return Step::Send(Event::default().event("resync").data("{}"));
    }
    data.map_or(Step::Idle, |data| {
        Step::Send(Event::default().event("docs").data(&*data))
    })
}
