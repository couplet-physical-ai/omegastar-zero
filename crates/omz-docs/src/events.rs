//! Docs change events: ids only, never titles or content. Each change is published once into one in-process
//! channel; the SSE dispatcher forwards it to the streams whose reader may see it when it is sent.

use std::sync::Arc;

use omz_core::AppState;
use serde::Serialize;
use tokio::sync::broadcast;
use utoipa::ToSchema;
use uuid::Uuid;

#[cfg(test)]
mod pg_tests;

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

/// A `tree` event in `space_id` (its key and current `tree_rev` read now) about `page_id`.
pub async fn publish_tree(
    state: &AppState,
    space_id: Uuid,
    page_id: Option<Uuid>,
    op: &'static str,
) {
    let Some((space_key, tree_rev)) = space_row(state, space_id).await else {
        return;
    };
    publish(
        state,
        DocsEvent::Tree {
            space_id,
            space_key,
            page_id,
            op,
            tree_rev,
        },
    );
}

/// A `tree` event in the space `page` is in now.
pub async fn publish_tree_of(state: &AppState, page: Uuid, op: &'static str) {
    if let Some(space) = space_of(state, page).await {
        publish_tree(state, space, Some(page), op).await;
    }
}

/// `moved` in the space a page left and, if another, the one it entered: each frame names its own space.
pub async fn publish_moved(state: &AppState, page: Uuid, from: Uuid, to: Uuid) {
    publish_tree(state, from, Some(page), "moved").await;
    if to != from {
        publish_tree(state, to, Some(page), "moved").await;
    }
}

/// A purge's `tree` `deleted` event, with the keys that could view the page inside the purge (`viewers`).
pub async fn publish_purged(state: &AppState, space_id: Uuid, page_id: Uuid, viewers: Vec<String>) {
    let Some((space_key, tree_rev)) = space_row(state, space_id).await else {
        return;
    };
    publish(
        state,
        DocsEvent::Purged {
            space_id,
            space_key,
            page_id,
            tree_rev,
            viewers,
        },
    );
}

/// A `page` event (`meta`, `access`, `reaction`, `version`) without a content rev.
pub fn publish_page(state: &AppState, page_id: Uuid, space_id: Uuid, op: &'static str) {
    publish(
        state,
        DocsEvent::Page {
            page_id,
            space_id,
            op,
            content_rev: None,
        },
    );
}

/// A `space` event (`created`, `updated`, `deleted`, `restored`, `access`).
pub fn publish_space(state: &AppState, space_id: Uuid, space_key: &str, op: &'static str) {
    publish(
        state,
        DocsEvent::Space {
            space_id,
            space_key: space_key.to_owned(),
            op,
        },
    );
}

/// A `comment` event on `page_id`.
pub fn publish_comment(
    state: &AppState,
    page_id: Uuid,
    comment_id: Uuid,
    thread_id: Uuid,
    op: &'static str,
) {
    publish(
        state,
        DocsEvent::Comment {
            page_id,
            comment_id,
            thread_id,
            op,
        },
    );
}

/// The space of `page`, deleted or not: None for a page that is gone.
pub async fn space_of(state: &AppState, page: Uuid) -> Option<Uuid> {
    let found = async {
        let pool = state.db()?.pool();
        let space: Option<Uuid> =
            sqlx::query_scalar("SELECT space_id FROM omz.docs_pages WHERE id = $1")
                .bind(page)
                .fetch_optional(pool)
                .await?;
        Ok::<_, omz_core::Error>(space)
    };
    found.await.unwrap_or_else(|e| {
        tracing::debug!(%page, error = %e, "no event: the page's space is unreadable");
        None
    })
}

async fn space_row(state: &AppState, space: Uuid) -> Option<(String, i64)> {
    let found = async {
        let pool = state.db()?.pool();
        let row: Option<(String, i64)> =
            sqlx::query_as("SELECT key, tree_rev FROM omz.docs_spaces WHERE id = $1")
                .bind(space)
                .fetch_optional(pool)
                .await?;
        Ok::<_, omz_core::Error>(row)
    };
    found.await.unwrap_or_else(|e| {
        tracing::debug!(%space, error = %e, "no event: the space row is unreadable");
        None
    })
}
