// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! What the reader reports beside the document: unreadable, lossy and unknown content, the cut, and the nearest
//! readable block holding each of them.
use super::{Reader, is_inline};
use crate::schema::schema;
use crate::validate::{MAX_DEPTH, MAX_NODES, MAX_TEXT};
use crate::yjs::damage::{UnknownElement, path_handle, unreadable_reason};
use crate::yjs::values::out_to_json;
use serde_json::{Map, Value};
use yrs::types::xml::XmlOut;
use yrs::{ReadTxn, Xml, XmlElementRef};

impl<T: ReadTxn> Reader<'_, T> {
    /// Reports what the budget left out first (nothing when the whole page was read): a block as unreadable, and
    /// its handle (block id, else `<tag>@<path>`) as `Damage.cut`; then settles every holder.
    pub(crate) fn finish(&mut self) {
        if let Some(left) = self.cut.left.take() {
            let id = match &left.y {
                XmlOut::Element(el) if left.block => self.past_limits(el),
                XmlOut::Element(_) | XmlOut::Fragment(_) | XmlOut::Text(_) => None,
            };
            let handle = id.unwrap_or_else(|| path_handle(&tag_of(&left.y), &left.path));
            if let Some(holder) = left.holder {
                self.damage.holders.insert(handle.clone(), holder);
            }
            self.damage.cut = Some(handle);
        }
        self.settle_holders();
    }

    fn past_limits(&mut self, el: &XmlElementRef) -> Option<String> {
        let reason = format!(
            "`{}` past the page limits ({MAX_NODES} nodes, {MAX_TEXT} bytes of text)",
            el.tag()
        );
        self.left_out_block(el, reason)
    }

    /// Notes the nearest enclosing read block (none at the page level) as the holder of `handle`.
    fn hold(&mut self, handle: &str) {
        if let Some(id) = self.stack.last() {
            self.damage.holders.insert(handle.to_string(), id.clone());
        }
    }

    /// A holder the read left out after all (unreadable, or the cut ran through it) gives way to its own holder.
    fn settle_holders(&mut self) {
        let handles: Vec<String> = self.damage.holders.keys().cloned().collect();
        for handle in handles {
            let mut holder = self.damage.holders.get(&handle).cloned();
            for _ in 0..=MAX_DEPTH {
                let Some(up) = holder.as_deref().and_then(|h| self.holder_of_unread(h)) else {
                    break;
                };
                holder = up;
            }
            match holder {
                Some(h) => self.damage.holders.insert(handle, h),
                None => self.damage.holders.remove(&handle),
            };
        }
    }

    /// For a block the read left out, its own holder (`Some(None)`: the page); `None` for a block read as itself.
    #[expect(
        clippy::option_option,
        reason = "three states: no match, a match without a value, a match with one"
    )]
    fn holder_of_unread(&self, id: &str) -> Option<Option<String>> {
        if let Some(up) = self.cut.gone.get(id) {
            return Some(up.clone());
        }
        self.damage
            .unreadable
            .contains_key(id)
            .then(|| self.damage.holders.get(id).cloned())
    }

    /// A block nested at or below `MAX_DEPTH`: left out, reported under its id (or its enclosing block's).
    pub(super) fn too_deep(&mut self, el: &XmlElementRef) {
        if let Some(id) = self.left_out_block(
            el,
            format!("`{}` nested deeper than {MAX_DEPTH} levels", el.tag()),
        ) {
            self.hold(&id);
        }
    }

    /// Reports a left-out block under its id (returned), or as lossy in its enclosing block when it has none.
    fn left_out_block(&mut self, el: &XmlElementRef, reason: String) -> Option<String> {
        self.damage.elements += 1;
        if !schema().has_block_id(el.tag()) {
            self.lossy(reason);
            return None;
        }
        let stored = el.get_attribute(self.txn, "blockId").and_then(out_to_json);
        let id = self.block_id(el, stored.as_ref());
        self.damage.unreadable.insert(id.clone(), reason);
        Some(id)
    }

    /// An element of a node type this schema does not know: skipped (as the editor does), and reported.
    pub(super) fn unknown(&mut self, el: &XmlElementRef, index: usize) {
        let tag = el.tag().to_string();
        let id = el
            .get_attribute(self.txn, "blockId")
            .and_then(out_to_json)
            .and_then(|v| v.as_str().map(String::from));
        let mut path = self.path.clone();
        path.push(index);
        self.lossy(format!("unknown `{tag}` element"));
        self.damage.elements += 1;
        let element = UnknownElement::new(&tag, id, path, self.stack.last().cloned());
        self.hold(&element.handle);
        self.damage.unknown.push(element);
    }

    /// A block that cannot be read is recorded under its own id; an inline atom under its enclosing block.
    pub(super) fn note_unreadable(
        &mut self,
        kind: &str,
        attrs: &Map<String, Value>,
        id: Option<&str>,
    ) {
        let Some(reason) = unreadable_reason(kind, attrs) else {
            return;
        };
        self.damage.elements += 1;
        match id.filter(|_| !is_inline(kind)) {
            Some(id) => {
                self.damage.unreadable.insert(id.to_string(), reason);
                self.hold(id);
            }
            None => self.lossy(reason),
        }
    }

    fn lossy(&mut self, reason: String) {
        if let Some(id) = self.stack.last() {
            self.damage.lossy.entry(id.clone()).or_insert(reason);
        }
    }
}

fn tag_of(y: &XmlOut) -> String {
    match y {
        XmlOut::Element(el) => el.tag().to_string(),
        XmlOut::Fragment(_) | XmlOut::Text(_) => "#text".to_string(),
    }
}
