//! Live updates for the app's open Sign screens.
//! `GET /api/v1/sign/events` streams server-sent events naming the document that changed, so a screen loads it again.
//! It is not an operation, since MCP and the CLI do not stream.
//! Each person hears only about their own documents.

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

use crate::READ;
use crate::api::Caller;

pub(crate) const PATH: &str = "/api/v1/sign/events";
const BUFFER: usize = 256;
const LAGGED: &str = "lagged";

/// One change to a document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Change {
    /// `document.created|updated|sent|viewed|signed|completed|declined|voided|deleted`.
    #[serde(skip)]
    pub(crate) kind: &'static str,
    pub(crate) document_id: String,
    pub(crate) recipient_id: Option<String>,
    pub(crate) actor_name: Option<String>,
    /// Whose document it is.
    #[serde(skip)]
    pub(crate) owner: Uuid,
}

impl Change {
    pub(crate) fn new(kind: &'static str, document: i64, caller: &Caller) -> Self {
        Self {
            kind,
            document_id: document.to_string(),
            recipient_id: None,
            actor_name: Some(caller.me().name.clone()),
            owner: caller.person,
        }
    }
}

static CHANNEL: LazyLock<Sender<Change>> = LazyLock::new(|| broadcast::channel(BUFFER).0);

/// Tells every open stream of the document's owner.
pub(crate) fn publish(change: Change) {
    if CHANNEL.send(change).is_err() {
        debug!("no Sign screen is open");
    }
}

fn event(change: &Change) -> Event {
    Event::default()
        .event(change.kind)
        .data(serde_json::to_string(change).unwrap_or_default())
}

fn changes(person: Uuid) -> impl Stream<Item = StdResult<Event, Infallible>> {
    stream::unfold(
        CHANNEL.subscribe(),
        move |mut receiver: Receiver<Change>| async move {
            loop {
                match receiver.recv().await {
                    Ok(change) if change.owner == person => {
                        return Some((Ok(event(&change)), receiver));
                    }
                    Ok(_) => {}
                    Err(RecvError::Lagged(missed)) => {
                        return Some((
                            Ok(Event::default().event(LAGGED).data(missed.to_string())),
                            receiver,
                        ));
                    }
                    Err(RecvError::Closed) => return None,
                }
            }
        },
    )
}

/// `GET /api/v1/sign/events`, with `sign:read`.
pub(crate) async fn events(
    actor: Actor,
) -> Result<Sse<impl Stream<Item = StdResult<Event, Infallible>>>> {
    actor.require(READ)?;
    let person = actor.person().ok_or(omz_core::Error::Unauthorized)?;
    Ok(Sse::new(changes(person)).keep_alive(KeepAlive::default()))
}

#[cfg(test)]
mod tests {
    use futures_util::StreamExt;
    use omz_core::{Actor, Error};
    use uuid::Uuid;

    use super::{Change, changes, events, publish};

    fn change(kind: &'static str, owner: u128) -> Change {
        Change {
            kind,
            document_id: "7".to_owned(),
            recipient_id: Some("2".to_owned()),
            actor_name: Some("Bob".to_owned()),
            owner: Uuid::from_u128(owner),
        }
    }

    #[tokio::test]
    async fn people_hear_about_their_own_documents_only() {
        let mut stream = Box::pin(changes(Uuid::from_u128(1)));
        publish(change("document.viewed", 2));
        publish(change("document.signed", 1));
        let first = format!("{:?}", stream.next().await.unwrap().unwrap());
        assert!(first.contains("document.signed"), "{first}");
        let data = serde_json::to_value(change("document.signed", 1)).unwrap();
        assert_eq!(
            data,
            serde_json::json!({"document_id": "7", "recipient_id": "2", "actor_name": "Bob"})
        );
    }

    #[tokio::test]
    async fn the_stream_needs_sign_read() {
        assert!(matches!(
            events(Actor::Anonymous).await,
            Err(Error::Unauthorized)
        ));
        let reader = Actor::User {
            id: Uuid::from_u128(1),
            email: "ada@example.com".to_owned(),
            roles: vec!["sign:read".to_owned()],
        };
        assert!(events(reader).await.is_ok());
    }
}
