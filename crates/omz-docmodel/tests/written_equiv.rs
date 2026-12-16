// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! `write_y_checked` takes `Written` from what its write did. Over generated, damaged, one-word and fixed-attr pages
//! it is checked against a raw scan of the page after the write, the read-derived oracle, and the oracle's Yjs state.
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::many_single_char_names,
    reason = "short names in generated test cases"
)]
#[cfg(test)]
mod docgen;
#[cfg(test)]
#[path = "yjs_review/generate.rs"]
mod generate;
#[cfg(test)]
#[expect(dead_code, reason = "this test uses part of the shared module")]
#[path = "yjs_review/harness.rs"]
mod harness;
#[cfg(test)]
#[expect(dead_code, reason = "this test uses part of the shared module")]
#[path = "yjs_review/opsgen.rs"]
mod opsgen;
#[cfg(test)]
#[expect(dead_code, reason = "this test uses part of the shared module")]
#[path = "yjs_review/oracle.rs"]
mod oracle;
#[cfg(test)]
#[expect(dead_code, reason = "this test uses part of the shared module")]
#[path = "one_word/pages.rs"]
mod pages;
#[cfg(test)]
#[expect(dead_code, reason = "this test uses part of the shared module")]
#[path = "one_word/qa.rs"]
mod qa;
#[cfg(test)]
#[expect(dead_code, reason = "this test uses part of the shared module")]
#[path = "yjs_review/unread.rs"]
mod unread;

use generate::Rng;
use omz_docmodel::{
    Doc, FRAGMENT, HtmlOpts, Kept, KeptWhy, Node, UnreadInline, WriteSource, Written, apply_to_doc,
    doc_schema, ensure_block_ids, from_html_onto, from_markdown_onto, read_full, read_y,
    seed_new_block_ids, to_html, validate, write_y_checked, write_y_checked_by_reading,
};
use proptest::prelude::*;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use yrs::branch::Branch;
use yrs::types::text::YChange;
use yrs::types::xml::XmlOut;
use yrs::updates::decoder::Decode;
use yrs::{
    Any, DeepObservable, Doc as YDoc, GetString, OffsetKind, Options, Out, ReadTxn, StateVector,
    Text, Transact, TransactionMut, Update, Xml, XmlElementPrelim, XmlElementRef, XmlFragment,
    XmlFragmentRef, XmlTextPrelim,
};

/// Cases per property run (`DOCMODEL_CASES` raises it for a long run).
#[cfg(test)]
fn cases(default: u32) -> u32 {
    env::var("DOCMODEL_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

/// A page in full but for `HashMap` order: clocks, deleted units per client, per node in document order its item,
/// kind, attributes and a text's formatted pieces. `unordered`: some piece or value encodes in `HashMap` order.
#[cfg(test)]
#[derive(Default)]
struct Snapshot {
    clocks: StateVector,
    deleted: BTreeMap<String, u32>,
    lines: Vec<String>,
    unordered: bool,
}

#[cfg(test)]
impl Snapshot {
    /// A line per node of `top` and below, in document order.
    fn walk<T: ReadTxn>(&mut self, txn: &T, mut top: Vec<XmlOut>) {
        top.reverse();
        while let Some(c) = top.pop() {
            let kids = self.node(txn, c);
            top.extend(kids.into_iter().rev());
        }
    }

    /// Pushes the line of `c`; its children.
    fn node<T: ReadTxn>(&mut self, txn: &T, c: XmlOut) -> Vec<XmlOut> {
        match c {
            XmlOut::Element(e) => {
                let attrs = self.attrs(txn, e.attributes(txn));
                self.lines
                    .push(format!("{} <{}> {attrs:?}", item(&e), e.tag()));
                e.children(txn).collect()
            }
            XmlOut::Text(t) => {
                let attrs = self.attrs(txn, t.attributes(txn));
                let line = format!("{} text {attrs:?} {}", item(&t), pieces(txn, self, &t));
                self.lines.push(line);
                Vec::new()
            }
            XmlOut::Fragment(f) => {
                self.lines.push(format!("{} fragment", item(&f)));
                f.children(txn).collect()
            }
        }
    }

    fn attrs<'a, T: ReadTxn>(
        &mut self,
        txn: &T,
        it: impl Iterator<Item = (&'a str, Out)>,
    ) -> BTreeMap<String, String> {
        it.map(|(k, v)| (k.to_string(), value(txn, self, v)))
            .collect()
    }
}

#[cfg(test)]
fn item<B: AsRef<Branch>>(x: &B) -> String {
    format!("{:?}", x.as_ref().id())
}

#[cfg(test)]
fn pieces<T: ReadTxn>(txn: &T, s: &mut Snapshot, t: &yrs::XmlTextRef) -> String {
    let mut out = Vec::new();
    for d in t.diff(txn, YChange::identity) {
        let attrs: Vec<(String, Any)> = d
            .attributes
            .iter()
            .flat_map(|a| a.iter())
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect();
        s.unordered |= attrs.len() > 1;
        let formats: BTreeMap<String, String> = attrs
            .iter()
            .map(|(k, v)| (k.clone(), canon(s, v)))
            .collect();
        out.push(format!("{}{formats:?}", value(txn, s, d.insert)));
    }
    out.join("|")
}

#[cfg(test)]
fn value<T: ReadTxn>(txn: &T, s: &mut Snapshot, v: Out) -> String {
    match v {
        Out::Any(a) => canon(s, &a),
        other @ (Out::YText(_)
        | Out::YArray(_)
        | Out::YMap(_)
        | Out::YXmlElement(_)
        | Out::YXmlFragment(_)
        | Out::YXmlText(_)
        | Out::YDoc(_)
        | Out::UndefinedRef(_)) => other.to_string(txn),
    }
}

/// `a` with its maps' keys sorted.
#[cfg(test)]
fn canon(s: &mut Snapshot, a: &Any) -> String {
    match a {
        Any::Map(m) => {
            s.unordered |= m.len() > 1;
            let kv: BTreeMap<&String, String> = m.iter().map(|(k, v)| (k, canon(s, v))).collect();
            format!("{kv:?}")
        }
        Any::Array(xs) => format!("{:?}", xs.iter().map(|x| canon(s, x)).collect::<Vec<_>>()),
        other @ (Any::Null
        | Any::Undefined
        | Any::Bool(_)
        | Any::Number(_)
        | Any::String(_)
        | Any::Buffer(_)) => format!("{other:?}"),
    }
}

#[cfg(test)]
fn ydoc(utf16: bool) -> (YDoc, XmlFragmentRef) {
    let offset_kind = if utf16 {
        OffsetKind::Utf16
    } else {
        OffsetKind::Bytes
    };
    let y = YDoc::with_options(Options {
        offset_kind,
        ..Options::default()
    });
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    (y, f)
}

#[cfg(test)]
fn el<P: XmlFragment>(
    txn: &mut TransactionMut<'_>,
    parent: &P,
    tag: &str,
    attrs: &[(&str, Value)],
) -> XmlElementRef {
    let e = parent.push_back(txn, XmlElementPrelim::empty(tag));
    for (k, v) in attrs {
        e.insert_attribute(txn, *k, Any::from_json(&v.to_string()).unwrap_or(Any::Null));
    }
    e
}

#[cfg(test)]
fn para<P: XmlFragment>(
    txn: &mut TransactionMut<'_>,
    parent: &P,
    attrs: &[(&str, Value)],
    text: &str,
) -> XmlElementRef {
    let p = el(txn, parent, "paragraph", attrs);
    p.push_back(txn, XmlTextPrelim::new(text));
    p
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::types::Attrs;

    /// Where a whole-page write came from (what `WriteSource` borrows).
    enum Src {
        Json,
        Markdown(String),
        Html(String),
    }

    impl Src {
        fn source(&self) -> WriteSource<'_> {
            match self {
                Src::Json => WriteSource::Json,
                Src::Markdown(md) => WriteSource::Markdown(md),
                Src::Html(h) => WriteSource::Html(h),
            }
        }
    }

    type Outcome = Result<Written, UnreadInline>;

    /// One case written both ways: the write-derived outcome, whether it is in the class (a reduced holder the read
    /// after the write leaves out), and whether the two Yjs updates were byte-identical.
    struct Agreed {
        outcome: Outcome,
        class: bool,
        bytes: bool,
    }

    /// A copy of `y` with its client id and offset kind, so the same write makes the same update on every copy.
    fn copy(y: &YDoc) -> Result<(YDoc, XmlFragmentRef), String> {
        decoded(&update(y), y)
    }

    /// A fresh doc with `like`'s client id and offset kind, holding update `bytes`.
    fn decoded(bytes: &[u8], like: &YDoc) -> Result<(YDoc, XmlFragmentRef), String> {
        let options = Options {
            client_id: like.client_id(),
            offset_kind: like.offset_kind(),
            ..Options::default()
        };
        let c = YDoc::with_options(options);
        let f = c.get_or_insert_xml_fragment(FRAGMENT);
        let update = Update::decode_v1(bytes).map_err(|e| e.to_string())?;
        c.transact_mut()
            .apply_update(update)
            .map_err(|e| e.to_string())?;
        Ok((c, f))
    }

    /// `next` written by `write_y_checked` on page `y`, fresh ids from `seed`.
    fn write_seeded((y, f): (&YDoc, &XmlFragmentRef), next: &Doc, src: &Src, seed: u64) -> Outcome {
        seed_new_block_ids(Some(seed));
        let got = write_y_checked(&mut y.transact_mut(), f, next, src.source());
        seed_new_block_ids(None);
        got
    }

    /// Writes `next` on two copies of `y` (fresh ids from the same seed): the oracle on one, `write_y_checked` on the
    /// other. `Err` when they refuse differently, leave different Yjs, or `Written` fails the raw scan or the oracle.
    fn agree(y: &YDoc, next: &Doc, src: &Src, seed: u64) -> Result<Agreed, String> {
        let before = Before::of(y)?;
        let ((a, fa), (b, fb)) = (copy(y)?, copy(y)?);
        seed_new_block_ids(Some(seed));
        let want = write_y_checked_by_reading(&mut a.transact_mut(), &fa, next, src.source());
        seed_new_block_ids(Some(seed));
        let got = write_y_checked(&mut b.transact_mut(), &fb, next, src.source());
        seed_new_block_ids(None);
        let bytes = same_yjs((&a, &fa), (&b, &fb))?;
        let class = match (&got, &want) {
            (Ok(g), Ok(w)) => written(g, w, &before, (&b, &fb), next)?,
            (g, w) if g == w => false,
            _ => {
                return Err(format!(
                    "the writes refused differently\nby reading: {want:?}\nfrom write: {got:?}"
                ));
            }
        };
        Ok(Agreed {
            outcome: got,
            class,
            bytes,
        })
    }

    /// Checks `got` against the page `y` after the write and against the oracle's `want`; true in the class.
    fn written(
        got: &Written,
        want: &Written,
        before: &Before,
        (y, f): (&YDoc, &XmlFragmentRef),
        next: &Doc,
    ) -> Result<bool, String> {
        let after = scan(y)?;
        truth(got, before, &after, &ids(next.root()))?;
        let read = ids(read_full(&y.transact(), f).doc.root());
        let witnesses = witnesses(got, before, &read);
        if witnesses.is_empty() {
            same_as_oracle(got, want)?;
        } else {
            covers_oracle(got, want, (before, &after), &witnesses)?;
        }
        Ok(!witnesses.is_empty())
    }

    // --- The ground truth: a raw scan of the page ---

    /// One element of a page: its Yjs child path, tag, stored `blockId`, and the id it reads as (stored on a copy by
    /// `ensure_block_ids`, so a block without a stored id shows its derived one).
    struct Placed {
        path: Vec<usize>,
        tag: String,
        stored: Option<String>,
        read: Option<String>,
    }

    /// Every element of the page in `y`, any depth (iterative), in document order.
    fn scan(y: &YDoc) -> Result<Vec<Placed>, String> {
        let (c, cf) = copy(y)?;
        ensure_block_ids(&mut c.transact_mut(), &cf);
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        let raw = elements(&y.transact(), &f);
        let read = elements(&c.transact(), &cf);
        if raw.len() != read.len() {
            return Err("ensure_block_ids changed the page's elements".into());
        }
        let placed = raw
            .into_iter()
            .zip(read)
            .map(|((path, tag, stored), (_, _, read))| Placed {
                path,
                tag,
                stored,
                read,
            });
        Ok(placed.collect())
    }

    type Raw = (Vec<usize>, String, Option<String>);

    fn elements<T: ReadTxn>(txn: &T, f: &XmlFragmentRef) -> Vec<Raw> {
        let mut out = Vec::new();
        let mut stack: Vec<(XmlOut, Vec<usize>)> = f
            .children(txn)
            .enumerate()
            .map(|(i, c)| (c, vec![i]))
            .collect();
        stack.reverse();
        while let Some((c, path)) = stack.pop() {
            let XmlOut::Element(e) = c else { continue };
            let kids: Vec<(XmlOut, Vec<usize>)> = e
                .children(txn)
                .enumerate()
                .map(|(i, k)| (k, below(&path, i)))
                .collect();
            stack.extend(kids.into_iter().rev());
            out.push((path, e.tag().to_string(), stored_id(txn, &e)));
        }
        out
    }

    fn below(path: &[usize], i: usize) -> Vec<usize> {
        path.iter().copied().chain([i]).collect()
    }

    fn stored_id<T: ReadTxn>(txn: &T, e: &XmlElementRef) -> Option<String> {
        match e.get_attribute(txn, "blockId") {
            Some(Out::Any(Any::String(s))) => Some(s.to_string()),
            _ => None,
        }
    }

    /// Every id an element of the page carries, stored or read.
    fn carried(page: &[Placed]) -> HashSet<String> {
        page.iter()
            .flat_map(|p| p.stored.iter().chain(&p.read))
            .cloned()
            .collect()
    }

    /// The page before the write: its read's block ids in document order, every id its elements carry, the ids stored
    /// inside an unknown element, and those of textblocks holding an inline element the reader cannot read.
    struct Before {
        ids: Vec<String>,
        carried: HashSet<String>,
        inner: HashSet<String>,
        unread_inline: HashSet<String>,
    }

    impl Before {
        fn of(y: &YDoc) -> Result<Before, String> {
            let f = y.get_or_insert_xml_fragment(FRAGMENT);
            let ids = ordered_ids(read_full(&y.transact(), &f).doc.root());
            let page = scan(y)?;
            let inner = within(&page, &unknown_paths(&page))
                .filter_map(|p| p.stored.clone())
                .collect();
            Ok(Before {
                ids,
                carried: carried(&page),
                inner,
                unread_inline: unread_inline(y),
            })
        }
    }

    /// A node type this version does not know.
    fn unknown(tag: &str) -> bool {
        doc_schema().node(tag).is_none()
    }

    fn unknown_paths(page: &[Placed]) -> Vec<&[usize]> {
        page.iter()
            .filter(|p| unknown(&p.tag))
            .map(|p| p.path.as_slice())
            .collect()
    }

    /// The elements of `page` strictly inside one at an `outer` path.
    fn within<'a>(page: &'a [Placed], outer: &[&[usize]]) -> impl Iterator<Item = &'a Placed> {
        page.iter().filter(move |p| {
            outer
                .iter()
                .any(|o| p.path.len() > o.len() && p.path.starts_with(o))
        })
    }

    /// The test's own walk of the stored page: stored ids of textblocks with an element child that is no inline node
    /// of the schema, or one missing an attr the schema requires (the reader cannot read either).
    fn unread_inline(y: &YDoc) -> HashSet<String> {
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        let txn = y.transact();
        let mut out = HashSet::new();
        let mut stack = child_elements(&txn, &f);
        while let Some(e) = stack.pop() {
            let inner = child_elements(&txn, &e);
            if textlike(e.tag()) && inner.iter().any(|c| !understood(&txn, c)) {
                out.extend(stored_id(&txn, &e));
            }
            stack.extend(inner);
        }
        out
    }

    fn child_elements<T: ReadTxn, F: XmlFragment>(txn: &T, parent: &F) -> Vec<XmlElementRef> {
        parent
            .children(txn)
            .filter_map(|c| {
                if let XmlOut::Element(e) = c {
                    Some(e)
                } else {
                    None
                }
            })
            .collect()
    }

    /// An inline node of the schema with a value for every attr the schema requires (`requiredWithout`: when its other
    /// attr has none either).
    fn understood<T: ReadTxn>(txn: &T, e: &XmlElementRef) -> bool {
        let Some((_, spec)) = doc_schema().node(e.tag()).filter(|(_, s)| s.inline) else {
            return false;
        };
        let set = |name: &str| {
            e.get_attribute(txn, name)
                .is_some_and(|v| !matches!(v, Out::Any(Any::Null)))
        };
        let needed = |o: Option<&str>| o.is_some_and(|o| !set(o));
        spec.attrs
            .iter()
            .filter(|a| a.required || needed(a.required_without.as_deref()))
            .all(|a| set(&a.name))
    }

    /// A node type whose children are inline content (or code text).
    fn textlike(tag: &str) -> bool {
        doc_schema()
            .node(tag)
            .is_some_and(|(_, s)| s.inline_content(doc_schema()) || s.code)
    }

    fn ordered_ids(root: &Node) -> Vec<String> {
        let mut out = Vec::new();
        let mut stack = vec![root];
        while let Some(n) = stack.pop() {
            out.extend(n.block_id().map(String::from));
            stack.extend(n.content.iter().rev());
        }
        out
    }

    fn ids(root: &Node) -> HashSet<String> {
        ordered_ids(root).into_iter().collect()
    }

    /// `deleted` is exactly the read's ids no element carries after the write; every kept entry is on the page; every
    /// stored id the page held before that `next` lacks is kept, or inside a kept unknown element (`unknown_covers`).
    fn truth(
        w: &Written,
        before: &Before,
        after: &[Placed],
        next: &HashSet<String>,
    ) -> Result<(), String> {
        let now = carried(after);
        let gone: Vec<String> = before
            .ids
            .iter()
            .filter(|id| !now.contains(*id))
            .cloned()
            .collect();
        if w.deleted != gone {
            return Err(format!(
                "deleted {:?}, but the page lost {gone:?}\n{w:?}",
                w.deleted
            ));
        }
        if let Some(k) = w.kept.iter().find(|k| !on_page(k, &now, after)) {
            return Err(format!("kept {k:?} is not on the page\n{w:?}"));
        }
        renamed(w, before, after, next)?;
        let covered = unknown_covers(w, before, (after, &now))?;
        let kept: HashSet<&str> = w.kept.iter().map(|k| k.id.as_str()).collect();
        let outside = after
            .iter()
            .filter(|p| !covered.contains(p.path.as_slice()));
        let stayed = outside
            .filter_map(|p| p.stored.as_deref())
            .filter(|g| before.carried.contains(*g));
        let missed: Vec<&str> = stayed
            .filter(|g| !next.contains(*g) && !kept.contains(g))
            .collect();
        if missed.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "on the page, not in next, not kept: {missed:?}\n{w:?}"
            ))
        }
    }

    /// Ruled: a kept unknown element's entry covers all inside it. No entry names only elements inside one; no id stored
    /// inside an unknown element before is deleted, and all of them stay. Returns the paths it covers.
    fn unknown_covers<'a>(
        w: &Written,
        before: &Before,
        (after, now): (&'a [Placed], &HashSet<String>),
    ) -> Result<HashSet<&'a [usize]>, String> {
        let kept = |p: &&Placed| w.kept.iter().any(|k| names(p, &k.id));
        let outer: Vec<&[usize]> = after
            .iter()
            .filter(|p| unknown(&p.tag))
            .filter(kept)
            .map(|p| &p.path[..])
            .collect();
        let inner: HashSet<&[usize]> = within(after, &outer).map(|p| p.path.as_slice()).collect();
        let listed = |k: &&Kept| {
            after
                .iter()
                .filter(|p| names(p, &k.id))
                .all(|p| inner.contains(p.path.as_slice()))
        };
        if let Some(k) = w.kept.iter().find(listed) {
            return Err(format!(
                "kept {k:?} is inside a kept unknown element\n{w:?}"
            ));
        }
        if let Some(d) = w.deleted.iter().find(|d| before.inner.contains(*d)) {
            return Err(format!(
                "deleted {d}, stored inside an unknown element\n{w:?}"
            ));
        }
        match before.inner.iter().find(|g| !now.contains(*g)) {
            Some(g) => Err(format!(
                "{g}, stored inside an unknown element, left the page\n{w:?}"
            )),
            None => Ok(inner),
        }
    }

    /// A kept id `next` also holds is a holder kept in place whose moved or retyped copy the write gave a fresh id:
    /// as many as the page has fresh ids (stored, not in `next`, not on the page before).
    fn renamed(
        w: &Written,
        before: &Before,
        after: &[Placed],
        next: &HashSet<String>,
    ) -> Result<(), String> {
        let both: Vec<&str> = w
            .kept
            .iter()
            .map(|k| k.id.as_str())
            .filter(|id| next.contains(*id))
            .collect();
        let stored = after.iter().filter_map(|p| p.stored.as_deref());
        let fresh: Vec<&str> = stored
            .filter(|g| !next.contains(*g) && !before.carried.contains(*g))
            .collect();
        if both.len() == fresh.len() {
            Ok(())
        } else {
            Err(format!(
                "kept ids next holds {both:?}, fresh ids {fresh:?}\n{w:?}"
            ))
        }
    }

    /// An entry names an element on the page: by an id it carries, or by its handle's tag and path.
    fn on_page(k: &Kept, now: &HashSet<String>, after: &[Placed]) -> bool {
        now.contains(&k.id) || after.iter().any(|p| by_handle(p, &k.id))
    }

    /// `<tag>@<i.j.k>` (`Damage` handle of an element without a block id) names `p`.
    fn by_handle(p: &Placed, id: &str) -> bool {
        let Some((tag, at)) = id.rsplit_once('@') else {
            return false;
        };
        let path: Result<Vec<usize>, _> = at.split('.').map(str::parse).collect();
        p.tag == tag && path.is_ok_and(|path| path == p.path)
    }

    // --- The oracle: `Written` read from the page ---

    /// The class, mechanically: kept ids the read before the write held (so the write reduced them) that the read
    /// after it leaves out (its fit dropped a holder, and the oracle never walks into it).
    fn witnesses(w: &Written, before: &Before, read: &HashSet<String>) -> HashSet<String> {
        let was: HashSet<&str> = before.ids.iter().map(String::as_str).collect();
        w.kept
            .iter()
            .map(|k| &k.id)
            .filter(|id| was.contains(id.as_str()) && !read.contains(*id))
            .cloned()
            .collect()
    }

    fn same_as_oracle(got: &Written, want: &Written) -> Result<(), String> {
        if got.kept == want.kept && got.attrs_replaced == want.attrs_replaced {
            return Ok(());
        }
        Err(format!(
            "Written differs\nby reading: {want:?}\nfrom write: {got:?}"
        ))
    }

    /// In the class: the oracle's kept ids, in its order, with equal reasons (`same_why`), and every other entry inside
    /// a left-out holder.
    fn covers_oracle(
        got: &Written,
        want: &Written,
        (before, after): (&Before, &[Placed]),
        witnesses: &HashSet<String>,
    ) -> Result<(), String> {
        let mut rest = got.kept.iter();
        for k in &want.kept {
            let Some(g) = rest.find(|g| g.id == k.id) else {
                return Err(format!(
                    "kept lacks the oracle's {k:?}\nby reading: {want:?}\nfrom write: {got:?}"
                ));
            };
            same_why(g, k, before, witnesses)
                .map_err(|e| format!("{e}\nby reading: {want:?}\nfrom write: {got:?}"))?;
        }
        let at: HashMap<&[usize], &Placed> = after.iter().map(|p| (p.path.as_slice(), p)).collect();
        let extra = |k: &&Kept| !want.kept.iter().any(|w| w.id == k.id);
        match got
            .kept
            .iter()
            .filter(extra)
            .find(|k| !inside(k, after, &at, witnesses))
        {
            Some(k) => Err(format!(
                "{k:?} is not inside a left-out holder {witnesses:?}\nfrom write: {got:?}"
            )),
            None => Ok(()),
        }
    }

    /// Equal reasons, but on a witness the stored page shows as a textblock holding an inline element the reader cannot
    /// read (`Before::unread_inline`): the oracle says `UnreadBlock` (its read leaves it out), the write `UnreadInline`.
    fn same_why(
        got: &Kept,
        want: &Kept,
        before: &Before,
        witnesses: &HashSet<String>,
    ) -> Result<(), String> {
        let pair = (want.why, got.why) == (KeptWhy::UnreadBlock, KeptWhy::UnreadInline);
        if got.why == want.why
            || (pair && witnesses.contains(&got.id) && before.unread_inline.contains(&got.id))
        {
            return Ok(());
        }
        Err(format!(
            "{} kept as {:?}, the oracle says {:?}",
            got.id, got.why, want.why
        ))
    }

    /// `p` carries `id`, or `id` is its handle.
    fn names(p: &Placed, id: &str) -> bool {
        p.stored.as_deref() == Some(id) || p.read.as_deref() == Some(id) || by_handle(p, id)
    }

    /// True when an element `k` names has an ancestor carrying a witness id.
    fn inside(
        k: &Kept,
        after: &[Placed],
        at: &HashMap<&[usize], &Placed>,
        witnesses: &HashSet<String>,
    ) -> bool {
        let holder = |p: &Placed| {
            p.stored
                .iter()
                .chain(&p.read)
                .any(|id| witnesses.contains(id))
        };
        let up = |p: &&Placed| {
            (1..p.path.len()).any(|n| at.get(&p.path[..n]).is_some_and(|a| holder(a)))
        };
        after.iter().filter(|p| names(p, &k.id)).any(|p| up(&p))
    }

    // --- The Yjs state after the write ---

    /// The two writes left the same Yjs: byte-identical updates (true), or, where yrs encodes formats or map values in
    /// its `HashMaps`' order (not the same twice), updates of one length that decode to the same tree in full (false).
    fn same_yjs(a: (&YDoc, &XmlFragmentRef), b: (&YDoc, &XmlFragmentRef)) -> Result<bool, String> {
        let (ua, ub) = (update(a.0), update(b.0));
        if ua == ub {
            return Ok(true);
        }
        let live = snapshot(a.0, a.1);
        same_tree(
            "the writes left different Yjs (by reading, from write)",
            &live,
            &snapshot(b.0, b.1),
        )?;
        if ua.len() != ub.len() || !live.unordered {
            return Err(
                "the updates differ in bytes, and nothing is encoded in HashMap order".into(),
            );
        }
        same_decoded((&ua, &ub), a.0)?;
        Ok(false)
    }

    /// Each update applied to a fresh doc: the two trees are equal in full.
    fn same_decoded((ua, ub): (&[u8], &[u8]), like: &YDoc) -> Result<(), String> {
        let (da, db) = (fresh_tree(ua, like)?, fresh_tree(ub, like)?);
        same_tree(
            "the updates decode to different trees (by reading, from write)",
            &da,
            &db,
        )
    }

    fn fresh_tree(bytes: &[u8], like: &YDoc) -> Result<Snapshot, String> {
        let (y, f) = decoded(bytes, like)?;
        Ok(snapshot(&y, &f))
    }

    /// `x` and `y` hold the same tree in full, the same clocks and as many deleted units per client (`what` the error).
    fn same_tree(what: &str, x: &Snapshot, y: &Snapshot) -> Result<(), String> {
        if let Some((l, r)) = x.lines.iter().zip(&y.lines).find(|(l, r)| l != r) {
            return Err(format!("{what}\n{l}\n{r}"));
        }
        if x.clocks == y.clocks && x.deleted == y.deleted && x.lines.len() == y.lines.len() {
            return Ok(());
        }
        let (xs, ys) = (
            (&x.clocks, &x.deleted, x.lines.len()),
            (&y.clocks, &y.deleted, y.lines.len()),
        );
        Err(format!(
            "{what}: clocks, deleted units and nodes\n{xs:?}\n{ys:?}"
        ))
    }

    fn update(y: &YDoc) -> Vec<u8> {
        y.transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    fn snapshot(y: &YDoc, f: &XmlFragmentRef) -> Snapshot {
        let txn = y.transact();
        let mut s = Snapshot {
            clocks: txn.state_vector(),
            deleted: deletions(&txn),
            ..Snapshot::default()
        };
        s.walk(&txn, f.children(&txn).collect());
        s
    }

    /// Deleted clock units per client: counted, as a `HashMap` order may permute the clocks of the items one call made.
    fn deletions<T: ReadTxn>(txn: &T) -> BTreeMap<String, u32> {
        let ds = txn.snapshot().delete_set;
        ds.iter()
            .map(|(c, ranges)| {
                (
                    format!("{c:?}"),
                    ranges.iter().map(|r| r.end - r.start).sum(),
                )
            })
            .collect()
    }

    // --- The pages and their edits ---

    fn md(d: &Doc) -> String {
        unread::md(d)
    }

    const WORDS: [&str; 12] = [
        "alpha", "beta", "gamma", "omega", "first", "second", "there", "styled", "inside", "Hello",
        "number", "QzTok",
    ];

    /// `src` with one word it holds (picked at random) replaced.
    fn touch(src: &str, rng: &mut Rng) -> String {
        let held: Vec<&str> = WORDS.iter().copied().filter(|w| src.contains(*w)).collect();
        if held.is_empty() {
            return src.to_string();
        }
        src.replacen(held[rng.below(held.len())], "edited", 1)
    }

    /// The page read `read` edited one way: random JSON edits, or a markdown or HTML round trip touching a word.
    fn edited(read: &Doc, edit: usize, rng: &mut Rng) -> (Doc, Src) {
        match edit % 3 {
            0 => (json_edits(read, rng), Src::Json),
            1 => {
                let text = touch(&md(read), rng);
                (from_markdown_onto(read, &text), Src::Markdown(text))
            }
            _ => {
                let text = touch(&to_html(read, &HtmlOpts::default()), rng);
                (from_html_onto(read, &text), Src::Html(text))
            }
        }
    }

    /// One to four random edits of the document's JSON, each kept when the result still validates.
    fn json_edits(read: &Doc, rng: &mut Rng) -> Doc {
        let mut doc = read.clone();
        for _ in 0..=rng.below(4) {
            let mut v = doc.to_json();
            mutate(&mut v, rng);
            if let Ok(d) = validate(v) {
                doc = d;
            }
        }
        doc
    }

    fn mutate(v: &mut Value, rng: &mut Rng) {
        let nodes = pointers(v);
        let at = nodes[rng.below(nodes.len())].clone();
        match rng.below(6) {
            0 => set_text(v, &nodes, rng),
            1 => set_attr(v, &at),
            2 => drop_child(v, &at, rng),
            3 => move_top(v, rng),
            4 => retype(v, &at),
            _ => reverse_top(v),
        }
    }

    /// JSON pointers of every node, the root (`""`) first.
    fn pointers(v: &Value) -> Vec<String> {
        let mut out = Vec::new();
        let mut stack = vec![(v, String::new())];
        while let Some((n, at)) = stack.pop() {
            for (i, c) in n
                .get("content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .enumerate()
            {
                stack.push((c, format!("{at}/content/{i}")));
            }
            out.push(at);
        }
        out
    }

    fn set_text(v: &mut Value, nodes: &[String], rng: &mut Rng) {
        let texts: Vec<&String> = nodes
            .iter()
            .filter(|p| v.pointer(&format!("{p}/text")).is_some())
            .collect();
        if texts.is_empty() {
            return;
        }
        let at = format!("{}/text", texts[rng.below(texts.len())]);
        if let Some(t) = v.pointer_mut(&at) {
            *t = json!("edited words");
        }
    }

    /// Sets an attr the node's type has (a valid value): what a whole-page write replaces a stored value with.
    fn set_attr(v: &mut Value, at: &str) {
        let Some(n) = v.pointer_mut(at) else { return };
        let set = match n.get("type").and_then(Value::as_str) {
            Some("paragraph" | "heading") => ("textAlign", json!("center")),
            Some("panel") => ("kind", json!("note")),
            Some("codeBlock") => ("language", json!("rust")),
            Some("tableCell" | "tableHeader") => ("colspan", json!(1)),
            Some("column") => ("width", json!(50)),
            Some("image") => ("naturalWidth", json!(640)),
            _ => return,
        };
        n["attrs"][set.0] = set.1;
        if set.0 == "colspan" {
            n["attrs"]["colwidth"] = Value::Null;
        }
    }

    fn drop_child(v: &mut Value, at: &str, rng: &mut Rng) {
        let Some(c) = v
            .pointer_mut(&format!("{at}/content"))
            .and_then(Value::as_array_mut)
        else {
            return;
        };
        if !c.is_empty() {
            c.remove(rng.below(c.len()));
        }
    }

    fn move_top(v: &mut Value, rng: &mut Rng) {
        let Some(c) = v.get_mut("content").and_then(Value::as_array_mut) else {
            return;
        };
        if c.len() > 1 {
            let b = c.remove(rng.below(c.len()));
            c.insert(rng.below(c.len() + 1), b);
        }
    }

    fn retype(v: &mut Value, at: &str) {
        let Some(n) = v.pointer_mut(at) else { return };
        match n.get("type").and_then(Value::as_str) {
            Some("paragraph") => {
                n["type"] = json!("heading");
                n["attrs"]["level"] = json!(2);
            }
            Some("heading") => {
                n["type"] = json!("paragraph");
                if let Some(a) = n.get_mut("attrs").and_then(Value::as_object_mut) {
                    a.remove("level");
                }
            }
            _ => {}
        }
    }

    fn reverse_top(v: &mut Value) {
        if let Some(c) = v.get_mut("content").and_then(Value::as_array_mut) {
            c.reverse();
        }
    }

    /// damaged.rs's page (a linkCard without url, an entityLink without kind and id, an unknown block), `damaged_replace.rs`'s
    /// unknown inline element and raw CSS, and a quote holding an unknown block without an id.
    fn damaged_page(utf16: bool) -> YDoc {
        let (y, f) = ydoc(utf16);
        let mut txn = y.transact_mut();
        let t = &mut txn;
        let h = el(
            t,
            &f,
            "heading",
            &[("blockId", json!("hdamaged01")), ("level", json!(2))],
        );
        h.push_back(t, XmlTextPrelim::new("Status"));
        para(t, &f, &[("blockId", json!("p1aaaaaaaa"))], "first");
        el(t, &f, "linkCard", &[("blockId", json!("lcbad00001"))]);
        let pb = para(t, &f, &[("blockId", json!("pbad000001"))], "hi ");
        el(t, &pb, "entityLink", &[("label", json!("@Ana"))]);
        pb.push_back(t, XmlTextPrelim::new(" there"));
        para(t, &f, &[("blockId", json!("p2aaaaaaaa"))], "second");
        el(t, &f, "futureBlock", &[("blockId", json!("future0001"))]);
        let pe = para(t, &f, &[("blockId", json!("pe00000001"))], "Hello ");
        el(t, &pe, "futureInline", &[("flavor", json!("newer"))])
            .push_back(t, XmlTextPrelim::new("hidden inner"));
        pe.push_back(t, XmlTextPrelim::new("world and more"));
        para(
            t,
            &f,
            &[
                ("blockId", json!("pcss000001")),
                ("textAlign", json!("position:absolute;left:0")),
            ],
            "styled",
        );
        let q = el(t, &f, "blockquote", &[("blockId", json!("bq00000001"))]);
        para(t, &q, &[("blockId", json!("pq00000001"))], "inside");
        el(t, &q, "futureBlock", &[]);
        drop(txn);
        y
    }

    /// `attr_cases/probe.rs`'s page (values out of their rule in blocks, a column, cells and an image; unknown elements),
    /// a table with two clamped cells, and a fixed paragraph holding a fixed status atom and a dead link.
    fn fixed_page(utf16: bool) -> YDoc {
        let (y, f) = ydoc(utf16);
        let mut txn = y.transact_mut();
        let t = &mut txn;
        para(
            t,
            &f,
            &[
                ("blockId", json!("pprobe0001")),
                ("textAlign", json!("left;position:fixed;top:0")),
            ],
            "alpha",
        );
        columns(t, &f);
        let code = el(
            t,
            &f,
            "codeBlock",
            &[
                ("blockId", json!("kprobe0001")),
                ("language", json!("js\" onload=\"x")),
            ],
        );
        code.push_back(t, XmlTextPrelim::new("beta"));
        let panel = el(
            t,
            &f,
            "panel",
            &[
                ("blockId", json!("nprobe0001")),
                ("kind", json!("info\" onmouseover=\"x")),
            ],
        );
        para(t, &panel, &[], "gamma");
        table(t, &f, "tprobe0001", 1);
        table(t, &f, "tprobe0002", 2);
        let img = [
            ("blockId", json!("iprobe0001")),
            ("width", json!("999px;position:fixed")),
            ("naturalWidth", json!(99_999)),
        ];
        el(t, &f, "image", &img);
        let c = el(
            t,
            &f,
            "constructor",
            &[
                ("blockId", json!("uprobe0001")),
                ("style", json!("position:fixed")),
            ],
        );
        para(t, &c, &[], "hidden one");
        el(t, &f, "__proto__", &[("blockId", json!("uprobe0002"))]);
        let p = para(t, &f, &[("blockId", json!("pprobe0002"))], "omega ");
        el(t, &p, "__proto__", &[("class", json!("evil"))]);
        inline_fixes(t, &f);
        drop(txn);
        y
    }

    fn columns(t: &mut TransactionMut<'_>, f: &XmlFragmentRef) {
        let cols = el(t, f, "columns", &[("blockId", json!("cprobe0001"))]);
        let c1 = el(
            t,
            &cols,
            "column",
            &[("width", json!("calc(100%);background:url(javascript:x)"))],
        );
        para(t, &c1, &[], "first");
        let c2 = el(t, &cols, "column", &[("width", json!(50))]);
        para(t, &c2, &[], "second");
    }

    /// A table of one row of three cells, the first `bad` with spans below their minimum (read as clamped).
    fn table(t: &mut TransactionMut<'_>, f: &XmlFragmentRef, id: &str, bad: usize) {
        let table = el(t, f, "table", &[("blockId", json!(id))]);
        let row = el(t, &table, "tableRow", &[]);
        for i in 0..3 {
            let spans = if i < bad {
                vec![("colspan", json!(0)), ("rowspan", json!(-5))]
            } else {
                Vec::new()
            };
            let cell = el(t, &row, "tableCell", &spans);
            para(t, &cell, &[], if i == 0 { "inside" } else { "there" });
        }
    }

    /// A paragraph whose first fix is its status atom's (`tone`), then its own `textAlign`, holding a dead link.
    fn inline_fixes(t: &mut TransactionMut<'_>, f: &XmlFragmentRef) {
        let p = para(
            t,
            f,
            &[
                ("blockId", json!("pinline001")),
                ("textAlign", json!("evil")),
            ],
            "number ",
        );
        el(
            t,
            &p,
            "status",
            &[("text", json!("ok")), ("tone", json!("evil"))],
        );
        let mut attrs = Attrs::new();
        attrs.insert(
            "link".into(),
            Any::from_json(r#"{"href":"javascript:alert(1)"}"#).unwrap_or(Any::Null),
        );
        let run = p.push_back(t, XmlTextPrelim::new(""));
        run.insert_with_attributes(t, 0, "linked words", attrs);
    }

    // --- The cases ---

    /// `edit` 0-2 as in `edited`; 3: random block ops on the read (`unread::run`'s JSON edit).
    fn unread_case(seed: u64, edit: usize) -> Result<Agreed, String> {
        let pg = unread::page(seed, 0xdead)?;
        let mut rng = Rng::new(seed ^ 0xbeef);
        let (next, src) = match edit {
            3 => (ops_edit(&pg.read, &mut rng), Src::Json),
            _ => edited(&pg.read.doc, edit, &mut rng),
        };
        agree(&pg.y, &next, &src, seed)
            .map_err(|e| format!("unread page, seed {seed} edit {edit}: {e}"))
    }

    fn ops_edit(read: &omz_docmodel::PageRead, rng: &mut Rng) -> Doc {
        let ops = opsgen::random_ops(&read.doc, rng);
        apply_to_doc(&read.doc, &read.aliases, &ops).map_or_else(|_| read.doc.clone(), |r| r.0)
    }

    /// One edit of the read of page `y` (`edit` as in `edited`), written both ways.
    fn built_case(y: &YDoc, seed: u64, edit: usize) -> Result<Agreed, String> {
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        let read = read_y(&y.transact(), &f);
        let (next, src) = edited(&read, edit, &mut Rng::new(seed));
        agree(y, &next, &src, seed).map_err(|e| format!("seed {seed} edit {edit}: {e}"))
    }

    /// `one_word`'s write-back: the page read in `format`, its token replaced, written both ways.
    fn one_word_case(seed: u64, format: usize) -> Result<Agreed, String> {
        let d = pages::page(seed)?;
        let (y, _, read) = pages::load(&d, seed % 4 < 2);
        let text = pages::source(&read, format).replace(pages::TOKEN, pages::EDITED);
        let (next, src) = match format {
            0 => (from_markdown_onto(&read, &text), Src::Markdown(text)),
            1 => (from_html_onto(&read, &text), Src::Html(text)),
            _ => (
                validate(serde_json::from_str(&text).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?,
                Src::Json,
            ),
        };
        agree(&y, &next, &src, seed)
            .map_err(|e| format!("one-word page, seed {seed} format {format}: {e}"))
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: cases(192), failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn written_from_the_write_holds_on_unread_pages(seed in any::<u64>(), edit in 0..4usize) {
            let r = unread_case(seed, edit);
            prop_assert!(r.is_ok(), "{}", r.err().unwrap_or_default());
        }

        #[test]
        fn written_from_the_write_holds_on_damaged_pages(seed in any::<u64>(), edit in 0..3usize) {
            let r = built_case(&damaged_page(seed % 2 == 0), seed, edit);
            prop_assert!(r.is_ok(), "damaged page, {}", r.err().unwrap_or_default());
        }

        #[test]
        fn written_from_the_write_holds_on_fixed_attr_pages(seed in any::<u64>(), edit in 0..3usize) {
            let r = built_case(&fixed_page(seed % 2 == 0), seed, edit);
            prop_assert!(r.is_ok(), "fixed-attr page, {}", r.err().unwrap_or_default());
        }

        #[test]
        fn written_from_the_write_holds_on_one_word_pages(seed in any::<u64>(), format in 0..3usize) {
            let r = one_word_case(seed, format);
            prop_assert!(r.is_ok(), "{}", r.err().unwrap_or_default());
        }
    }

    /// How many cases named something in each part of `Written`, were refused, were in the class, or took the `HashMap`
    /// order branch of `same_yjs` (`hashmap_order`: updates differing in bytes, each decoded and compared in full).
    #[derive(Debug, Default)]
    struct Tally {
        cases: usize,
        kept: usize,
        replaced: usize,
        deleted: usize,
        refused: usize,
        class: usize,
        hashmap_order: usize,
    }

    impl Tally {
        fn add(&mut self, r: Result<Agreed, String>) {
            let a = r.unwrap_or_else(|e| panic!("{e}"));
            self.cases += 1;
            self.class += usize::from(a.class);
            self.hashmap_order += usize::from(!a.bytes);
            match a.outcome {
                Ok(w) => {
                    self.kept += usize::from(!w.kept.is_empty());
                    self.replaced += usize::from(!w.attrs_replaced.is_empty());
                    self.deleted += usize::from(!w.deleted.is_empty());
                }
                Err(_) => self.refused += 1,
            }
        }
    }

    /// The generated cases hold while exercising every part of `Written`, the refusals, and byte-identical updates.
    #[test]
    fn the_generated_cases_name_kept_replaced_and_deleted_blocks_and_refuse() {
        let mut t = Tally::default();
        for seed in 0..u64::from(cases(16)) {
            for edit in 0..4 {
                t.add(unread_case(seed, edit));
            }
            for edit in 0..3 {
                t.add(built_case(&damaged_page(seed % 2 == 0), seed, edit));
                t.add(built_case(&fixed_page(seed % 2 == 0), seed, edit));
            }
        }
        eprintln!("{t:?}");
        assert!(
            t.kept > 0 && t.replaced > 0 && t.deleted > 0 && t.refused > 0,
            "{t:?}"
        );
        assert!(t.hashmap_order < t.cases, "{t:?}");
    }

    /// A copy of `y` given a paragraph of text with eight formats, the eighth a map of seven keys, values made of `v`.
    fn formatted(y: &YDoc, v: &str) -> (YDoc, XmlFragmentRef) {
        let (c, f) = copy(y).unwrap_or_else(|e| panic!("{e}"));
        let keys = ["k1", "k2", "k3", "k4", "k5", "k6", "k7"];
        let value = |k: &str| Any::String(Arc::from(format!("{k}{v}")));
        let map: HashMap<String, Any> = keys.iter().map(|k| (k.to_string(), value(k))).collect();
        let mut formats: Attrs = keys.iter().map(|k| (Arc::from(*k), value(k))).collect();
        formats.insert("link".into(), Any::Map(Arc::new(map)));
        let mut txn = c.transact_mut();
        let p = el(&mut txn, &f, "paragraph", &[]);
        p.push_back(&mut txn, XmlTextPrelim::new(""))
            .insert_with_attributes(&mut txn, 0, "words", formats);
        drop(txn);
        (c, f)
    }

    /// Two copies given the same formatted text encode it in their `HashMaps`' order: `same_yjs` takes that branch and
    /// passes them; the decoded comparison fails a copy with other values.
    #[test]
    fn updates_differing_in_hashmap_order_are_compared_by_their_decoded_trees() {
        let (y, _) = ydoc(false);
        let (a, b, c) = (formatted(&y, "x"), formatted(&y, "x"), formatted(&y, "z"));
        assert_eq!(same_yjs((&a.0, &a.1), (&b.0, &b.1)), Ok(false));
        let r = same_decoded((&update(&a.0), &update(&c.0)), &a.0);
        assert!(
            r.is_err_and(|e| e.starts_with("the updates decode to different trees")),
            "other values passed"
        );
    }

    /// Moving a fixed block re-creates it (its stored value replaced); setting another attr of a block whose first fix
    /// is its status atom's leaves that fix; both ways say the same.
    #[test]
    fn a_moved_fixed_block_is_named_and_a_block_keeping_its_first_fix_is_not() {
        let y = fixed_page(false);
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        let mut v = read_y(&y.transact(), &f).to_json();
        let moved = v["content"].as_array_mut().map_or_default(|c| c.remove(0));
        v["content"]
            .as_array_mut()
            .into_iter()
            .for_each(|c| c.push(moved.clone()));
        let at = v["content"].as_array().map_or(0, |c| {
            c.iter()
                .position(|b| b["attrs"]["blockId"] == "pinline001")
                .unwrap_or(0)
        });
        v["content"][at]["attrs"]["textAlign"] = json!("center");
        let next = validate(v).unwrap_or_else(|e| panic!("{e}"));
        let a = agree(&y, &next, &Src::Json, 7).unwrap_or_else(|e| panic!("{e}"));
        let w = a.outcome.unwrap_or_else(|e| panic!("{e}"));
        let named: Vec<(&str, &str)> = w
            .attrs_replaced
            .iter()
            .map(|a| (a.id.as_str(), a.attr.as_str()))
            .collect();
        assert_eq!(named, [("pprobe0001", "textAlign")], "{w:?}");
    }

    // --- The class, pinned ---

    /// Case `edit` of unread page `seed`: the write-derived `Written` (checked by `agree`, in the class), the oracle's
    /// on a copy, and what the raw scan says of the oracle's.
    fn pinned(seed: u64, edit: usize) -> (Written, Written, Result<(), String>) {
        let a = unread_case(seed, edit).unwrap_or_else(|e| panic!("{e}"));
        assert!(a.class, "seed {seed} edit {edit} is no longer in the class");
        let pg = unread::page(seed, 0xdead).unwrap_or_else(|e| panic!("{e}"));
        let mut rng = Rng::new(seed ^ 0xbeef);
        let next = if edit == 3 {
            ops_edit(&pg.read, &mut rng)
        } else {
            edited(&pg.read.doc, edit, &mut rng).0
        };
        let before = Before::of(&pg.y).unwrap_or_else(|e| panic!("{e}"));
        let (y, f) = copy(&pg.y).unwrap_or_else(|e| panic!("{e}"));
        seed_new_block_ids(Some(seed));
        let want = write_y_checked_by_reading(&mut y.transact_mut(), &f, &next, WriteSource::Json);
        seed_new_block_ids(None);
        let want = want.unwrap_or_else(|e| panic!("{e:?}"));
        let after = scan(&y).unwrap_or_else(|e| panic!("{e}"));
        let oracle = truth(&want, &before, &after, &ids(next.root()));
        (a.outcome.unwrap_or_else(|e| panic!("{e:?}")), want, oracle)
    }

    fn kept_ids(w: &Written) -> HashSet<&str> {
        w.kept.iter().map(|k| k.id.as_str()).collect()
    }

    /// The mutation row for a `deleted` naming ids still on the page: block ops drop b21's first paragraph, the read after
    /// leaves out holder b12, b18-b20 stay in it; the write keeps them, and `truth()` rejects the oracle deleting them.
    #[test]
    fn holders_inside_a_holder_the_fit_leaves_out_are_kept_not_deleted() {
        let (got, want, oracle) = pinned(5_063_972_783_512_011_329, 3);
        let e = oracle.err().unwrap_or_default();
        let (listed, lost) = e.split_once(", but the page lost ").unwrap_or_default();
        let lost = lost.lines().next().unwrap_or_default();
        assert!(
            listed.starts_with("deleted ["),
            "truth() did not reject the oracle's deleted: {e:?}"
        );
        let nested = ["b0000018x", "b0000019x", "b0000020x"];
        let kept = kept_ids(&got);
        for id in nested {
            assert!(
                listed.contains(id) && !lost.contains(id),
                "the oracle's deleted {id} is not on the page: {e}"
            );
            assert!(
                kept.contains(id) && !got.deleted.iter().any(|d| d == id),
                "{id}: {got:?}"
            );
            assert!(
                want.deleted.iter().any(|d| d == id) && !kept_ids(&want).contains(id),
                "{id}: {want:?}"
            );
        }
        assert!(
            kept.contains("b0000012x") && kept_ids(&want).contains("b0000012x"),
            "{got:?}"
        );
    }

    /// A JSON edit reduces listItem b56 to its holder panel b54, which the read after the write then leaves out: what
    /// the write kept inside b54 is listed too (the oracle stops at b54); nothing is deleted.
    #[test]
    fn everything_kept_inside_a_holder_the_fit_leaves_out_is_listed() {
        let (got, want, oracle) = pinned(9, 0);
        assert!(
            oracle.is_err_and(|e| e.contains("fresh ids")),
            "the oracle's Written passes the raw scan"
        );
        let walked: HashSet<&str> = ["b0000057x", "b0000056x", "b0000054x"].into();
        assert_eq!(kept_ids(&want), walked, "{want:?}");
        let inside = [
            "b0000053x",
            "b0000041x",
            "b0000011x",
            "fut000002",
            "lcb000001",
            "fut000000",
        ];
        let kept = kept_ids(&got);
        assert!(
            walked.iter().chain(&inside).all(|id| kept.contains(id)),
            "{got:?}"
        );
        assert!(got.deleted.is_empty() && want.deleted.is_empty(), "{got:?}");
    }

    /// The write reduces paragraph b8 of unread page `seed`, the read after it leaves b8 out, and the stored page shows
    /// b8 holding an inline element the reader does not understand: the oracle says `UnreadBlock`, the write `UnreadInline`.
    fn textblock_witness(seed: u64, edit: usize) {
        let (got, want, oracle) = pinned(seed, edit);
        assert!(oracle.is_ok(), "{oracle:?}");
        let why = |w: &Written| w.kept.iter().find(|k| k.id == "b0000008x").map(|k| k.why);
        assert_eq!(
            (why(&got), why(&want)),
            (Some(KeptWhy::UnreadInline), Some(KeptWhy::UnreadBlock)),
            "{got:?}"
        );
        let pg = unread::page(seed, 0xdead).unwrap_or_else(|e| panic!("{e}"));
        assert!(
            Before::of(&pg.y).is_ok_and(|b| b.unread_inline.contains("b0000008x")),
            "seed {seed}"
        );
    }

    #[test]
    fn seed_555_json_a_textblock_the_fit_leaves_out_is_kept_for_its_unread_inline() {
        textblock_witness(555, 0);
    }

    #[test]
    fn seed_16654938496673106127_ops_a_textblock_the_fit_leaves_out_is_kept_for_its_unread_inline()
    {
        textblock_witness(16_654_938_496_673_106_127, 3);
    }

    /// Mutation: a plain-text paragraph the write deleted, labelled `UnreadInline` against the oracle's `UnreadBlock`, fails
    /// the reason check; paragraph pbad000001, which holds an entityLink without its required kind, passes it.
    #[test]
    fn unread_inline_is_excused_only_for_a_textblock_the_stored_page_shows_holding_an_unread_element()
     {
        let y = damaged_page(false);
        let before = Before::of(&y).unwrap_or_else(|e| panic!("{e}"));
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        let mut v = read_y(&y.transact(), &f).to_json();
        v["content"]
            .as_array_mut()
            .into_iter()
            .for_each(|c| c.retain(|b| b["attrs"]["blockId"] != "p1aaaaaaaa"));
        let next = validate(v).unwrap_or_else(|e| panic!("{e}"));
        let w = agree(&y, &next, &Src::Json, 3)
            .unwrap_or_else(|e| panic!("{e}"))
            .outcome
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(w.deleted, ["p1aaaaaaaa"], "{w:?}");
        let label = |id: &str, why: KeptWhy| Written {
            kept: vec![Kept { id: id.into(), why }],
            ..Written::default()
        };
        let forged = |id: &str| {
            let witnesses: HashSet<String> = [id.to_string()].into();
            let (got, want) = (
                label(id, KeptWhy::UnreadInline),
                label(id, KeptWhy::UnreadBlock),
            );
            covers_oracle(&got, &want, (&before, &[]), &witnesses)
        };
        assert!(
            forged("p1aaaaaaaa").is_err_and(|e| e.contains("kept as UnreadInline")),
            "the plain paragraph passed"
        );
        assert!(forged("pbad000001").is_ok(), "{:?}", forged("pbad000001"));
    }

    /// Mutation: a JSON write drops p1aaaaaaaa and p2aaaaaaaa, and its `Written`, deleting both, passes the raw scan;
    /// with p2aaaaaaaa taken out of its `deleted`, it fails it.
    #[test]
    fn a_written_whose_deleted_omits_an_id_the_page_lost_fails_the_raw_scan() {
        let y = damaged_page(false);
        let before = Before::of(&y).unwrap_or_else(|e| panic!("{e}"));
        let next = without(&y, &["p1aaaaaaaa", "p2aaaaaaaa"]);
        let (c, cf) = copy(&y).unwrap_or_else(|e| panic!("{e}"));
        let w = write_seeded((&c, &cf), &next, &Src::Json, 4).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(w.deleted, ["p1aaaaaaaa", "p2aaaaaaaa"], "{w:?}");
        let after = scan(&c).unwrap_or_else(|e| panic!("{e}"));
        let check = |w: &Written| truth(w, &before, &after, &ids(next.root()));
        assert!(check(&w).is_ok(), "{:?}", check(&w));
        let mut forged = w;
        forged.deleted.retain(|d| d != "p2aaaaaaaa");
        let lost = r#"deleted ["p1aaaaaaaa"], but the page lost ["p1aaaaaaaa", "p2aaaaaaaa"]"#;
        assert!(
            check(&forged).is_err_and(|e| e.starts_with(lost)),
            "{:?}",
            check(&forged)
        );
    }

    /// The read of page `y` without its top-level blocks `dropped`.
    fn without(y: &YDoc, dropped: &[&str]) -> Doc {
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        let mut v = read_y(&y.transact(), &f).to_json();
        let keep = |b: &Value| !dropped.iter().any(|d| b["attrs"]["blockId"] == *d);
        v["content"]
            .as_array_mut()
            .into_iter()
            .for_each(|c| c.retain(keep));
        validate(v).unwrap_or_else(|e| panic!("{e}"))
    }

    // --- An unknown element holding blocks with stored ids ---

    const OUTER: [&str; 2] = ["fut0000001", "fut0000002"];
    const INNER: [&str; 4] = ["pinner0001", "qinner0001", "pinner0002", "pinner0003"];

    /// Unknown fut0000001 (a formatted paragraph, a blockquote with a paragraph) and fut0000002, inside blockquote
    /// qouter0001, hold blocks with stored ids (`INNER`), between plain paragraphs.
    fn unknown_holder_page() -> YDoc {
        let (y, f) = ydoc(false);
        let mut txn = y.transact_mut();
        let t = &mut txn;
        para(t, &f, &[("blockId", json!("pouter0001"))], "alpha before");
        let u = el(
            t,
            &f,
            "futureBlock",
            &[("blockId", json!("fut0000001")), ("flavor", json!("newer"))],
        );
        let p = para(
            t,
            &u,
            &[
                ("blockId", json!("pinner0001")),
                ("textAlign", json!("center")),
            ],
            "inner ",
        );
        let mut formats = Attrs::new();
        formats.insert("bold".into(), Any::Bool(true));
        formats.insert(
            "link".into(),
            Any::from_json(r#"{"href":"https://a.example"}"#).unwrap_or(Any::Null),
        );
        p.push_back(t, XmlTextPrelim::new(""))
            .insert_with_attributes(t, 0, "formatted words", formats);
        let q = el(t, &u, "blockquote", &[("blockId", json!("qinner0001"))]);
        para(t, &q, &[("blockId", json!("pinner0002"))], "deeper words");
        let quote = el(t, &f, "blockquote", &[("blockId", json!("qouter0001"))]);
        para(
            t,
            &quote,
            &[("blockId", json!("pquote0001"))],
            "gamma quoted",
        );
        let u2 = el(
            t,
            &quote,
            "futureBlock",
            &[("blockId", json!("fut0000002"))],
        );
        para(t, &u2, &[("blockId", json!("pinner0003"))], "held words");
        para(t, &f, &[("blockId", json!("pouter0002"))], "omega after");
        drop(txn);
        y
    }

    /// Agent writes of the page's read, which leaves both unknown elements out: markdown and HTML touching a word, and
    /// JSON dropping pouter0001 and the blockquote around fut0000002.
    fn unknown_writes(y: &YDoc) -> Vec<(Doc, Src)> {
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        let read = read_y(&y.transact(), &f);
        let text = md(&read).replacen("alpha", "edited", 1);
        let html = to_html(&read, &HtmlOpts::default()).replacen("omega", "edited", 1);
        let json = without(y, &["pouter0001", "qouter0001"]);
        let md_write = (from_markdown_onto(&read, &text), Src::Markdown(text));
        vec![
            md_write,
            (from_html_onto(&read, &html), Src::Html(html)),
            (json, Src::Json),
        ]
    }

    /// The element storing block id `id`, any depth.
    fn by_stored_id(y: &YDoc, id: &str) -> Option<XmlElementRef> {
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        let txn = y.transact();
        let mut stack = child_elements(&txn, &f);
        while let Some(e) = stack.pop() {
            if stored_id(&txn, &e).as_deref() == Some(id) {
                return Some(e);
            }
            stack.extend(child_elements(&txn, &e));
        }
        None
    }

    /// The element storing `id`: its XML string and its tree in full (item ids, tags, attributes, formatted text).
    fn subtree(y: &YDoc, id: &str) -> Option<(String, Vec<String>)> {
        let e = by_stored_id(y, id)?;
        let txn = y.transact();
        let mut s = Snapshot::default();
        s.walk(&txn, vec![XmlOut::Element(e.clone())]);
        Some((e.get_string(&txn), s.lines))
    }

    /// Counts the changes any transaction makes inside the elements storing `ids`.
    fn watch(y: &YDoc, ids: &[&str]) -> Arc<AtomicUsize> {
        let hits = Arc::new(AtomicUsize::new(0));
        for e in ids.iter().filter_map(|id| by_stored_id(y, id)) {
            let h = Arc::clone(&hits);
            e.observe_deep("written_equiv", move |_, _| {
                h.fetch_add(1, Ordering::SeqCst);
            });
        }
        hits
    }

    /// `next` written both ways by `agree`, then once more on a watched copy: the `OUTER` elements are unchanged (XML,
    /// tree in full, no change event), and the same `Written` listing an `INNER` id fails the raw scan.
    fn kept_whole(y: &YDoc, (next, src): (&Doc, &Src), seed: u64) -> Written {
        let agreed = agree(y, next, src, seed).unwrap_or_else(|e| panic!("{e}"));
        let before = Before::of(y).unwrap_or_else(|e| panic!("{e}"));
        let (c, cf) = copy(y).unwrap_or_else(|e| panic!("{e}"));
        let trees: Vec<_> = OUTER.iter().map(|id| subtree(&c, id)).collect();
        let hits = watch(&c, &OUTER);
        let w = write_seeded((&c, &cf), next, src, seed).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(Ok(&w), agreed.outcome.as_ref(), "the watched write differs");
        let now: Vec<_> = OUTER.iter().map(|id| subtree(&c, id)).collect();
        assert!(
            trees.iter().all(Option::is_some) && trees == now,
            "{trees:#?}\n{now:#?}"
        );
        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "the write changed something inside {OUTER:?}"
        );
        let after = scan(&c).unwrap_or_else(|e| panic!("{e}"));
        let mut forged = w.clone();
        forged.kept.push(Kept {
            id: INNER[2].into(),
            why: KeptWhy::UnreadBlock,
        });
        let r = truth(&forged, &before, &after, &ids(next.root()));
        assert!(
            r.is_err_and(|e| e.contains("inside a kept unknown element")),
            "a listed inner id passed the raw scan"
        );
        w
    }

    /// Ruled: an unknown element's kept entry covers all inside it. Every agent write leaves fut0000001 and fut0000002
    /// byte for byte, keeps both as Unknown, and neither lists nor deletes an id stored inside them.
    #[test]
    fn an_unknown_element_is_kept_whole_and_the_ids_inside_it_are_neither_listed_nor_deleted() {
        let y = unknown_holder_page();
        assert!(unknown("futureBlock"), "futureBlock is in the schema");
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        let read = ids(read_y(&y.transact(), &f).root());
        assert!(
            OUTER.iter().chain(&INNER).all(|id| !read.contains(*id)),
            "the read holds an unknown element: {read:?}"
        );
        let mut deleted = Vec::new();
        for (seed, (next, src)) in (1..).zip(unknown_writes(&y)) {
            let w = kept_whole(&y, (&next, &src), seed);
            let unknown: Vec<&str> = w
                .kept
                .iter()
                .filter(|k| k.why == KeptWhy::Unknown)
                .map(|k| k.id.as_str())
                .collect();
            assert_eq!(unknown, OUTER, "{w:?}");
            let named =
                |id: &&str| w.kept.iter().any(|k| k.id == *id) || w.deleted.iter().any(|d| d == id);
            assert!(!INNER.iter().any(named), "{w:?}");
            deleted.push(w.deleted);
        }
        assert_eq!(
            deleted,
            [
                vec![],
                vec![],
                vec!["pouter0001".to_string(), "pquote0001".into()]
            ]
        );
    }
}
