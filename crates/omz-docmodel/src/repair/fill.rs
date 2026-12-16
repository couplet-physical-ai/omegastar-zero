//! Which node types `repair` can create empty-with-defaults (`ProseMirror` `createAndFill`), at each depth: a type
//! whose required content needs more levels than are left under `MAX_DEPTH` cannot be created there.
use crate::schema::{NodeSpec, Schema, schema};
use crate::validate::MAX_DEPTH;
use std::sync::LazyLock;

/// `FILL[d][t]`: a node of type `t` can be created at depth `d` (doc = 1).
static FILL: LazyLock<Vec<Vec<bool>>> = LazyLock::new(|| fill_table(schema()));

/// True when a node of type `t` can be created, with its required content, at depth `depth`.
pub(super) fn fillable_at(t: usize, depth: usize) -> bool {
    FILL.get(depth)
        .and_then(|row| row.get(t))
        .copied()
        .unwrap_or(false)
}

fn fill_table(s: &Schema) -> Vec<Vec<bool>> {
    let base = fillable_types(s);
    let mut table = vec![vec![false; s.nodes.len()]; MAX_DEPTH + 2];
    for d in (1..=MAX_DEPTH).rev() {
        let below = table.get(d + 1).cloned().unwrap_or_default();
        let row: Vec<bool> = s
            .nodes
            .iter()
            .zip(&base)
            .map(|(spec, &b)| b && fits_at(spec, d, &below))
            .collect();
        if let Some(slot) = table.get_mut(d) {
            *slot = row;
        }
    }
    table
}

/// The node's own content can be completed with nodes creatable one level below (none below `MAX_DEPTH`).
fn fits_at(spec: &NodeSpec, depth: usize, below: &[bool]) -> bool {
    let Some(c) = &spec.content else { return true };
    if c.allows_empty() {
        return true;
    }
    depth < MAX_DEPTH
        && c.fill_end(&c.start(), &|x| below.get(x).copied().unwrap_or(false))
            .is_some()
}

fn fillable_types(s: &Schema) -> Vec<bool> {
    let mut f = vec![false; s.nodes.len()];
    let mut changed = true;
    while changed {
        changed = false;
        for (t, spec) in s.nodes.iter().enumerate() {
            if f.get(t) == Some(&false)
                && can_fill(spec, &f)
                && let Some(x) = f.get_mut(t)
            {
                *x = true;
                changed = true;
            }
        }
    }
    f
}

fn can_fill(spec: &NodeSpec, known: &[bool]) -> bool {
    if spec.has_required() {
        return false;
    }
    match &spec.content {
        None => !spec.is_text(),
        Some(c) => {
            c.allows_empty()
                || c.fill_end(&c.start(), &|x| known.get(x).copied().unwrap_or(false))
                    .is_some()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_needing_content_is_created_at_the_limit() {
        let s = schema();
        let idx = |n: &str| s.node(n).map_or(usize::MAX, |(i, _)| i);
        assert!(fillable_at(idx("paragraph"), MAX_DEPTH));
        assert!(!fillable_at(idx("blockquote"), MAX_DEPTH));
        assert!(fillable_at(idx("blockquote"), MAX_DEPTH - 1));
        assert!(!fillable_at(idx("columns"), MAX_DEPTH - 1));
        assert!(fillable_at(idx("columns"), MAX_DEPTH - 2));
        assert!(!fillable_at(idx("paragraph"), MAX_DEPTH + 1));
    }
}
