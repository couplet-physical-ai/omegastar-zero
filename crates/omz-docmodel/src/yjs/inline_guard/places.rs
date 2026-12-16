//! Where elements stand in the page now: Yjs child indices from the page fragment down, as `Damage` paths count
//! them (text runs count as children). Each parent's children are counted once, however many paths go through it.
use crate::yjs::values::item_id;
use std::collections::HashMap;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{ID, ReadTxn, Xml, XmlElementRef};

pub(super) struct Places<'t, T: ReadTxn> {
    txn: &'t T,
    /// Per parent element (`None`: the page fragment), the index of each element child.
    at: HashMap<Option<ID>, HashMap<ID, usize>>,
}

impl<'t, T: ReadTxn> Places<'t, T> {
    pub(super) fn new(txn: &'t T) -> Self {
        Places {
            txn,
            at: HashMap::new(),
        }
    }

    /// The path of `el` from the page fragment down.
    pub(super) fn path(&mut self, el: &XmlElementRef) -> Vec<usize> {
        let mut path = Vec::new();
        let mut cur = el.clone();
        loop {
            let parent = cur.parent();
            path.push(self.index(parent.as_ref(), &cur));
            match parent {
                Some(XmlOut::Element(p)) => cur = p,
                _ => break,
            }
        }
        path.reverse();
        path
    }

    fn index(&mut self, parent: Option<&XmlOut>, el: &XmlElementRef) -> usize {
        let txn = self.txn;
        let map = match parent {
            Some(XmlOut::Element(p)) => self
                .at
                .entry(Some(item_id(p)))
                .or_insert_with(|| indices(txn, p)),
            Some(XmlOut::Fragment(f)) => self.at.entry(None).or_insert_with(|| indices(txn, f)),
            _ => return 0,
        };
        map.get(&item_id(el)).copied().unwrap_or_default()
    }
}

fn indices<T: ReadTxn, F: XmlFragment>(txn: &T, parent: &F) -> HashMap<ID, usize> {
    let elements = parent
        .children(txn)
        .enumerate()
        .filter_map(|(i, c)| match c {
            XmlOut::Element(e) => Some((item_id(&e), i)),
            XmlOut::Fragment(_) | XmlOut::Text(_) => None,
        });
    elements.collect()
}
