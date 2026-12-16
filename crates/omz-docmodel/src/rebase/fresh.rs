// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! A block the agent added never takes an id current gained since the base (another writer's new block, or a
//! deterministic id from an earlier write-back): such ids in `mine` are re-issued before anything is compared.
use super::tree::Tree;
use crate::ids::new_block_id;
use crate::model::{Doc, Node};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::HashSet;
use std::iter;

pub(super) fn fresh_ids<'d>(b: &Tree<'_>, mine: &'d Doc, c: &Tree<'_>) -> Cow<'d, Doc> {
    let mut all = HashSet::new();
    let mut clash = HashSet::new();
    collect(
        mine.root(),
        &mut all,
        &mut |id| !b.has(id) && c.has(id),
        &mut clash,
    );
    if clash.is_empty() {
        return Cow::Borrowed(mine);
    }
    let mut root = mine.root().clone();
    let mut taken = |id: &str| all.contains(id) || b.has(id) || c.has(id);
    rename(&mut root, &clash, &mut taken);
    Cow::Owned(Doc(root))
}

fn collect<'n>(
    n: &'n Node,
    all: &mut HashSet<&'n str>,
    bad: &mut impl FnMut(&str) -> bool,
    clash: &mut HashSet<&'n str>,
) {
    if let Some(id) = n.block_id() {
        all.insert(id);
        if bad(id) {
            clash.insert(id);
        }
    }
    n.content.iter().for_each(|k| collect(k, all, bad, clash));
}

fn rename(n: &mut Node, clash: &HashSet<&str>, taken: &mut impl FnMut(&str) -> bool) {
    if n.block_id().is_some_and(|id| clash.contains(id)) {
        let id = iter::repeat_with(new_block_id)
            .find(|id| !taken(id))
            .unwrap_or_default();
        n.attrs.insert("blockId".into(), Value::String(id));
    }
    n.content.iter_mut().for_each(|k| rename(k, clash, taken));
}
