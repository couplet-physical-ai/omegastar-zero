// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! No entry point recurses on input depth: 10 000-deep Yjs pages, JSON, markdown, HTML and Confluence input all run
//! on a 1 MiB stack (a recursion per input level overflows it at once) and come back read, cut, kept or refused.
#[cfg(test)]
#[path = "depth/bounds.rs"]
mod bounds;
#[cfg(test)]
#[path = "depth/formats.rs"]
mod formats;
#[cfg(test)]
#[path = "depth/free.rs"]
mod free;
#[cfg(test)]
#[path = "depth/yjs.rs"]
mod yjs;

use omz_docmodel::{Doc, FRAGMENT, MAX_DEPTH, Node};
use std::panic;
use std::sync::Arc;
use std::thread::Builder;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{
    Any, Doc as YDoc, ReadTxn, Transact, Xml, XmlElementPrelim, XmlElementRef, XmlFragmentRef,
    XmlTextPrelim,
};

/// The stack every entry point runs on: 1 MiB (tokio's worker threads have 2 MiB).
#[cfg(test)]
pub const STACK: usize = 1 << 20;
/// Levels of the hostile inputs.
#[cfg(test)]
pub const DEEP: usize = 10_000;

/// Runs `f` on a thread with a `STACK`-sized stack; a stack overflow aborts the test process.
#[cfg(test)]
pub fn small<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    let h = Builder::new()
        .stack_size(STACK)
        .spawn(f)
        .unwrap_or_else(|e| panic!("spawn: {e}"));
    h.join().unwrap_or_else(|e| panic::resume_unwind(e))
}

/// Node levels of a tree (doc = 1, text counts), without recursion.
#[cfg(test)]
pub fn depth(n: &Node) -> usize {
    let mut stack = vec![(n, 1)];
    let mut max = 0;
    while let Some((x, d)) = stack.pop() {
        max = max.max(d);
        stack.extend(x.content.iter().map(|c| (c, d + 1)));
    }
    max
}

#[cfg(test)]
pub fn assert_bounded(label: &str, doc: &Doc) {
    let d = depth(doc.root());
    assert!(d <= MAX_DEPTH, "{label}: a document {d} levels deep");
}

/// Yjs levels under the fragment (its children = 1, a text run counts), without recursion.
#[cfg(test)]
pub fn yjs_levels<T: ReadTxn>(txn: &T, frag: &XmlFragmentRef) -> usize {
    let mut stack: Vec<(XmlOut, usize)> = frag.children(txn).map(|c| (c, 1)).collect();
    let mut max = 0;
    while let Some((c, d)) = stack.pop() {
        max = max.max(d);
        if let XmlOut::Element(e) = c {
            stack.extend(e.children(txn).map(|k| (k, d + 1)));
        }
    }
    max
}

/// A page: a "top" paragraph, then `levels` nested elements cycling through `tags` (each with a block id), the
/// deepest holding a paragraph with "deep text". Built iteratively.
#[cfg(test)]
pub fn chain(levels: usize, tags: &[&str]) -> (YDoc, XmlFragmentRef, XmlElementRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    let mut t = y.transact_mut();
    para(&mut t, &f, "toppara001", "top");
    let mut el = push(&mut t, &f, tags[0], 0);
    for i in 1..levels {
        el = push(&mut t, &el, tags[i % tags.len()], i);
    }
    para(&mut t, &el, "deeppara01", "deep text");
    drop(t);
    (y, f, el)
}

#[cfg(test)]
pub fn push<F: XmlFragment>(
    t: &mut yrs::TransactionMut<'_>,
    parent: &F,
    tag: &str,
    i: usize,
) -> XmlElementRef {
    let el = parent.push_back(t, XmlElementPrelim::empty(tag));
    el.insert_attribute(t, "blockId", format!("lvl{i:07}"));
    el
}

#[cfg(test)]
pub fn para<F: XmlFragment>(
    t: &mut yrs::TransactionMut<'_>,
    parent: &F,
    id: &str,
    text: &str,
) -> XmlElementRef {
    let p = parent.push_back(t, XmlElementPrelim::empty("paragraph"));
    p.insert_attribute(t, "blockId", id);
    p.push_back(t, XmlTextPrelim::new(text));
    p
}

/// `n` arrays nested in each other around a null (built iteratively; yrs drops it recursively).
#[cfg(test)]
pub fn nested_any(n: usize) -> Any {
    let mut a = Any::Null;
    for _ in 0..n {
        a = Any::Array(Arc::from(vec![a]));
    }
    a
}
