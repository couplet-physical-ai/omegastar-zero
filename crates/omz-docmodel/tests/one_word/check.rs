// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! What a one-word write-back may change in Yjs: the token's characters in its text run, nothing else. Every
//! element and text run keeps its item; characters are tracked by the item a sticky index (a comment anchor) holds.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::cast_possible_truncation,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::string_slice,
    reason = "assertions slice ASCII test strings at known offsets"
)]
use crate::pages::TOKEN;
use std::collections::HashSet;
use yrs::branch::Branch;
use yrs::types::text::YChange;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{
    Any, Assoc, Doc as YDoc, ID, IndexedSequence, Out, ReadTxn, Snapshot, Transact, XmlFragmentRef,
};
use yrs::{Text, XmlTextRef};

/// One element (its tag) or text run (`#text`) of the page, in document order.
pub(crate) struct Item {
    pub tag: String,
    pub id: String,
    pub path: String,
    pub depth: usize,
}

/// The page's Yjs identity before or after a write.
pub(crate) struct Shot {
    pub items: Vec<Item>,
    /// The element holding the token's text run (an index into `items`).
    pub edited: Option<usize>,
    /// A checked character's item, whether the edit may delete it (the token), and its text run.
    chars: Vec<(ID, bool, usize)>,
    snap: Snapshot,
}

/// Where the walk stands: the item index of the parent element and the walk's depth.
struct At<'p> {
    parent: Option<usize>,
    depth: usize,
    path: &'p str,
}

pub(crate) fn shot(y: &YDoc, f: &XmlFragmentRef, utf16: bool) -> Shot {
    let txn = y.transact();
    let mut s = Shot {
        items: Vec::new(),
        edited: None,
        chars: Vec::new(),
        snap: txn.snapshot(),
    };
    walk(
        &txn,
        f,
        &At {
            parent: None,
            depth: 0,
            path: "",
        },
        utf16,
        &mut s,
    );
    s
}

fn walk<T: ReadTxn, F: XmlFragment>(txn: &T, parent: &F, at: &At<'_>, utf16: bool, s: &mut Shot) {
    for (k, c) in parent.children(txn).enumerate() {
        let path = format!("{}/{k}", at.path);
        let item = |tag: &str, id: String| Item {
            tag: tag.to_string(),
            id,
            path: path.clone(),
            depth: at.depth,
        };
        match c {
            XmlOut::Element(e) => {
                s.items.push(item(e.tag(), item_of(&e)));
                let inner = At {
                    parent: Some(s.items.len() - 1),
                    depth: at.depth + 1,
                    path: &path,
                };
                walk(txn, &e, &inner, utf16, s);
            }
            XmlOut::Text(t) => {
                s.items.push(item("#text", item_of(&t)));
                chars(txn, &t, (utf16, at.parent), s);
            }
            XmlOut::Fragment(_) => {}
        }
    }
}

fn item_of(b: &impl AsRef<Branch>) -> String {
    format!("{:?}", b.as_ref().id())
}

/// The plain text of a run (y-prosemirror runs hold only strings).
fn plain<T: ReadTxn>(txn: &T, t: &XmlTextRef) -> String {
    let chunks = t.diff(txn, YChange::identity);
    chunks
        .iter()
        .filter_map(|d| match &d.insert {
            Out::Any(Any::String(x)) => Some(x.to_string()),
            Out::Any(_)
            | Out::YText(_)
            | Out::YArray(_)
            | Out::YMap(_)
            | Out::YXmlElement(_)
            | Out::YXmlFragment(_)
            | Out::YXmlText(_)
            | Out::YDoc(_)
            | Out::UndefinedRef(_) => None,
        })
        .collect()
}

/// Records each character's item. In a byte-offset doc a sticky index counts bytes against a UTF-16 clock, so only
/// ASCII runs are checked there.
fn chars<T: ReadTxn>(
    txn: &T,
    t: &XmlTextRef,
    (utf16, parent): (bool, Option<usize>),
    s: &mut Shot,
) {
    let text = plain(txn, t);
    if !utf16 && !text.is_ascii() {
        return;
    }
    let units = |p: &str| if utf16 { p.encode_utf16().count() } else { p.len() } as u32;
    let token = text
        .find(TOKEN)
        .map(|b| units(&text[..b])..units(&text[..b + TOKEN.len()]));
    if token.is_some() {
        s.edited = parent;
    }
    let run = s.items.len() - 1;
    let mut at = 0;
    for ch in text.chars() {
        if let Some(id) = t
            .sticky_index(txn, at, Assoc::After)
            .and_then(|x| x.id().copied())
        {
            s.chars
                .push((id, token.as_ref().is_some_and(|r| r.contains(&at)), run));
        }
        at += if utf16 { ch.len_utf16() } else { ch.len_utf8() } as u32;
    }
}

/// One outermost item the write did not keep, and where it stands relative to the edited textblock.
pub(crate) struct Lost {
    pub tag: String,
    pub place: &'static str,
    pub path: String,
}

/// Items of `before` that `after` no longer holds, outermost only (their content goes with them).
pub(crate) fn lost(before: &Shot, after: &Shot) -> Vec<Lost> {
    let kept: HashSet<&str> = after.items.iter().map(|i| i.id.as_str()).collect();
    let edited = before.edited.and_then(|e| before.items.get(e));
    let mut out = Vec::new();
    let mut below: Option<usize> = None;
    for it in &before.items {
        if below.is_some_and(|d| it.depth > d) {
            continue;
        }
        below = None;
        if !kept.contains(it.id.as_str()) {
            out.push(Lost {
                tag: it.tag.clone(),
                place: place(it, edited),
                path: it.path.clone(),
            });
            below = Some(it.depth);
        }
    }
    out
}

fn place(it: &Item, edited: Option<&Item>) -> &'static str {
    match edited {
        Some(e) if e.path == it.path => "edited block",
        Some(e) if it.path.starts_with(&format!("{}/", e.path)) => "in edited block",
        Some(e) if e.path.starts_with(&format!("{}/", it.path)) => "ancestor",
        _ => "other",
    }
}

/// Characters deleted by the write other than the token's (`items` of `before` name their runs).
pub(crate) fn deleted_chars(before: &Shot, after: &Shot) -> Vec<String> {
    let gone = |id: &ID| after.snap.delete_set.contains(id) && !before.snap.delete_set.contains(id);
    let runs: HashSet<usize> = before
        .chars
        .iter()
        .filter(|(id, token, _)| !token && gone(id))
        .map(|(_, _, run)| *run)
        .collect();
    let mut out: Vec<String> = runs
        .into_iter()
        .filter_map(|r| before.items.get(r))
        .map(|it| {
            format!(
                "characters deleted and rewritten in the text run at {}",
                it.path
            )
        })
        .collect();
    out.sort();
    out
}

/// The whole Yjs state, to tell that a write changed nothing.
pub(crate) fn state(y: &YDoc) -> Vec<u8> {
    y.transact()
        .encode_state_as_update_v1(&yrs::StateVector::default())
}
