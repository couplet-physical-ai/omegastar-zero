// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! README "Content the server cannot read", rule 1: an unread element (unknown or unreadable, block or inline, at
//! any depth) is never deleted, moved or rewritten by a write; only a `delete` by id of a block holding it removes it.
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
use super::generate::Rng;
use super::harness::{item_of, start};
use super::opsgen::random_ops;
use super::oracle::after_write;
use omz_docmodel::{
    BlockOp, Doc, HtmlOpts, MarkdownOpts, OpError, PageRead, apply_ops, apply_to_doc,
    from_html_onto, from_markdown_onto, read_full, to_html, to_markdown_with, validate, write_y,
};
use std::collections::{HashMap, HashSet};
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{
    Doc as YDoc, GetString, ReadTxn, Transact, Xml, XmlElementPrelim, XmlElementRef, XmlFragmentRef,
};

pub(crate) const EDITS: usize = 4;

/// One injected element: its Yjs item, its content as a string, and the ids of the blocks holding it.
pub(crate) struct Planted {
    pub item: String,
    pub text: String,
    pub holders: Vec<String>,
}

const BLOCK_HOSTS: [&str; 10] = [
    "blockquote",
    "panel",
    "expand",
    "column",
    "listItem",
    "taskItem",
    "tableCell",
    "tableHeader",
    "bulletList",
    "columns",
];
pub(crate) const TEXT_HOSTS: [&str; 5] = [
    "paragraph",
    "heading",
    "decisionItem",
    "codeBlock",
    "mathBlock",
];

/// A generated page with 1-4 planted unread elements, and its read.
pub(crate) struct Page {
    pub y: YDoc,
    pub f: XmlFragmentRef,
    pub planted: Vec<Planted>,
    pub read: PageRead,
    pub known: HashSet<String>,
}

pub(crate) fn page(seed: u64, salt: u64) -> Result<Page, String> {
    let (y, f, _) = start(seed)?;
    let planted = plant(&y, &f, &mut Rng::new(seed ^ salt));
    let known: HashSet<String> = super::harness::items(&y, &f).into_keys().collect();
    let read = read_full(&y.transact(), &f);
    validate(read.doc.to_json())
        .map_err(|e| format!("seed {seed}: read with unread content: {e}"))?;
    Ok(Page {
        y,
        f,
        planted,
        read,
        known,
    })
}

impl Page {
    /// Ids of every block holding a planted element.
    pub(crate) fn holders(&self) -> HashSet<String> {
        self.planted
            .iter()
            .flat_map(|p| p.holders.iter().cloned())
            .collect()
    }
}

pub(crate) fn run(seed: u64, edit: usize) -> Result<(), String> {
    let pg = page(seed, 0xdead)?;
    let mut rng = Rng::new(seed ^ 0xbeef);
    let tag = format!("seed {seed} edit {edit}");
    let ops = random_ops(&pg.read.doc, &mut rng);
    let next = match edit {
        0 => return ops_case(&pg, &ops, false).map_err(|e| format!("{tag}: {e}")),
        1 => apply_to_doc(&pg.read.doc, &HashMap::default(), &ops)
            .map_or_else(|_| pg.read.doc.clone(), |r| r.0),
        2 => from_markdown_onto(&pg.read.doc, &touch(&md(&pg.read.doc))),
        _ => from_html_onto(
            &pg.read.doc,
            &touch(&to_html(&pg.read.doc, &HtmlOpts::default())),
        ),
    };
    write_y(&mut pg.y.transact_mut(), &pg.f, &next);
    after_write(&pg, &next, &HashSet::new()).map_err(|e| format!("{tag}: {e}"))
}

pub(crate) fn md(d: &Doc) -> String {
    to_markdown_with(
        d,
        &MarkdownOpts {
            block_ids: true,
            ..MarkdownOpts::default()
        },
    )
}

/// Runs `ops` through `apply_ops` and the model. A refusal writes nothing, and `unread_content` names a holder;
/// `must_refuse`: the batch drops, retypes or moves a holder, so a batch the model takes must be refused.
pub(crate) fn ops_case(pg: &Page, ops: &[BlockOp], must_refuse: bool) -> Result<(), String> {
    let sv = pg.y.transact().state_vector();
    let model = apply_to_doc(&pg.read.doc, &pg.read.aliases, ops);
    let applied = apply_ops(&mut pg.y.transact_mut(), &pg.f, ops);
    let unchanged = pg.y.transact().state_vector() == sv;
    match (model, applied) {
        (Ok(_), Ok(_)) if must_refuse => Err(format!(
            "ops {ops:?} drop, retype or move a holder and were applied"
        )),
        (Ok((d, _)), Ok(_)) => after_write(pg, &d, &deleted_by(ops)),
        (_, Err(OpError::UnreadContent { block_id, .. }))
            if unchanged && pg.holders().contains(&block_id) =>
        {
            check_planted(pg, &HashSet::new())
        }
        (_, Err(OpError::BlockNotEditable { .. })) | (Err(_), Err(_)) if unchanged => Ok(()),
        (m, r) => Err(format!("ops {ops:?}: model {m:?} vs apply_ops {r:?}")),
    }
}

fn deleted_by(ops: &[BlockOp]) -> HashSet<String> {
    ops.iter()
        .filter_map(|o| match o {
            BlockOp::Delete { block_id } => Some(block_id.clone()),
            BlockOp::Append { .. }
            | BlockOp::InsertAfter { .. }
            | BlockOp::InsertBefore { .. }
            | BlockOp::Replace { .. }
            | BlockOp::SetAttrs { .. }
            | BlockOp::ReplaceText { .. } => None,
        })
        .collect()
}

fn touch(src: &str) -> String {
    ["alpha", "beta", "gamma", "omega"]
        .iter()
        .find(|w| src.contains(*w))
        .map_or_else(|| src.to_string(), |w| src.replacen(w, "edited", 1))
}

/// Puts 1-4 unread elements under random hosts (block containers or textblocks) at random child positions.
fn plant(y: &YDoc, f: &XmlFragmentRef, rng: &mut Rng) -> Vec<Planted> {
    let mut hosts: Vec<(XmlElementRef, Vec<String>)> = Vec::new();
    collect_hosts(&y.transact(), f, &[], &mut hosts);
    let mut out = Vec::new();
    let mut txn = y.transact_mut();
    for n in 0..=rng.below(4) {
        let top = hosts.is_empty() || rng.chance(25);
        let (el, holders) = if top {
            plant_block(&mut txn, f, rng, n)
        } else {
            let (host, holders) = &hosts[rng.below(hosts.len())];
            let el = if TEXT_HOSTS.contains(&host.tag().as_ref()) {
                plant_inline(&mut txn, host, rng)
            } else {
                plant_block(&mut txn, host, rng, n).0
            };
            (el, holders.clone())
        };
        out.push(Planted {
            item: item_of(&el),
            text: el.get_string(&txn),
            holders,
        });
    }
    out
}

fn plant_block<F: XmlFragment>(
    txn: &mut yrs::TransactionMut<'_>,
    host: &F,
    rng: &mut Rng,
    n: usize,
) -> (XmlElementRef, Vec<String>) {
    let at = rng.below(host.len(txn) as usize + 1) as u32;
    let unknown = rng.chance(50);
    let el = host.insert(
        txn,
        at,
        XmlElementPrelim::empty(if unknown { "futureBlock" } else { "linkCard" }),
    );
    el.insert_attribute(
        txn,
        "blockId",
        format!("{}{n:06}", if unknown { "fut" } else { "lcb" }),
    );
    (el, Vec::new())
}

fn plant_inline(
    txn: &mut yrs::TransactionMut<'_>,
    host: &XmlElementRef,
    rng: &mut Rng,
) -> XmlElementRef {
    let at = rng.below(host.len(txn) as usize + 1) as u32;
    let unknown = rng.chance(50);
    let el = host.insert(
        txn,
        at,
        XmlElementPrelim::empty(if unknown { "futureChip" } else { "entityLink" }),
    );
    el.insert_attribute(txn, "label", "@Zed");
    el
}

fn collect_hosts<T: ReadTxn, F: XmlFragment>(
    txn: &T,
    parent: &F,
    holders: &[String],
    out: &mut Vec<(XmlElementRef, Vec<String>)>,
) {
    for c in parent.children(txn) {
        let XmlOut::Element(e) = c else { continue };
        let mut mine = holders.to_vec();
        mine.extend(e.get_attribute(txn, "blockId").map(|v| v.to_string(txn)));
        let tag = e.tag().to_string();
        if BLOCK_HOSTS.contains(&tag.as_str()) || TEXT_HOSTS.contains(&tag.as_str()) {
            out.push((e.clone(), mine.clone()));
        }
        collect_hosts(txn, &e, &mine, out);
    }
}

/// Every planted element is alive and unchanged, unless a block holding it was deleted by id.
pub(crate) fn check_planted(pg: &Page, deleted: &HashSet<String>) -> Result<(), String> {
    let mut live = HashMap::new();
    live_items(&pg.y.transact(), &pg.f, &mut live);
    for p in &pg.planted {
        let excused = p.holders.iter().any(|h| deleted.contains(h));
        match live.get(&p.item) {
            Some(text) if *text == p.text => {}
            _ if excused => {}
            Some(text) => {
                return Err(format!(
                    "unread element {} rewritten: {:?} -> {text:?}",
                    p.item, p.text
                ));
            }
            None => {
                return Err(format!(
                    "unread element {} ({:?}, in {:?}) was deleted",
                    p.item, p.text, p.holders
                ));
            }
        }
    }
    Ok(())
}

fn live_items<T: ReadTxn, F: XmlFragment>(txn: &T, parent: &F, out: &mut HashMap<String, String>) {
    for c in parent.children(txn) {
        if let XmlOut::Element(e) = c {
            out.insert(item_of(&e), e.get_string(txn));
            live_items(txn, &e, out);
        }
    }
}
