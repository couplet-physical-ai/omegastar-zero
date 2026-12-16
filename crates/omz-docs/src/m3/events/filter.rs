//! What a `docs` frame says and who may hear it: the wire objects (never `DocsEvent` itself) and one visibility
//! query per event over every subscriber's principal keys.

use std::collections::HashMap;
use std::iter;
use std::sync::Arc;

use omz_core::Result;
use serde::Serialize;
use sqlx::PgConnection;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::events::DocsEvent;

/// One `docs` frame's data; a notification never names its person.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Wire {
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
        notification_id: Option<Uuid>,
        unread_count: i64,
    },
    Space {
        space_id: Uuid,
        space_key: String,
        op: &'static str,
    },
}

/// Who may hear an event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// Readers who see the page and the space a frame names (each when named), now.
    Names {
        page: Option<Uuid>,
        space: Option<Uuid>,
    },
    /// A `page` frame: its space is the page's own when the frame is sent.
    PageNow(Uuid),
    Person(Uuid),
    /// A page deleted forever: readers holding one of the keys that could view it. No keys reach nobody.
    Gone(Arc<[String]>),
}

impl Wire {
    /// A `page` frame names its page's space when it is sent.
    #[must_use]
    pub fn at(self, at: Option<Uuid>) -> Self {
        match (self, at) {
            (
                Self::Page {
                    page_id,
                    op,
                    content_rev,
                    ..
                },
                Some(space_id),
            ) => Self::Page {
                page_id,
                space_id,
                op,
                content_rev,
            },
            (wire, _) => wire,
        }
    }
}

/// The event's audience and its wire object. A `deleted` frame without a record of who could view the page reaches
/// nobody (fail closed).
#[expect(
    clippy::too_many_lines,
    reason = "One arm per event kind; the whole mapping reads in one place."
)]
pub fn wire(event: DocsEvent) -> (Target, Wire) {
    match event {
        DocsEvent::Tree {
            space_id,
            space_key,
            page_id,
            op,
            tree_rev,
        } => {
            let target = match page_id {
                Some(_) if op == "deleted" => Target::Gone(Arc::from(Vec::new())),
                page => Target::Names {
                    page,
                    space: Some(space_id),
                },
            };
            let wire = Wire::Tree {
                space_id,
                space_key,
                page_id,
                op,
                tree_rev,
            };
            (target, wire)
        }
        DocsEvent::Page {
            page_id,
            space_id,
            op,
            content_rev,
        } => {
            let target = if op == "deleted" {
                Target::Gone(Arc::from(Vec::new()))
            } else {
                Target::PageNow(page_id)
            };
            let wire = Wire::Page {
                page_id,
                space_id,
                op,
                content_rev,
            };
            (target, wire)
        }
        DocsEvent::Comment {
            page_id,
            comment_id,
            thread_id,
            op,
        } => (
            Target::Names {
                page: Some(page_id),
                space: None,
            },
            Wire::Comment {
                page_id,
                comment_id,
                thread_id,
                op,
            },
        ),
        DocsEvent::Notification {
            person_id,
            notification_id,
            unread_count,
        } => (
            Target::Person(person_id),
            Wire::Notification {
                notification_id,
                unread_count,
            },
        ),
        DocsEvent::Space {
            space_id,
            space_key,
            op,
        } => (
            Target::Names {
                page: None,
                space: Some(space_id),
            },
            Wire::Space {
                space_id,
                space_key,
                op,
            },
        ),
        DocsEvent::Purged {
            space_id,
            space_key,
            page_id,
            tree_rev,
            viewers,
        } => (
            Target::Gone(viewers.into()),
            Wire::Tree {
                space_id,
                space_key,
                page_id: Some(page_id),
                op: "deleted",
                tree_rev,
            },
        ),
    }
}

/// One subscriber as the query sees it: whose stream, and the principal keys it was resolved with.
#[derive(Debug, Clone)]
pub struct Reader {
    pub person: Uuid,
    pub keys: Arc<[String]>,
}

/// One reader's view of a frame's page and space: whether it sees each.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Seen {
    pub page: bool,
    pub space: bool,
}

/// Each reader's view of the page and the space a frame names, keyed by reader index.
/// A reader who sees neither is absent.
/// Also answers that space: `space`, else the page's current one.
/// One round trip; inactive people see nothing.
pub async fn levels(
    conn: &mut PgConnection,
    readers: &[Reader],
    page: Option<Uuid>,
    space: Option<Uuid>,
) -> Result<(HashMap<usize, Seen>, Option<Uuid>)> {
    let mut key_reader = Vec::new();
    let mut keys = Vec::new();
    let mut people = Vec::new();
    for (i, reader) in readers.iter().enumerate() {
        let n = i32::try_from(i).unwrap_or(i32::MAX);
        key_reader.extend(iter::repeat_n(n, reader.keys.len()));
        keys.extend(reader.keys.iter().cloned());
        people.push(reader.person);
    }
    let rows: Vec<(i32, bool, bool, Option<Uuid>)> = sqlx::query_as(
        "WITH who AS (SELECT (w.n - 1)::int4 AS r, w.person FROM unnest($3::uuid[]) WITH ORDINALITY AS w(person, n) \
                      JOIN omz.people pe ON pe.id = w.person WHERE pe.active), \
              k AS (SELECT k.r, k.key, who.person FROM unnest($1::int4[], $2::text[]) AS k(r, key) \
                    JOIN who ON who.r = k.r), \
              sp AS (SELECT coalesce($5, (SELECT space_id FROM omz.docs_pages WHERE id = $4)) AS id), \
              pl AS (SELECT DISTINCT k.r FROM omz.docs_pages p \
                     JOIN omz.docs_spaces s ON s.id = p.space_id AND s.deleted_at IS NULL \
                     JOIN k ON true \
                     JOIN omz.docs_acl_grants g ON g.principal = k.key \
                                               AND (g.acl_id = p.acl_id OR (g.acl_id = s.acl_id AND g.level = 4)) \
                     WHERE p.id = $4 AND (s.shared OR s.owner_id = k.person)), \
              sl AS (SELECT DISTINCT k.r FROM omz.docs_spaces s \
                     JOIN k ON true \
                     JOIN omz.docs_acl_grants g ON g.principal = k.key \
                     WHERE s.id = (SELECT id FROM sp) AND (s.shared OR s.owner_id = k.person) \
                       AND (g.acl_id = s.acl_id OR EXISTS (SELECT 1 FROM omz.docs_pages vp \
                            WHERE vp.acl_id = g.acl_id AND vp.space_id = s.id AND vp.deleted_at IS NULL))) \
         SELECT coalesce(pl.r, sl.r), pl.r IS NOT NULL, sl.r IS NOT NULL, (SELECT id FROM sp) \
         FROM pl FULL JOIN sl ON sl.r = pl.r",
    )
    .bind(&key_reader)
    .bind(&keys)
    .bind(&people)
    .bind(page)
    .bind(space)
    .fetch_all(conn)
    .await?;
    let at = match space {
        Some(space) => Some(space),
        None => rows.iter().find_map(|row| row.3),
    };
    let seen = rows
        .into_iter()
        .filter_map(|(r, page, space, _)| Some((usize::try_from(r).ok()?, Seen { page, space })))
        .collect();
    Ok((seen, at))
}

/// Whether a reader who sees `seen` hears a frame aimed at `target` (already resolved: never `PageNow`).
pub fn hears(target: &Target, reader: &Reader, seen: Seen) -> bool {
    match target {
        Target::Names { page, space } => {
            (page.is_none() || seen.page) && (space.is_none() || seen.space)
        }
        Target::PageNow(_) => seen.page && seen.space,
        Target::Person(person) => reader.person == *person,
        Target::Gone(viewers) => reader.keys.iter().any(|key| viewers.contains(key)),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use uuid::Uuid;

    use super::{Reader, Seen, Target, Wire, hears, wire};
    use crate::events::DocsEvent;

    const PAGE: Uuid = Uuid::from_u128(1);
    const SPACE: Uuid = Uuid::from_u128(2);
    const ANA: Uuid = Uuid::from_u128(3);

    fn reader(keys: &[&str]) -> Reader {
        Reader {
            person: ANA,
            keys: keys.iter().map(|key| (*key).to_owned()).collect(),
        }
    }

    #[test]
    #[expect(
        clippy::too_many_lines,
        reason = "Every event kind is checked against its audience in one table."
    )]
    fn audiences_follow_the_event() {
        let tree = |op, page_id| DocsEvent::Tree {
            space_id: SPACE,
            space_key: "ENG".to_owned(),
            page_id,
            op,
            tree_rev: 3,
        };
        assert_eq!(
            wire(tree("created", Some(PAGE))).0,
            Target::Names {
                page: Some(PAGE),
                space: Some(SPACE)
            }
        );
        assert_eq!(
            wire(tree("deleted", Some(PAGE))).0,
            Target::Gone(Arc::from(Vec::new()))
        );
        assert_eq!(
            wire(tree("deleted", None)).0,
            Target::Names {
                page: None,
                space: Some(SPACE)
            }
        );
        let page = |op| DocsEvent::Page {
            page_id: PAGE,
            space_id: SPACE,
            op,
            content_rev: Some(4),
        };
        assert_eq!(wire(page("updated")).0, Target::PageNow(PAGE));
        assert_eq!(wire(page("deleted")).0, Target::Gone(Arc::from(Vec::new())));
        let comment = DocsEvent::Comment {
            page_id: PAGE,
            comment_id: SPACE,
            thread_id: SPACE,
            op: "created",
        };
        assert_eq!(
            wire(comment).0,
            Target::Names {
                page: Some(PAGE),
                space: None
            }
        );
        let note = DocsEvent::Notification {
            person_id: ANA,
            notification_id: None,
            unread_count: 2,
        };
        let (target, sent) = wire(note);
        assert_eq!(target, Target::Person(ANA));
        assert_eq!(
            serde_json::to_value(sent).unwrap(),
            serde_json::json!({"type":"notification","notification_id":null,"unread_count":2})
        );
        let space = DocsEvent::Space {
            space_id: SPACE,
            space_key: "ENG".to_owned(),
            op: "updated",
        };
        assert_eq!(
            wire(space).0,
            Target::Names {
                page: None,
                space: Some(SPACE)
            }
        );
        let purged = DocsEvent::Purged {
            space_id: SPACE,
            space_key: "ENG".to_owned(),
            page_id: PAGE,
            tree_rev: 9,
            viewers: vec!["person:x".to_owned()],
        };
        let (target, sent) = wire(purged);
        assert_eq!(target, Target::Gone(Arc::from(vec!["person:x".to_owned()])));
        assert_eq!(
            sent,
            Wire::Tree {
                space_id: SPACE,
                space_key: "ENG".to_owned(),
                page_id: Some(PAGE),
                op: "deleted",
                tree_rev: 9
            }
        );
    }

    #[test]
    fn page_frames_name_the_space_they_are_in_when_sent() {
        let sent = Wire::Page {
            page_id: PAGE,
            space_id: SPACE,
            op: "moved",
            content_rev: None,
        };
        let moved = Uuid::from_u128(9);
        assert_eq!(
            sent.clone().at(Some(moved)),
            Wire::Page {
                page_id: PAGE,
                space_id: moved,
                op: "moved",
                content_rev: None
            }
        );
        assert_eq!(sent.clone().at(None), sent);
        let space = Wire::Space {
            space_id: SPACE,
            space_key: "ENG".to_owned(),
            op: "updated",
        };
        assert_eq!(space.clone().at(Some(moved)), space);
    }

    #[test]
    #[expect(
        clippy::cognitive_complexity,
        reason = "A flat table of audience cases."
    )]
    fn readers_hear_only_what_they_see() {
        let both = Seen {
            page: true,
            space: true,
        };
        let page_only = Seen {
            page: true,
            space: false,
        };
        let space_only = Seen {
            page: false,
            space: true,
        };
        let ana = reader(&["person:a"]);
        let names = |page, space| Target::Names { page, space };
        assert!(hears(&names(Some(PAGE), Some(SPACE)), &ana, both));
        assert!(!hears(&names(Some(PAGE), Some(SPACE)), &ana, page_only));
        assert!(!hears(&names(Some(PAGE), Some(SPACE)), &ana, space_only));
        assert!(hears(&names(Some(PAGE), None), &ana, page_only));
        assert!(!hears(&names(Some(PAGE), None), &ana, space_only));
        assert!(hears(&names(None, Some(SPACE)), &ana, space_only));
        assert!(!hears(&names(None, Some(SPACE)), &ana, page_only));
        assert!(hears(&Target::PageNow(PAGE), &ana, both));
        assert!(!hears(&Target::PageNow(PAGE), &ana, page_only));
        assert!(!hears(&Target::PageNow(PAGE), &ana, space_only));
        assert!(hears(&Target::Person(ANA), &ana, Seen::default()));
        assert!(!hears(&Target::Person(PAGE), &ana, both));
        let viewers: Arc<[String]> = Arc::from(vec!["group:x".to_owned(), "person:a".to_owned()]);
        assert!(hears(
            &Target::Gone(Arc::clone(&viewers)),
            &ana,
            Seen::default()
        ));
        assert!(!hears(&Target::Gone(viewers), &reader(&["person:b"]), both));
        assert!(!hears(&Target::Gone(Arc::from(Vec::new())), &ana, both));
    }
}
