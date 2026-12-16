//! Live updates for the app's open Tasks screens: `GET /api/v1/tasks/events` streams server-sent
//! events that name what changed, so a screen loads it again. It is not an operation, since MCP
//! and the CLI do not stream: the app opens it itself, signed in, with `tasks:read`.

use std::convert::Infallible;
use std::result::Result as StdResult;
use std::sync::LazyLock;

use axum::response::sse::{Event, KeepAlive, Sse};
use futures_util::stream::{self, Stream};
use omz_core::{Actor, Result};
use serde::Serialize;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::broadcast::{self, Receiver, Sender};
use tracing::debug;
use uuid::Uuid;

use crate::api::may_read;

pub(crate) const PATH: &str = "/api/v1/tasks/events";
const BUFFER: usize = 256;
/// The event a stream gets when it fell behind and missed changes: reload everything.
const LAGGED: &str = "lagged";

/// One change made through the `tasks.*` operations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Change {
    /// `task.created`, `task.updated`, `task.deleted`, `comment.created`, `comment.updated`,
    /// `comment.deleted`, `project.created`, `project.updated`, `project.deleted` or `label.created`.
    pub(crate) kind: &'static str,
    pub(crate) project_id: Option<String>,
    pub(crate) task_id: Option<String>,
    #[serde(rename = "ref")]
    pub(crate) reference: Option<String>,
    /// The person who made it.
    pub(crate) actor_id: Uuid,
}

static CHANGES: LazyLock<Sender<Change>> = LazyLock::new(|| broadcast::channel(BUFFER).0);

/// Hands `change` to every open stream.
pub(crate) fn publish(change: Change) {
    if let Err(unheard) = CHANGES.send(change) {
        debug!(kind = unheard.0.kind, "no Tasks screen is open");
    }
}

fn event(change: &Change) -> Event {
    Event::default()
        .event(change.kind)
        .data(serde_json::to_string(change).unwrap_or_default())
}

/// The changes published from now on, as events.
fn changes() -> impl Stream<Item = StdResult<Event, Infallible>> {
    stream::unfold(
        CHANGES.subscribe(),
        |mut receiver: Receiver<Change>| async move {
            match receiver.recv().await {
                Ok(change) => Some((Ok(event(&change)), receiver)),
                Err(RecvError::Lagged(missed)) => Some((
                    Ok(Event::default().event(LAGGED).data(missed.to_string())),
                    receiver,
                )),
                Err(RecvError::Closed) => None,
            }
        },
    )
}

/// `GET /api/v1/tasks/events`: `task.*`, `comment.*`, `project.*` and `label.created` events.
/// Their data is a [`Change`]; a `lagged` event says the stream missed some.
pub(crate) async fn events(
    actor: Actor,
) -> Result<Sse<impl Stream<Item = StdResult<Event, Infallible>>>> {
    may_read(&actor)?;
    Ok(Sse::new(changes()).keep_alive(KeepAlive::default()))
}

#[cfg(test)]
mod tests {
    use futures_util::StreamExt;
    use omz_core::{Actor, Error};
    use uuid::Uuid;

    use super::{Change, changes, events, publish};

    fn change(kind: &'static str) -> Change {
        Change {
            kind,
            project_id: Some("p1".to_owned()),
            task_id: Some("t1".to_owned()),
            reference: Some("LAU-2".to_owned()),
            actor_id: Uuid::from_u128(0xada),
        }
    }

    #[tokio::test]
    async fn open_streams_hear_each_change_in_order() {
        let mut stream = Box::pin(changes());
        publish(change("task.created"));
        publish(change("task.updated"));
        let first = format!("{:?}", stream.next().await.unwrap().unwrap());
        assert!(first.contains("task.created"), "{first}");
        let second = format!("{:?}", stream.next().await.unwrap().unwrap());
        assert!(second.contains("task.updated"), "{second}");
    }

    #[test]
    fn changes_read_with_contract_field_names() {
        let json = serde_json::to_value(change("comment.created")).unwrap();
        assert_eq!(json["ref"], "LAU-2");
        assert_eq!(json["project_id"], "p1");
        assert_eq!(json["task_id"], "t1");
        assert_eq!(json["kind"], "comment.created");
        assert_eq!(json["actor_id"], Uuid::from_u128(0xada).to_string());
    }

    #[tokio::test]
    async fn the_stream_needs_tasks_read() {
        assert!(matches!(
            events(Actor::Anonymous).await,
            Err(Error::Unauthorized)
        ));
        let reader = Actor::User {
            id: Uuid::from_u128(1),
            email: "ada@example.com".to_owned(),
            roles: vec!["tasks:read".to_owned()],
        };
        assert!(events(reader).await.is_ok());
    }
}
