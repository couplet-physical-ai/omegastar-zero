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

use crate::caller::Level;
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
    /// Your level on a page or space you were told about changed (`null` = lost).
    Access {
        page_id: Option<Uuid>,
        space_id: Option<Uuid>,
        my_level: Option<Level>,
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
    /// A page deleted forever: the streams told about it; `viewers` are the keys that could view it inside the purge.
    Gone {
        page: Uuid,
        space: Uuid,
        viewers: Arc<[String]>,
    },
}

impl Target {
    /// A `page` frame's audience once its page's current space `at` is known.
    #[must_use]
    pub fn resolved(self, at: Option<Uuid>) -> Self {
        match self {
            Self::PageNow(page) => Self::Names {
                page: Some(page),
                space: at,
            },
            target @ (Self::Names { .. } | Self::Person(_) | Self::Gone { .. }) => target,
        }
    }
}

/// A page or a space a stream may be told about, and later get an `access` frame for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Item {
    Page(Uuid),
    Space(Uuid),
}

impl Item {
    pub fn id(self) -> Uuid {
        match self {
            Self::Page(id) | Self::Space(id) => id,
        }
    }

    /// The `access` frame for this item at `level` (`None` = lost): it never names anything else.
    pub fn access(self, level: Option<i16>) -> Wire {
        let my_level = level.and_then(Level::from_rank);
        match self {
            Self::Page(id) => Wire::Access {
                page_id: Some(id),
                space_id: None,
                my_level,
            },
            Self::Space(id) => Wire::Access {
                page_id: None,
                space_id: Some(id),
                my_level,
            },
        }
    }
}

/// The space every stream re-checks its told pages and the space itself in, after an access change or a move.
pub fn rechecks(event: &DocsEvent) -> Option<Uuid> {
    match event {
        DocsEvent::Tree {
            space_id,
            op: "access" | "moved",
            ..
        }
        | DocsEvent::Space {
            space_id,
            op: "access",
            ..
        } => Some(*space_id),
        DocsEvent::Tree { .. }
        | DocsEvent::Space { .. }
        | DocsEvent::Page { .. }
        | DocsEvent::Comment { .. }
        | DocsEvent::Notification { .. }
        | DocsEvent::Purged { .. } => None,
    }
}

fn gone_unseen(page: Uuid, space: Uuid) -> Target {
    Target::Gone {
        page,
        space,
        viewers: Arc::from(Vec::new()),
    }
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

/// The event's audience and its wire object. A `deleted` frame without a record of who could view the page gives
/// every stream told about it one bare `access` null (fail closed).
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
                Some(page) if op == "deleted" => gone_unseen(page, space_id),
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
                gone_unseen(page_id, space_id)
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
            Target::Gone {
                page: page_id,
                space: space_id,
                viewers: viewers.into(),
            },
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

/// One subscriber as the query sees it: whose stream, and the principal keys it was last resolved with.
#[derive(Debug, Clone)]
pub struct Reader {
    pub person: Uuid,
    pub keys: Arc<[String]>,
}

/// One reader's level now on the page and on the space a frame names.
/// `None` means it cannot see it.
/// A space at 0 is seen only through its pages, or holds the named page.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Seen {
    pub page: Option<i16>,
    pub space: Option<i16>,
}

/// Each reader's levels on a frame's page and space (keyed by reader index; absent = sees neither), and that space:
/// `space`, else the page's current one.
pub type Levels = (HashMap<usize, Seen>, Option<Uuid>);

type LevelRow = (i32, Option<i16>, Option<i16>, Option<Uuid>);

#[derive(Default)]
struct Probe {
    key_reader: Vec<i32>,
    keys: Vec<String>,
    people: Vec<Uuid>,
}

fn probe(readers: &[Reader]) -> Probe {
    let mut p = Probe::default();
    for (i, reader) in readers.iter().enumerate() {
        let n = i32::try_from(i).unwrap_or(i32::MAX);
        p.key_reader.extend(iter::repeat_n(n, reader.keys.len()));
        p.keys.extend(reader.keys.iter().cloned());
        p.people.push(reader.person);
    }
    p
}

/// Each reader's levels now on the page and the space a frame names, in one round trip; inactive people see nothing.
/// The page: a grant on its access list, or space admin. The space: a grant on it, or a visible page in it.
pub async fn levels(
    conn: &mut PgConnection,
    readers: &[Reader],
    page: Option<Uuid>,
    space: Option<Uuid>,
) -> Result<Levels> {
    let p = probe(readers);
    let rows: Vec<LevelRow> = sqlx::query_as(
        "WITH who AS (SELECT (w.n - 1)::int4 AS r, w.person FROM unnest($3::uuid[]) WITH ORDINALITY AS w(person, n) \
                      JOIN omz.people pe ON pe.id = w.person WHERE pe.active), \
              k AS (SELECT k.r, k.key, who.person FROM unnest($1::int4[], $2::text[]) AS k(r, key) \
                    JOIN who ON who.r = k.r), \
              sp AS (SELECT coalesce($5, (SELECT space_id FROM omz.docs_pages WHERE id = $4)) AS id), \
              pl AS (SELECT k.r, max(g.level)::int2 AS level, bool_or(p.space_id = (SELECT id FROM sp)) AS here \
                     FROM omz.docs_pages p \
                     JOIN omz.docs_spaces s ON s.id = p.space_id AND s.deleted_at IS NULL \
                     JOIN k ON true \
                     JOIN omz.docs_acl_grants g ON g.principal = k.key \
                                               AND (g.acl_id = p.acl_id OR (g.acl_id = s.acl_id AND g.level = 4)) \
                     WHERE p.id = $4 AND (s.shared OR s.owner_id = k.person) \
                     GROUP BY k.r), \
              sl AS (SELECT k.r, coalesce(max(g.level) FILTER (WHERE g.acl_id = s.acl_id), 0)::int2 AS level \
                     FROM omz.docs_spaces s \
                     JOIN k ON true \
                     JOIN omz.docs_acl_grants g ON g.principal = k.key \
                     WHERE s.id = (SELECT id FROM sp) AND (s.shared OR s.owner_id = k.person) \
                       AND (g.acl_id = s.acl_id OR EXISTS (SELECT 1 FROM omz.docs_pages vp \
                            WHERE vp.acl_id = g.acl_id AND vp.space_id = s.id AND vp.deleted_at IS NULL)) \
                     GROUP BY k.r) \
         SELECT coalesce(pl.r, sl.r), pl.level, coalesce(sl.level, CASE WHEN pl.here THEN 0::int2 END), \
                (SELECT id FROM sp) \
         FROM pl FULL JOIN sl ON sl.r = pl.r",
    )
    .bind(&p.key_reader)
    .bind(&p.keys)
    .bind(&p.people)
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

/// The told ids (reader, id) in `space`, its pages or the space itself, that their reader cannot see now.
pub async fn hidden(
    conn: &mut PgConnection,
    readers: &[Reader],
    told: &[(i32, Uuid)],
    space: Uuid,
) -> Result<Vec<(usize, Item)>> {
    let p = probe(readers);
    let (who, ids): (Vec<i32>, Vec<Uuid>) = told.iter().copied().unzip();
    let rows: Vec<(i32, Uuid, bool)> = sqlx::query_as(
        "WITH k AS (SELECT * FROM unnest($1::int4[], $2::text[]) AS k(r, key) \
                    WHERE k.r IN (SELECT (w.n - 1)::int4 FROM unnest($3::uuid[]) WITH ORDINALITY AS w(person, n) \
                                  JOIN omz.people pe ON pe.id = w.person WHERE pe.active)), \
              t AS (SELECT * FROM unnest($4::int4[], $5::uuid[]) AS t(r, id)) \
         SELECT t.r, t.id, (p.id IS NULL) \
         FROM t \
         JOIN omz.docs_spaces s ON s.id = $6 \
         LEFT JOIN omz.docs_pages p ON p.id = t.id AND p.space_id = s.id \
         WHERE (p.id IS NOT NULL OR t.id = s.id) \
           AND (NOT coalesce(s.shared OR s.owner_id = ($3::uuid[])[t.r + 1], false) OR NOT EXISTS ( \
             SELECT 1 FROM k JOIN omz.docs_acl_grants g ON g.principal = k.key \
             WHERE k.r = t.r \
               AND CASE WHEN p.id IS NULL \
                        THEN g.acl_id = s.acl_id \
                             OR EXISTS (SELECT 1 FROM omz.docs_pages vp \
                                        WHERE vp.acl_id = g.acl_id AND vp.space_id = s.id \
                                          AND vp.deleted_at IS NULL) \
                        ELSE s.deleted_at IS NULL \
                             AND (g.acl_id = p.acl_id OR (g.acl_id = s.acl_id AND g.level = 4)) \
                   END))",
    )
    .bind(&p.key_reader)
    .bind(&p.keys)
    .bind(&p.people)
    .bind(&who)
    .bind(&ids)
    .bind(space)
    .fetch_all(conn)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(r, id, is_space)| {
            let item = if is_space {
                Item::Space(id)
            } else {
                Item::Page(id)
            };
            Some((usize::try_from(r).ok()?, item))
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::{Item, Target, Wire, rechecks, wire};
    use crate::events::DocsEvent;

    const PAGE: Uuid = Uuid::from_u128(1);
    const SPACE: Uuid = Uuid::from_u128(2);
    const ANA: Uuid = Uuid::from_u128(3);

    fn gone(viewers: &[&str]) -> Target {
        Target::Gone {
            page: PAGE,
            space: SPACE,
            viewers: viewers
                .iter()
                .map(|key| (*key).to_owned())
                .collect::<Vec<_>>()
                .into(),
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
        assert_eq!(wire(tree("deleted", Some(PAGE))).0, gone(&[]));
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
        assert_eq!(wire(page("deleted")).0, gone(&[]));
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
        assert_eq!(target, gone(&["person:x"]));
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
    fn access_frames_name_one_item_and_moves_recheck_their_space() {
        let lost = serde_json::to_value(Item::Page(PAGE).access(None)).unwrap();
        assert_eq!(
            lost,
            serde_json::json!({"type":"access","page_id":PAGE,"space_id":null,"my_level":null})
        );
        let admin = serde_json::to_value(Item::Space(SPACE).access(Some(4))).unwrap();
        assert_eq!(
            admin,
            serde_json::json!({"type":"access","page_id":null,"space_id":SPACE,"my_level":"admin"})
        );
        assert_eq!(
            Item::Space(SPACE).access(Some(0)),
            Item::Space(SPACE).access(None)
        );
        let tree = |op| DocsEvent::Tree {
            space_id: SPACE,
            space_key: "ENG".to_owned(),
            page_id: Some(PAGE),
            op,
            tree_rev: 1,
        };
        assert_eq!(rechecks(&tree("moved")), Some(SPACE));
        assert_eq!(rechecks(&tree("access")), Some(SPACE));
        assert_eq!(rechecks(&tree("renamed")), None);
        let space = |op| DocsEvent::Space {
            space_id: SPACE,
            space_key: "ENG".to_owned(),
            op,
        };
        assert_eq!(rechecks(&space("access")), Some(SPACE));
        assert_eq!(rechecks(&space("updated")), None);
        assert_eq!(
            Target::PageNow(PAGE).resolved(Some(SPACE)),
            Target::Names {
                page: Some(PAGE),
                space: Some(SPACE)
            }
        );
        assert_eq!(
            Target::Person(ANA).resolved(Some(SPACE)),
            Target::Person(ANA)
        );
    }
}
