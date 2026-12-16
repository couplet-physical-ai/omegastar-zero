//! The shape decisions of the v0.1 conversion that need no database: space keys, access levels, sibling order
//! keys, trash roots and the order pages are written in.

use std::collections::{HashMap, HashSet, VecDeque};

use omz_core::Result;
use uuid::Uuid;

use crate::caller::Level;
use crate::moves::position;

/// The longest team space key.
const KEY_MAX: usize = 16;

/// The v0.2 team key for v0.1 key `old`, outside `taken`.
/// It keeps the letters and digits of `old`, upper-cased, starts with a letter and has 2 to 16 characters.
/// A taken key gets a numeric suffix: `eng-docs` is `ENGDOCS`, then `ENGDOCS2`.
pub(crate) fn space_key(old: &str, taken: &HashSet<String>) -> String {
    let mut base: String = old
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if !base.starts_with(|c: char| c.is_ascii_uppercase()) {
        base.insert(0, 'S');
    }
    while base.len() < 2 {
        base.push('X');
    }
    base.truncate(KEY_MAX);
    if !taken.contains(&base) {
        return base;
    }
    (2_u32..=999_999)
        .map(|n| {
            let suffix = n.to_string();
            let mut key = base.clone();
            key.truncate(KEY_MAX - suffix.len());
            key.push_str(&suffix);
            key
        })
        .find(|key| !taken.contains(key))
        .unwrap_or(base)
}

/// The v0.2 level of a v0.1 member or group level: `read` views, anything else (`write`) edits.
pub(crate) fn level(v1: &str) -> Level {
    if v1 == "read" {
        Level::View
    } else {
        Level::Edit
    }
}

/// A v0.1 group key as a `role:` principal, or `None` when it cannot be one.
pub(crate) fn role_key(group: &str) -> Option<String> {
    let key = group.trim().to_lowercase();
    let ok = !key.is_empty() && key.len() <= 255 && !key.chars().any(char::is_whitespace);
    ok.then(|| format!("role:{key}"))
}

/// What the plan needs of one v0.1 page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Shape {
    pub(crate) id: Uuid,
    pub(crate) space_id: Uuid,
    pub(crate) parent_id: Option<Uuid>,
    pub(crate) position: i64,
    pub(crate) trashed: bool,
}

/// Where each page goes: its order key among its siblings and, when trashed, its trash root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Placed {
    pub(crate) parent_id: Option<Uuid>,
    pub(crate) position: String,
    pub(crate) trash_root: Option<Uuid>,
}

/// Places every page and orders them so that a parent always comes before its children.
/// Siblings keep their v0.1 order (position, then id). A trashed page's trash root is its topmost trashed
/// ancestor, itself when its parent is not trashed. A parent that is missing or in another space is dropped.
/// A page caught in a parent cycle moves to the top level.
pub(crate) fn place(pages: &[Shape]) -> Result<(Vec<Uuid>, HashMap<Uuid, Placed>)> {
    let by_id: HashMap<Uuid, &Shape> = pages.iter().map(|p| (p.id, p)).collect();
    let parent = |p: &Shape| {
        p.parent_id
            .and_then(|id| by_id.get(&id))
            .filter(|up| up.space_id == p.space_id)
            .map(|up| up.id)
    };
    let mut siblings: HashMap<(Uuid, Option<Uuid>), Vec<&Shape>> = HashMap::new();
    for p in pages {
        siblings.entry((p.space_id, parent(p))).or_default().push(p);
    }
    let mut placed = HashMap::with_capacity(pages.len());
    for group in siblings.values_mut() {
        group.sort_by_key(|p| (p.position, p.id));
        let keys = position::many_after(None, None, group.len())?;
        for (p, key) in group.iter().zip(keys) {
            placed.insert(
                p.id,
                Placed {
                    parent_id: parent(p),
                    position: key,
                    trash_root: None,
                },
            );
        }
    }
    let mut order = Vec::with_capacity(pages.len());
    let mut queue: VecDeque<(Uuid, Option<Uuid>)> = VecDeque::new();
    let mut tops: Vec<(Uuid, Option<Uuid>)> = siblings
        .keys()
        .filter(|(_, up)| up.is_none())
        .copied()
        .collect();
    tops.sort();
    queue.extend(tops);
    let mut seen = HashSet::new();
    loop {
        while let Some(at) = queue.pop_front() {
            for p in siblings.get(&at).into_iter().flatten() {
                if seen.insert(p.id) {
                    order.push(p.id);
                    queue.push_back((p.space_id, Some(p.id)));
                }
            }
        }
        let Some(cut) = pages
            .iter()
            .filter(|p| !seen.contains(&p.id))
            .min_by_key(|p| p.id)
        else {
            break;
        };
        if let Some(at) = placed.get_mut(&cut.id) {
            at.parent_id = None;
        }
        seen.insert(cut.id);
        order.push(cut.id);
        queue.push_back((cut.space_id, Some(cut.id)));
    }
    for id in &order {
        if !by_id.get(id).is_some_and(|p| p.trashed) {
            continue;
        }
        let up = placed.get(id).and_then(|p| p.parent_id);
        let root = up
            .filter(|up| by_id.get(up).is_some_and(|p| p.trashed))
            .and_then(|up| placed.get(&up))
            .and_then(|p| p.trash_root)
            .unwrap_or(*id);
        if let Some(at) = placed.get_mut(id) {
            at.trash_root = Some(root);
        }
    }
    Ok((order, placed))
}

/// `text` cut to at most `max` characters, `None` when nothing is left after trimming.
pub(crate) fn bounded(text: &str, max: usize) -> Option<String> {
    let text = text.trim();
    (!text.is_empty()).then(|| text.chars().take(max).collect())
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use uuid::Uuid;

    use super::{Shape, bounded, level, place, role_key, space_key};
    use crate::caller::Level;
    use crate::moves::position;

    fn taken(keys: &[&str]) -> HashSet<String> {
        keys.iter().map(|k| (*k).to_owned()).collect()
    }

    #[test]
    fn v1_keys_become_upper_case_team_keys_and_never_collide() {
        let none = HashSet::new();
        assert_eq!(space_key("eng-docs", &none), "ENGDOCS");
        assert_eq!(space_key("2024-plans", &none), "S2024PLANS");
        assert_eq!(space_key("a", &none), "AX");
        assert_eq!(space_key("-", &none), "SX");
        assert_eq!(space_key("", &none), "SX");
        assert_eq!(
            space_key("très-long-name-of-a-space", &none),
            "TRSLONGNAMEOFASP"
        );
        assert_eq!(space_key("eng-docs", &taken(&["ENGDOCS"])), "ENGDOCS2");
        assert_eq!(
            space_key("eng-docs", &taken(&["ENGDOCS", "ENGDOCS2"])),
            "ENGDOCS3"
        );
        let long = taken(&["ABCDEFGHIJKLMNOP", "ABCDEFGHIJKLMNO2"]);
        assert_eq!(space_key("abcdefghijklmnopq", &long), "ABCDEFGHIJKLMNO3");
        let mut full: HashSet<String> = (2..=9).map(|n| format!("ABCDEFGHIJKLMNO{n}")).collect();
        full.insert("ABCDEFGHIJKLMNOP".to_owned());
        assert_eq!(space_key("abcdefghijklmnop", &full), "ABCDEFGHIJKLMN10");
        for key in ["ENGDOCS", "S2024PLANS", "AX", "ABCDEFGHIJKLMN10"] {
            assert!(regex_ok(key), "{key}");
        }
    }

    fn regex_ok(key: &str) -> bool {
        let mut chars = key.chars();
        chars.next().is_some_and(|c| c.is_ascii_uppercase())
            && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
            && (2..=16).contains(&key.len())
    }

    #[test]
    fn read_views_and_write_edits() {
        assert_eq!(level("read"), Level::View);
        assert_eq!(level("write"), Level::Edit);
        assert_eq!(level("other"), Level::Edit);
    }

    #[test]
    fn group_keys_become_lower_case_roles() {
        assert_eq!(role_key(" Eng-Leads "), Some("role:eng-leads".to_owned()));
        assert_eq!(role_key("   "), None);
        assert_eq!(role_key("two words"), None);
        assert_eq!(
            role_key(&"x".repeat(255)),
            Some(format!("role:{}", "x".repeat(255)))
        );
        assert_eq!(role_key(&"x".repeat(256)), None);
    }

    #[test]
    fn text_is_trimmed_and_cut_by_characters() {
        assert_eq!(bounded("  ab  ", 5), Some("ab".to_owned()));
        assert_eq!(bounded("äöü", 2), Some("äö".to_owned()));
        assert_eq!(bounded("   ", 5), None);
        assert_eq!(bounded("abc", 3), Some("abc".to_owned()));
    }

    fn id(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }

    fn live(n: u128, space: u128, parent: Option<u128>, position: i64) -> Shape {
        Shape {
            id: id(n),
            space_id: id(space),
            parent_id: parent.map(id),
            position,
            trashed: false,
        }
    }

    fn binned(n: u128, space: u128, parent: Option<u128>, position: i64) -> Shape {
        Shape {
            trashed: true,
            ..live(n, space, parent, position)
        }
    }

    #[test]
    fn parents_come_first_and_siblings_keep_their_order() {
        let pages = [
            live(5, 100, Some(1), 2048),
            live(4, 100, Some(1), 1024),
            live(1, 100, None, 2048),
            live(2, 100, None, 1024),
            live(3, 100, None, 1024),
            live(6, 200, None, 0),
            live(7, 200, Some(4), 0),
            live(8, 100, Some(99), 9),
        ];
        let (order, placed) = place(&pages).unwrap();
        assert_eq!(
            order,
            [id(8), id(2), id(3), id(1), id(6), id(7), id(4), id(5)]
        );
        assert_eq!(placed[&id(8)].parent_id, None);
        assert_eq!(placed[&id(7)].parent_id, None);
        assert_eq!(placed[&id(5)].parent_id, Some(id(1)));
        let key = |n| placed[&id(n)].position.clone();
        assert!(
            key(8) < key(2) && key(2) < key(3) && key(3) < key(1),
            "{placed:?}"
        );
        assert!(key(4) < key(5));
        assert!(placed.values().all(|p| position::is_valid(&p.position)));
        assert!(placed.values().all(|p| p.trash_root.is_none()));
    }

    #[test]
    fn a_trashed_page_names_its_topmost_trashed_ancestor() {
        let pages = [
            live(1, 100, None, 1),
            binned(2, 100, Some(1), 1),
            binned(3, 100, Some(2), 1),
            binned(4, 100, Some(3), 1),
            binned(5, 100, Some(1), 2),
            live(6, 100, Some(4), 1),
            binned(7, 200, Some(4), 1),
        ];
        let (order, placed) = place(&pages).unwrap();
        assert_eq!(order.len(), 7);
        let root = |n| placed[&id(n)].trash_root;
        assert_eq!(root(1), None);
        assert_eq!(root(2), Some(id(2)));
        assert_eq!(root(3), Some(id(2)));
        assert_eq!(root(4), Some(id(2)));
        assert_eq!(root(5), Some(id(5)));
        assert_eq!(root(6), None);
        assert_eq!(root(7), Some(id(7)));
    }

    #[test]
    fn a_parent_cycle_is_cut_at_its_lowest_id() {
        let pages = [binned(1, 100, Some(2), 1), binned(2, 100, Some(1), 1)];
        let (order, placed) = place(&pages).unwrap();
        assert_eq!(order, [id(1), id(2)]);
        assert_eq!(placed[&id(1)].parent_id, None);
        assert_eq!(placed[&id(2)].parent_id, Some(id(1)));
        assert_eq!(placed[&id(1)].trash_root, Some(id(1)));
        assert_eq!(placed[&id(2)].trash_root, Some(id(1)));
    }
}
