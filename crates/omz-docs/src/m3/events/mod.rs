//! `GET /api/v1/docs/events`: server-sent events. `ready` first, then `docs` frames this caller may see at the moment
//! each is sent, `resync` after a gap, and keepalive comments.

pub mod filter;
pub mod streams;

use std::convert::Infallible;
use std::result;
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderName, HeaderValue, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use futures_util::Stream;
use futures_util::stream;
use omz_core::{AppState, Result};
use utoipa::OpenApi;

pub use filter::Wire;

use crate::caller::Caller;
use crate::hub::{Stopping, hub};

#[cfg(test)]
mod pg_tests;

/// Comment lines keep proxies from closing an idle stream.
pub const KEEPALIVE: Duration = Duration::from_secs(15);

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
space and your notification changes), each sent only if you can see its page and space at that moment; `resync` ({}) \
when your stream fell behind and you should re-read; `keepalive` comments every 15 s. Writes nothing. Errors: 403 \
without docs:read, 429 docs_too_many_streams past 5 streams per person.",
    responses((status = 200, content_type = "text/event-stream", body = Wire)))]
async fn events_get(State(state): State<AppState>, caller: Caller) -> Result<Response> {
    caller.read()?;
    let joined = streams::join(&state, caller.person_id(), caller.keys())?;
    let stopping = hub(&state).stopping();
    let sse = Sse::new(feed(joined, stopping))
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

#[derive(Debug)]
struct Feed {
    joined: streams::Joined,
    stopping: Stopping,
    ready: bool,
}

fn feed(
    joined: streams::Joined,
    stopping: Stopping,
) -> impl Stream<Item = result::Result<Event, Infallible>> {
    let start = Feed {
        joined,
        stopping,
        ready: false,
    };
    stream::unfold(start, |mut feed| async move {
        next(&mut feed).await.map(|event| (Ok(event), feed))
    })
}

// A lagged stream drops what is queued and says `resync`; live frames follow from the next event on.
async fn next(feed: &mut Feed) -> Option<Event> {
    if !feed.ready {
        feed.ready = true;
        return Some(Event::default().event("ready").data("{}"));
    }
    loop {
        let data = tokio::select! {
            biased;
            () = feed.stopping.wait() => return None,
            () = feed.joined.sub.woken() => None,
            received = feed.joined.rx.recv() => Some(received?),
        };
        if feed.joined.sub.take_lag() {
            for _ in 0..streams::QUEUE {
                if feed.joined.rx.try_recv().is_err() {
                    break;
                }
            }
            return Some(Event::default().event("resync").data("{}"));
        }
        if let Some(data) = data {
            return Some(Event::default().event("docs").data(&*data));
        }
    }
}
