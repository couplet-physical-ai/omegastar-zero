// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Yjs → document, the y-prosemirror way: element name = node type, attributes = attrs, text formatting = marks.
mod cut;
mod report;

use super::budget::{Budget, cut_short, own_text};
use super::damage::Damage;
use super::values::{item_block_id, item_id, marks_of, out_to_json};
use crate::ids::{derived_block_id, is_block_id};
use crate::model::Node;
use crate::render::Standins;
use crate::schema::schema;
use crate::validate::MAX_DEPTH;
use crate::yjs::budget::Inside;
use crate::yjs::read::cut::CutAt;
use cut::{Ctx, Cut};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::mem;
use yrs::types::text::YChange;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{Any, ID, Out, ReadTxn, Text, Xml, XmlElementRef, XmlTextRef};

/// Which element owns each stored block id: the first valid occurrence in document order.
#[derive(Default)]
pub(super) struct Owners(HashMap<String, ID>);

impl Owners {
    pub(super) fn scan<T: ReadTxn, F: XmlFragment>(txn: &T, root: &F) -> Owners {
        let mut o = Owners::default();
        o.prescan(txn, root, 2);
        o
    }

    fn prescan<T: ReadTxn, F: XmlFragment>(&mut self, txn: &T, parent: &F, depth: usize) {
        if depth > MAX_DEPTH {
            return;
        }
        for child in parent.children(txn) {
            let XmlOut::Element(el) = child else { continue };
            if schema().has_block_id(el.tag())
                && let Some(Value::String(id)) =
                    el.get_attribute(txn, "blockId").and_then(out_to_json)
                && is_block_id(&id)
            {
                self.0.entry(id).or_insert_with(|| item_id(&el));
            }
            self.prescan(txn, &el, depth + 1);
        }
    }
}

/// One Yjs child as read: an element's raw node (with the budget its children start from), a text run's nodes, or
/// nothing (not read).
pub(super) enum RawKid {
    Element(Node, Budget),
    Text(Vec<Node>),
    Skip,
}

fn is_inline(tag: &str) -> bool {
    schema().node(tag).is_some_and(|(_, s)| s.inline)
}

/// A block read at `MAX_DEPTH`, exactly what `validate` accepts there: no content, and its type allows none.
pub(crate) fn fits_at_limit<T: ReadTxn>(txn: &T, el: &XmlElementRef) -> bool {
    let bare = el
        .children(txn)
        .all(|c| matches!(c, XmlOut::Text(t) if t.len(txn) == 0));
    bare && schema().node(el.tag()).is_some_and(|(_, s)| {
        s.content
            .as_ref()
            .is_none_or(super::super::content::ContentExpr::allows_empty)
    })
}

/// Reads Yjs XML into raw nodes. A block reads its stored id when it owns it, otherwise an id derived from its
/// Yjs item id, so the same doc always reads the same ids.
pub(super) struct Reader<'a, T: ReadTxn> {
    txn: &'a T,
    owners: &'a Owners,
    /// Derived id → the id the block actually reads (for blocks whose stored id differs from the derived one).
    pub aliases: HashMap<String, String>,
    pub damage: Damage,
    /// Ids of the enclosing blocks, innermost last: where inline damage is recorded.
    stack: Vec<String>,
    /// Yjs child indices of the element being read, from the fragment down.
    path: Vec<usize>,
    /// The page budget, spent in read order; once cut, nothing more is read.
    pub budget: Budget,
    /// What the children being read sit in (in code a hard break reads as text).
    ctx: Ctx,
    /// What the budget left out (`finish` reports the first child, like a block too deep).
    cut: Cut,
    /// Render reads (`crate::render`): stand-ins go where an unknown element or the cut is.
    render: Option<&'a Standins>,
}

impl<'a, T: ReadTxn> Reader<'a, T> {
    pub(super) fn new(txn: &'a T, owners: &'a Owners, budget: Budget) -> Self {
        let (damage, aliases) = (Damage::default(), HashMap::new());
        let (stack, path, render) = (Vec::new(), Vec::new(), None);
        let (ctx, cut) = (Ctx::PAGE, Cut::default());
        Reader {
            txn,
            owners,
            aliases,
            damage,
            stack,
            path,
            budget,
            ctx,
            cut,
            render,
        }
    }

    /// The same reader, putting stand-ins for markers when `render` is set.
    pub(super) fn rendering(mut self, render: Option<&'a Standins>) -> Self {
        self.render = render;
        self
    }

    /// The children of `parent` (at `depth`) as one node list: what the document holds.
    pub(super) fn children<F: XmlFragment>(&mut self, parent: &F, depth: usize) -> Vec<Node> {
        let mut out = Vec::new();
        for (_, kid) in self.kids(parent, depth) {
            match kid {
                RawKid::Element(n, _) => out.push(n),
                RawKid::Text(t) => out.extend(t),
                RawKid::Skip => {}
            }
        }
        out
    }

    /// Each Yjs child of `parent` (at `depth`) with what it reads as. Not read: a block at `MAX_DEPTH` holding
    /// content (validate refuses it), an unknown element, text directly in the page, and everything past the budget.
    pub(super) fn kids<F: XmlFragment>(
        &mut self,
        parent: &F,
        depth: usize,
    ) -> Vec<(XmlOut, RawKid)> {
        let mut out = Vec::new();
        for (i, child) in parent.children(self.txn).enumerate() {
            let was = self.budget.cut;
            let mut kid = if was {
                RawKid::Skip
            } else {
                self.kid(&child, i, depth)
            };
            if self.budget.cut && matches!(kid, RawKid::Skip) {
                self.leave(&child, i, CutAt::from(was));
                kid = self.cut_standin(depth).unwrap_or(kid);
            }
            out.push((child, kid));
        }
        out
    }

    fn kid(&mut self, child: &XmlOut, i: usize, depth: usize) -> RawKid {
        match child {
            XmlOut::Element(el) if schema().node(el.tag()).is_some() => {
                if depth >= MAX_DEPTH
                    && !is_inline(el.tag())
                    && !(depth == MAX_DEPTH && fits_at_limit(self.txn, el))
                {
                    self.too_deep(el);
                    return RawKid::Skip;
                }
                self.path.push(i);
                let kid = self.element(el, depth);
                self.path.pop();
                kid
            }
            XmlOut::Text(t) if depth > 2 => self.text(t),
            XmlOut::Element(el) => {
                self.unknown(el, i);
                self.unknown_standin(depth)
            }
            XmlOut::Text(_) | XmlOut::Fragment(_) => RawKid::Skip,
        }
    }

    /// A known element, when it fits the budget; one the budget cuts through is left out whole when `cut_short`.
    fn element(&mut self, el: &XmlElementRef, depth: usize) -> RawKid {
        let kind = el.tag().to_string();
        let mut attrs = self.attrs(el);
        if !self.budget.take(
            1,
            own_text(&kind, &attrs, Inside::from(self.ctx.code), depth),
        ) {
            return RawKid::Skip;
        }
        let inner = self.budget;
        let id = schema()
            .has_block_id(&kind)
            .then(|| self.block_id(el, attrs.get("blockId")));
        if let Some(id) = &id {
            attrs.insert("blockId".into(), Value::String(id.clone()));
        }
        self.note_unreadable(&kind, &attrs, id.as_deref());
        let content = self.content(el, &kind, id.clone(), depth);
        if self.budget.cut && cut_short(&kind, content.iter().filter(|n| self.is_read(n))) {
            self.cut_short_out(id.as_deref());
            return RawKid::Skip;
        }
        RawKid::Element(
            Node {
                kind,
                attrs,
                content,
                marks: Vec::new(),
                text: None,
            },
            inner,
        )
    }

    fn attrs(&self, el: &XmlElementRef) -> Map<String, Value> {
        let mut attrs = Map::new();
        for (k, v) in el.attributes(self.txn) {
            if k != "ychange"
                && let Some(j) = out_to_json(v)
            {
                attrs.insert(k.to_string(), j);
            }
        }
        attrs
    }

    /// The element's children (none at `MAX_DEPTH`), read with its id as the enclosing block.
    fn content(
        &mut self,
        el: &XmlElementRef,
        kind: &str,
        id: Option<String>,
        depth: usize,
    ) -> Vec<Node> {
        if depth >= MAX_DEPTH {
            return Vec::new();
        }
        let pushed = id.map(|id| self.stack.push(id)).is_some();
        let ctx = mem::replace(&mut self.ctx, Ctx::of(kind));
        let content = self.children(el, depth + 1);
        self.ctx = ctx;
        if pushed {
            self.stack.pop();
        }
        content
    }

    /// The element's id: its stored id when it owns it, else a free id derived from its item id.
    pub(super) fn block_id(&mut self, el: &XmlElementRef, current: Option<&Value>) -> String {
        let me = item_id(el);
        let owned = current
            .and_then(Value::as_str)
            .filter(|s| self.owners.0.get(*s) == Some(&me));
        let derived = item_block_id(el);
        let id = owned.map_or_else(|| self.free_derived(me, &derived), String::from);
        if id != derived {
            self.aliases.insert(derived, id.clone());
        }
        id
    }

    fn free_derived(&self, me: ID, first: &str) -> String {
        let mut id = first.to_string();
        let mut salt: u64 = 0;
        while self.owners.0.contains_key(&id) {
            salt += 1;
            id = derived_block_id(
                me.client.get() ^ salt.wrapping_mul(0x9e37_79b9_7f4a_7c15),
                me.clock,
            );
        }
        id
    }

    /// A text run, read whole when it fits the budget (one node per formatted piece).
    fn text(&mut self, t: &XmlTextRef) -> RawKid {
        let (mut out, mut bytes) = (Vec::new(), 0);
        for d in t.diff(self.txn, YChange::identity) {
            let Out::Any(Any::String(s)) = d.insert else {
                continue;
            };
            bytes += s.len();
            let marks = d.attributes.map_or_default(|a| marks_of(*a));
            out.push(Node::text(&s, marks));
        }
        if self.budget.take(out.len(), bytes) {
            RawKid::Text(out)
        } else {
            RawKid::Skip
        }
    }
}
