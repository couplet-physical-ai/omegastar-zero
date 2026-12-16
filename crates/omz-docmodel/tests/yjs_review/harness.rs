//! One generated case: a valid document written to Yjs, one edit (block ops, or a whole-document write as JSON,
//! markdown or HTML), then the checks: the read equals the model, validates, and kept ids keep their Yjs items.
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(clippy::similar_names, reason = "short names in generated test cases")]
use super::generate::{Gen, Rng};
use super::opsgen::{check_applied, random_ops};
use omz_docmodel::{
    Doc, FRAGMENT, HtmlOpts, MarkdownOpts, Node, apply_ops, apply_to_doc, from_html,
    from_html_onto, from_markdown, from_markdown_onto, read_full, read_y, to_html,
    to_markdown_with, validate, write_y,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use yrs::branch::Branch;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{Doc as YDoc, OffsetKind, Options, ReadTxn, Transact, Xml, XmlFragmentRef};

pub(crate) const EDITS: [&str; 6] = [
    "ops",
    "json",
    "markdown_onto",
    "html_onto",
    "markdown_fresh",
    "html_fresh",
];

pub(crate) struct Case {
    pub y: YDoc,
    pub frag: XmlFragmentRef,
}

pub(crate) fn ydoc(utf16: bool) -> (YDoc, XmlFragmentRef) {
    let offset_kind = if utf16 {
        OffsetKind::Utf16
    } else {
        OffsetKind::Bytes
    };
    let y = YDoc::with_options(Options {
        offset_kind,
        ..Options::default()
    });
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    (y, frag)
}

/// A generated document for `seed`, written to a fresh Yjs doc and read back exactly.
pub(crate) fn start(seed: u64) -> Result<(YDoc, XmlFragmentRef, Doc), String> {
    let mut g = Gen::new(seed, 'b');
    let d0 = validate(g.doc())
        .map_err(|e| format!("seed {seed}: generator made an invalid doc: {e}"))?;
    let (y, frag) = ydoc(seed.is_multiple_of(2));
    write_y(&mut y.transact_mut(), &frag, &d0);
    let back = read_y(&y.transact(), &frag);
    if back != d0 {
        return Err(format!(
            "seed {seed}: the written doc does not read back\n{}",
            diff(&d0, &back)
        ));
    }
    Ok((y, frag, d0))
}

/// Runs case (`seed`, `edit`) and checks it; `Ok(None)` when the ops were refused (checked to write nothing).
pub(crate) fn run(seed: u64, edit: usize) -> Result<Option<Case>, String> {
    let (y, frag, d0) = start(seed)?;
    let before = items(&y, &frag);
    let mut rng = Rng::new(seed ^ 0x5eed);
    let Some(expected) = edit_doc(&y, &frag, &d0, edit, &mut rng)? else {
        return Ok(None);
    };
    let after = read_y(&y.transact(), &frag);
    let tag = format!("seed {seed} edit {}", EDITS[edit]);
    let known: HashSet<String> = before.keys().cloned().collect();
    if canon(&after, &known) != canon(&expected, &known) {
        return Err(format!(
            "{tag}: read_y after the write differs from the model\n{}",
            diff(&expected, &after)
        ));
    }
    validate(after.to_json()).map_err(|e| format!("{tag}: the read does not validate: {e}"))?;
    kept_items(&before, &items(&y, &frag), &expected).map_err(|e| format!("{tag}: {e}"))?;
    Ok(Some(Case { y, frag }))
}

fn edit_doc(
    y: &YDoc,
    frag: &XmlFragmentRef,
    d0: &Doc,
    edit: usize,
    rng: &mut Rng,
) -> Result<Option<Doc>, String> {
    let next = match edit {
        0 => return ops_case(y, frag, d0, rng),
        1 => model_edit(d0, rng),
        2 => from_markdown_onto(d0, &touch(&md(d0), rng)),
        3 => from_html_onto(d0, &touch(&to_html(d0, &HtmlOpts::default()), rng)),
        4 => from_markdown(&touch(&md(d0), rng)),
        _ => from_html(&touch(&to_html(d0, &HtmlOpts::default()), rng)),
    };
    write_y(&mut y.transact_mut(), frag, &next);
    Ok(Some(next))
}

/// Random block ops through `apply_ops`, compared with the same ops on the model (`apply_to_doc`).
fn ops_case(
    y: &YDoc,
    frag: &XmlFragmentRef,
    d0: &Doc,
    rng: &mut Rng,
) -> Result<Option<Doc>, String> {
    let ops = random_ops(d0, rng);
    let read = read_full(&y.transact(), frag);
    let model = apply_to_doc(&read.doc, &read.aliases, &ops);
    let sv = y.transact().state_vector();
    let real = apply_ops(&mut y.transact_mut(), frag, &ops);
    match (model, real) {
        (Err(a), Err(b)) if same_error(&a, &b) => {
            let unchanged = y.transact().state_vector() == sv;
            if unchanged {
                Ok(None)
            } else {
                Err(format!("refused ops {ops:?} still wrote to Yjs"))
            }
        }
        (Ok((doc, a)), Ok(b))
            if a.applied == b.applied && a.block_ids.len() == b.block_ids.len() =>
        {
            check_applied(&read.doc, &doc, &ops, &a)?;
            check_applied(&read.doc, &read_y(&y.transact(), frag), &ops, &b)?;
            Ok(Some(doc))
        }
        (m, r) => Err(format!("ops {ops:?}: model {m:?} vs apply_ops {r:?}")),
    }
}

/// Same error, ignoring `nearest` (it may list blocks the batch inserted with random ids).
fn same_error(a: &omz_docmodel::OpError, b: &omz_docmodel::OpError) -> bool {
    let strip = |e: &omz_docmodel::OpError| {
        let mut v = serde_json::to_value(e).unwrap_or_default();
        v.as_object_mut().map(|o| o.remove("nearest"));
        v
    };
    strip(a) == strip(b)
}

/// The document after random ops on the model only (a whole-document JSON write).
fn model_edit(d0: &Doc, rng: &mut Rng) -> Doc {
    let ops = random_ops(d0, rng);
    match apply_to_doc(d0, &HashMap::new(), &ops) {
        Ok((d, _)) => d,
        Err(_) => d0.clone(),
    }
}

fn md(d: &Doc) -> String {
    to_markdown_with(
        d,
        &MarkdownOpts {
            block_ids: true,
            ..MarkdownOpts::default()
        },
    )
}

/// Changes one generated word in a serialized document (markdown or HTML), if any occurs.
fn touch(src: &str, rng: &mut Rng) -> String {
    let words = ["alpha", "beta", "gamma", "omega", "Ship", "now"];
    let start = rng.below(words.len());
    for k in 0..words.len() {
        let w = words[(start + k) % words.len()];
        if src.contains(w) {
            return src.replacen(w, &format!("{w}{}", rng.below(90)), 1);
        }
    }
    src.to_string()
}

/// blockId → (node type, parent element's Yjs item, Yjs item) for every element storing one.
pub(crate) fn items(y: &YDoc, frag: &XmlFragmentRef) -> HashMap<String, (String, String, String)> {
    let txn = y.transact();
    let mut out = HashMap::new();
    walk(&txn, frag, "doc", &mut out);
    out
}

fn walk<T: ReadTxn, F: XmlFragment>(
    txn: &T,
    parent: &F,
    owner: &str,
    out: &mut HashMap<String, (String, String, String)>,
) {
    for c in parent.children(txn) {
        let XmlOut::Element(e) = c else { continue };
        let id = e.get_attribute(txn, "blockId").map(|v| v.to_string(txn));
        let item = item_of(&e);
        if let Some(id) = &id {
            out.entry(id.clone())
                .or_insert((e.tag().to_string(), owner.to_string(), item.clone()));
        }
        walk(txn, &e, &item, out);
    }
}

/// Every block id that names a block before and after (same type, same parent element) names the same Yjs item.
fn kept_items(
    before: &HashMap<String, (String, String, String)>,
    after: &HashMap<String, (String, String, String)>,
    expected: &Doc,
) -> Result<(), String> {
    for (id, (kind, parent, item)) in before {
        let Some((k2, p2, i2)) = after.get(id) else {
            continue;
        };
        if expected.find_block(id).is_some() && k2 == kind && p2 == parent && i2 != item {
            return Err(format!(
                "block `{id}` ({kind}) kept its id but its Yjs element was recreated"
            ));
        }
    }
    Ok(())
}

/// The document as JSON with ids not in `known` (drawn at random for new blocks) renamed in document order.
pub(crate) fn canon(d: &Doc, known: &HashSet<String>) -> Value {
    canon_json(d.to_json(), known)
}

/// `canon` of a node tree as JSON.
pub(crate) fn canon_json(mut v: Value, known: &HashSet<String>) -> Value {
    fn walk(v: &mut Value, known: &HashSet<String>, n: &mut usize) {
        if let Some(id) = v.pointer_mut("/attrs/blockId")
            && id.as_str().is_some_and(|s| !known.contains(s))
        {
            *n += 1;
            *id = Value::String(format!("fresh{n}"));
        }
        if let Some(Value::Array(kids)) = v.get_mut("content") {
            for k in kids.iter_mut() {
                walk(k, known, n);
            }
        }
    }
    walk(&mut v, known, &mut 0);
    v
}

/// The first differing top-level block of two documents, for failure messages.
pub(crate) fn diff(want: &Doc, got: &Doc) -> String {
    let show =
        |n: Option<&Node>| n.map_or_default(|n| serde_json::to_string(n).unwrap_or_default());
    let k = (0..want.blocks().len().max(got.blocks().len()))
        .find(|&i| want.blocks().get(i) != got.blocks().get(i))
        .unwrap_or(0);
    format!(
        "block {k}\nwant {}\ngot  {}",
        show(want.blocks().get(k)),
        show(got.blocks().get(k))
    )
}

/// The element's Yjs item id, as text.
pub(crate) fn item_of(e: &yrs::XmlElementRef) -> String {
    let b: &Branch = e.as_ref();
    format!("{:?}", b.id())
}
