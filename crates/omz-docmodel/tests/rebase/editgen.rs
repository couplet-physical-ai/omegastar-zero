// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Random edit sets for the two sides of a rebase. Each side records what it touched: subtrees it deleted or
//! moved (`del`), blocks whose own content it changed (`own`) and the blocks its inserts are anchored to.
#![allow(dead_code, reason = "shared by several test crates; each uses a part")]
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::cast_possible_truncation,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::cast_possible_wrap,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::cast_sign_loss,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::many_single_char_names,
    reason = "short names in generated test cases"
)]
#![expect(
    clippy::option_option,
    reason = "test generators model absent, null and set attributes"
)]
#![expect(clippy::unused_self, reason = "generator methods keep one call shape")]
use super::edits::{Op, new_child};
use super::inventory::{Block, Inventory};
use crate::docgen::Rng;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Default, Clone)]
pub(crate) struct Touch {
    pub del: HashSet<String>,
    pub own: HashSet<String>,
    pub anchor: HashSet<String>,
}

impl Touch {
    pub(crate) fn any(&self, ids: &[String]) -> bool {
        ids.iter()
            .any(|i| self.del.contains(i) || self.own.contains(i) || self.anchor.contains(i))
    }
}

pub(crate) struct Side {
    pub ops: Vec<Op>,
    pub touch: Touch,
    pub name: &'static str,
    next: usize,
}

impl Side {
    /// `o`'s touches minus `ids`: the second edit of an overlapping pair checks everything but its own target.
    pub(crate) fn without(o: &Side, ids: &[String]) -> Side {
        let mut s = Side::new(o.name);
        s.touch = o.touch.clone();
        for i in ids {
            s.touch.del.remove(i);
            s.touch.own.remove(i);
        }
        s
    }

    pub(crate) fn new(name: &'static str) -> Side {
        Side {
            ops: Vec::new(),
            touch: Touch::default(),
            name,
            next: 0,
        }
    }

    pub(crate) fn touch_any(&self, ids: &[String]) -> bool {
        self.touch.any(ids)
    }

    fn fresh(&mut self) -> String {
        self.next += 1;
        format!("{}new{:04}", self.name, self.next)
    }
}

pub(crate) struct Gen {
    pub inv: Inventory,
    pub r: Rng,
    /// Base children removed (deleted or moved away) per parent key, by either side.
    removed: HashMap<String, usize>,
}

impl Gen {
    pub(crate) fn new(inv: Inventory, seed: u64) -> Gen {
        Gen {
            inv,
            r: Rng::new(seed),
            removed: HashMap::default(),
        }
    }

    /// Up to `n` random edits for `s` that keep clear of everything `o` touched.
    pub(crate) fn side(&mut self, s: &mut Side, o: &Side, n: usize) {
        for _ in 0..n * 4 {
            if s.ops.len() >= n {
                return;
            }
            let k = self.r.below(5);
            let Some(b) = (if k == 3 {
                self.pick_parent()
            } else {
                self.pick_block()
            }) else {
                return;
            };
            let _ = match k {
                0 => self.text(s, o, &b),
                1 => self.attr(s, o, &b, 1),
                2 => self.delete(s, o, &b),
                3 => self.insert(s, o, &b),
                _ => self.relocate(s, o, &b),
            };
        }
    }

    fn pick_block(&mut self) -> Option<Block> {
        (!self.inv.blocks.is_empty())
            .then(|| self.inv.blocks[self.r.below(self.inv.blocks.len())].clone())
    }

    fn pick_parent(&mut self) -> Option<Block> {
        let ps = &self.inv.parents;
        (!ps.is_empty()).then(|| ps[self.r.below(ps.len())].clone())
    }

    pub(crate) fn text(&mut self, s: &mut Side, o: &Side, b: &Block) -> Option<()> {
        let editable =
            super::inventory::TEXT.contains(&b.kind.as_str()) || b.kind == "table" && b.has_para;
        let free = !o.touch.del.contains(&b.id)
            && !o.touch.own.contains(&b.id)
            && !s.touch.del.contains(&b.id);
        (editable && free && !s.touch.own.contains(&b.id)).then_some(())?;
        let text = format!("{} edit {}", s.name, self.r.below(1000));
        s.ops.push(Op::Text {
            id: b.id.clone(),
            text,
        });
        s.touch.own.insert(b.id.clone());
        s.touch.own.extend(b.inner.iter().cloned());
        Some(())
    }

    /// `turn` picks the new value (two sides with different turns never set the same one).
    pub(crate) fn attr(&mut self, s: &mut Side, o: &Side, b: &Block, turn: i64) -> Option<()> {
        let free = !o.touch.del.contains(&b.id)
            && !o.touch.own.contains(&b.id)
            && !s.touch.del.contains(&b.id);
        (free && !s.touch.own.contains(&b.id)).then_some(())?;
        let (key, value) = next_attr(b, turn)?;
        s.ops.push(Op::Attr {
            id: b.id.clone(),
            key: key.into(),
            value,
        });
        s.touch.own.insert(b.id.clone());
        Some(())
    }

    fn removable(&mut self, s: &Side, o: &Side, b: &Block) -> Option<()> {
        let left = b
            .siblings
            .saturating_sub(*self.removed.get(&b.parent_key()).unwrap_or(&0));
        (b.removable && left > 1 && !o.touch.any(&b.subtree) && !s.touch.any(&b.subtree))
            .then_some(())
    }

    pub(crate) fn delete(&mut self, s: &mut Side, o: &Side, b: &Block) -> Option<()> {
        self.removable(s, o, b)?;
        *self.removed.entry(b.parent_key()).or_default() += 1;
        s.ops.push(Op::Delete { id: b.id.clone() });
        s.touch.del.extend(b.subtree.iter().cloned());
        Some(())
    }

    /// A stable anchor in `parent` (a child neither side removes), or its start when that may hold a paragraph.
    fn anchor(&mut self, s: &Side, o: &Side, parent: &Block) -> Option<Option<String>> {
        let ok = |id: &String| !s.touch.del.contains(id) && !o.touch.del.contains(id);
        let kids: Vec<&String> = parent.kids.iter().filter(|k| ok(k)).collect();
        if !parent.is_item && (kids.is_empty() || self.r.chance(25)) {
            return ok(&parent.id).then_some(None);
        }
        let k = kids.get(self.r.below(kids.len().max(1)))?;
        Some(Some((*k).clone()))
    }

    pub(crate) fn insert(&mut self, s: &mut Side, o: &Side, parent: &Block) -> Option<()> {
        (parent.holds_flow || parent.list_item.is_some()).then_some(())?;
        let after = self.anchor(s, o, parent)?;
        let id = s.fresh();
        let node = new_child(&parent.kind, &id, &format!("{} insert", s.name));
        s.touch
            .anchor
            .insert(after.clone().unwrap_or_else(|| parent.id.clone()));
        s.ops.push(Op::Insert {
            parent: parent.key(),
            after,
            node,
        });
        Some(())
    }

    /// Moves `b` (a flow block) into another flow parent, never into itself.
    pub(crate) fn relocate(&mut self, s: &mut Side, o: &Side, b: &Block) -> Option<()> {
        (b.flow).then_some(())?;
        let targets: Vec<&Block> = self
            .inv
            .parents
            .iter()
            .filter(|p| p.holds_flow && p.key() != b.parent && !b.subtree.contains(&p.id))
            .filter(|p| b.kind != "columns" || p.id.is_empty())
            .collect();
        let p = (*targets.get(self.r.below(targets.len().max(1)))?).clone();
        self.removable(s, o, b)?;
        let after = self.anchor(s, o, &p)?;
        *self.removed.entry(b.parent_key()).or_default() += 1;
        s.touch
            .anchor
            .insert(after.clone().unwrap_or_else(|| p.id.clone()));
        s.touch.del.extend(b.subtree.iter().cloned());
        s.ops.push(Op::Move {
            id: b.id.clone(),
            parent: p.key(),
            after,
        });
        Some(())
    }
}

/// A different value for one of `b`'s attrs, by `turn`.
fn next_attr(b: &Block, turn: i64) -> Option<(&'static str, Value)> {
    let a = &b.attrs;
    let int = |k: &str| a.get(k).and_then(Value::as_i64).unwrap_or(0);
    let pick = |vals: &[&str], k: &str| {
        let i = vals
            .iter()
            .position(|v| a.get(k).and_then(Value::as_str) == Some(*v))
            .unwrap_or(0) as i64;
        json!(vals[((i + turn) as usize) % vals.len()])
    };
    Some(match b.kind.as_str() {
        "heading" => ("level", json!((int("level") - 1 + turn) % 6 + 1)),
        "taskItem" => (
            "checked",
            json!(!a.get("checked").and_then(Value::as_bool).unwrap_or(false)),
        ),
        "panel" => (
            "kind",
            pick(
                &["info", "note", "tip", "warning", "error", "success"],
                "kind",
            ),
        ),
        "orderedList" => ("start", json!(int("start") + turn)),
        "decisionItem" => ("state", pick(&["decided", "undecided"], "state")),
        "codeBlock" => ("language", json!(format!("lang{turn}"))),
        "image" => ("alt", json!(format!("alt {turn}"))),
        _ => return None,
    })
}
