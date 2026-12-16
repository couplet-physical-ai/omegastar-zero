//! Tasks in `mentions.search`: the kind `task`, which the engine finds with the caller's own key.
//! A hit is `@[<title>](task:<id>)`, shows the task's ref and opens `/tasks/<id>`, as the app opens a task mention.

use omz_core::{Actor, AppState};
use omz_mentions::hooks::{HookFuture, HookHit, HookQuery, SearchHook};

use crate::api::{self, READ};
use crate::model::Hit;

/// The hook [`crate::start`] registers.
#[derive(Debug)]
pub struct TaskMentions;

pub static MENTIONS: TaskMentions = TaskMentions;

impl SearchHook for TaskMentions {
    fn kind(&self) -> &'static str {
        "task"
    }

    fn module(&self) -> &'static str {
        crate::ID
    }

    fn permission(&self) -> &'static str {
        READ
    }

    fn readable_by(&self, actor: &Actor) -> bool {
        api::may_read(actor).is_ok()
    }

    /// The engine searches only for words, so an empty `q` finds nothing.
    fn search<'a>(
        &'a self,
        state: &'a AppState,
        actor: &'a Actor,
        query: &'a HookQuery,
    ) -> HookFuture<'a> {
        Box::pin(async move {
            if query.q.is_empty() {
                return Ok(Vec::new());
            }
            let wanted = u32::try_from(query.offset.saturating_add(query.take)).unwrap_or(u32::MAX);
            let found = api::find(state, actor, &query.q, wanted, None).await?;
            Ok(found.into_iter().skip(query.offset).map(hook_hit).collect())
        })
    }
}

fn hook_hit(hit: Hit) -> HookHit {
    HookHit {
        url: format!("/tasks/{}", hit.id),
        detail: hit.reference,
        label: hit.title,
        id: hit.id,
    }
}

#[cfg(test)]
mod tests {
    use omz_core::auth::setup_authenticator;
    use omz_core::{Actor, AppState, Config};
    use omz_mentions::hooks::{HookHit, HookQuery, SearchHook};
    use uuid::Uuid;

    use super::{MENTIONS, hook_hit};
    use crate::model::{Hit, Priority};

    fn user(roles: &[&str]) -> Actor {
        Actor::User {
            id: Uuid::from_u128(0xada),
            email: "ada@example.com".to_owned(),
            roles: roles.iter().map(|role| (*role).to_owned()).collect(),
        }
    }

    #[test]
    fn the_task_kind_is_for_whoever_may_read_tasks() {
        assert_eq!(
            (MENTIONS.kind(), MENTIONS.module(), MENTIONS.permission()),
            ("task", "tasks", "tasks:read")
        );
        for (roles, readable) in [
            (&["tasks:read"][..], true),
            (&["tasks:write"], true),
            (&["tasks:admin"], true),
            (&["people:read"], false),
            (&[], false),
        ] {
            assert_eq!(MENTIONS.readable_by(&user(roles)), readable, "{roles:?}");
        }
    }

    #[test]
    fn a_hit_is_the_task_by_id_with_its_ref() {
        let hit = Hit {
            id: "k7x".to_owned(),
            reference: "OPS-3".to_owned(),
            title: "Pour the slab".to_owned(),
            project_id: "p1".to_owned(),
            status: "to-do".to_owned(),
            priority: Priority::High,
        };
        assert_eq!(
            hook_hit(hit),
            HookHit {
                id: "k7x".to_owned(),
                label: "Pour the slab".to_owned(),
                detail: "OPS-3".to_owned(),
                url: "/tasks/k7x".to_owned(),
            }
        );
    }

    #[tokio::test]
    async fn no_words_ask_the_engine_nothing() {
        let state = AppState::new(Config::default(), vec![], setup_authenticator).unwrap();
        let query = HookQuery {
            q: String::new(),
            offset: 0,
            take: 21,
        };
        let found = MENTIONS
            .search(&state, &user(&["tasks:read"]), &query)
            .await
            .unwrap();
        assert_eq!(found, vec![]);
        let query = HookQuery {
            q: "slab".to_owned(),
            ..query
        };
        assert!(
            MENTIONS
                .search(&state, &user(&["tasks:read"]), &query)
                .await
                .is_err()
        );
    }
}
