//! Docs change events: ids only, never titles or content. Each change is published once into one in-process
//! channel; the SSE dispatcher forwards it to the streams whose reader may see it when it is sent.

use std::sync::Arc;

use omz_core::AppState;
use serde::Serialize;
use tokio::sync::broadcast;
use utoipa::ToSchema;
use uuid::Uuid;

/// Events buffered for a slow dispatcher; one further behind makes every stream `resync`.
pub const CHANNEL_CAPACITY: usize = 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DocsEvent {
    Tree {
        space_id: Uuid,
        space_key: String,
        page_id: Option<Uuid>,
        op: &'static str,
        tree_rev: i64,
    },
    Page {
        page_id: Uuid,
        space_id: Uuid,
        op: &'static str,
        content_rev: Option<i64>,
    },
    Comment {
        page_id: Uuid,
        comment_id: Uuid,
        thread_id: Uuid,
        op: &'static str,
    },
    Notification {
        #[serde(skip)]
        person_id: Uuid,
        notification_id: Option<Uuid>,
        unread_count: i64,
    },
    Space {
        space_id: Uuid,
        space_key: String,
        op: &'static str,
    },
    /// A page deleted forever. `viewers`: the principal keys that could view it before the delete; never sent.
    Purged {
        space_id: Uuid,
        space_key: String,
        page_id: Uuid,
        tree_rev: i64,
        #[serde(skip)]
        viewers: Vec<String>,
    },
}

/// The server's one events channel.
#[derive(Debug)]
pub struct Events {
    tx: broadcast::Sender<DocsEvent>,
}

impl Default for Events {
    fn default() -> Self {
        Self {
            tx: broadcast::channel(CHANNEL_CAPACITY).0,
        }
    }
}

impl Events {
    /// Never blocks; nobody listening is fine.
    pub fn publish(&self, event: DocsEvent) {
        if self.tx.send(event).is_err() {
            tracing::trace!("docs: event with no listener");
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<DocsEvent> {
        self.tx.subscribe()
    }
}

/// The events channel of `state`.
pub fn events(state: &AppState) -> Arc<Events> {
    state.extension(Events::default)
}

/// Publishes `event` on the server of `state`.
pub fn publish(state: &AppState, event: DocsEvent) {
    events(state).publish(event);
}
