// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The rule-1 oracle after a write: what the read may differ from the model by (holders kept in place, reduced to
//! unread content), and nothing else.
use super::harness::canon_json;
use super::unread::{Page, TEXT_HOSTS, check_planted};
use omz_docmodel::{Doc, Node, PageRead, read_full, validate};
use serde_json::Value;
use std::collections::HashSet;
use std::env;
use std::sync::OnceLock;
use yrs::Transact;

/// Rule 1 after a write of `expected`: planted elements unchanged (unless a holder was `deleted`), still reported,
/// and the read is the model plus holders reduced to unread content, each one holding a planted element.
pub(crate) fn after_write(
    pg: &Page,
    expected: &Doc,
    deleted: &HashSet<String>,
) -> Result<(), String> {
    check_planted(pg, deleted)?;
    let after = read_full(&pg.y.transact(), &pg.f);
    validate(after.doc.to_json()).map_err(|e| format!("the read does not validate: {e}"))?;
    if deleted.is_empty() && after.damage.elements != pg.read.damage.elements {
        return Err(format!(
            "damage {:?} became {:?}",
            pg.read.damage, after.damage
        ));
    }
    compare(pg, &after, expected)
}

/// The read equals the model once reduced holders (and fillers) are set aside; each set-aside block is a holder.
fn compare(pg: &Page, after: &PageRead, expected: &Doc) -> Result<(), String> {
    let (got, want) = (bare(after.doc.root()), bare(expected.root()));
    let hidden: HashSet<String> = pg
        .holders()
        .into_iter()
        .filter(|id| find(&want, id) && !find(after.doc.root(), id))
        .collect();
    let kept = kept_apart((after.doc.root(), &got, &want), &pg.known, &hidden);
    let dump = || debug_dump(pg, &after.doc, expected);
    if let Some(id) = kept.iter().find(|id| !pg.holders().contains(*id)) {
        let (a, e) = (place(&got, id), place(&want, id));
        return Err(format!(
            "block `{id}` stayed apart from the model, holding nothing unread: {a:?} vs {e:?}{}",
            dump()
        ));
    }
    if let Some(id) = kept.iter().find(|id| find(&got, id)) {
        return Err(format!(
            "holder `{id}` kept readable content the new document does not have{}",
            dump()
        ));
    }
    let known: HashSet<String> = pg
        .known
        .iter()
        .filter(|id| !kept.contains(*id) && !hidden.contains(*id))
        .cloned()
        .collect();
    let json = |n: &Node| canon_json(serde_json::to_value(n).unwrap_or(Value::Null), &known);
    let (got, want) = (json(&got), json(&want));
    if got != want && !lossy_touched(pg, expected) {
        return Err(format!(
            "read differs from the model beyond reduced holders\nwant {want}\ngot  {got}{}",
            dump()
        ));
    }
    Ok(())
}

/// The documents in full when a seed is being debugged (`EBH_SEED`).
fn debug_dump(pg: &Page, after: &Doc, expected: &Doc) -> String {
    if env::var("EBH_SEED").is_err() {
        return String::new();
    }
    let (b, a, e) = (pg.read.doc.to_json(), after.to_json(), expected.to_json());
    format!(
        "\nbefore {b}\nread {a}\nwant {e}\nholders {:?}",
        pg.holders()
    )
}

/// Known ids of the read (`raw`) that its bare tree has elsewhere than the model's, or not at all while the model
/// shows them. A parent with a new id, or a holder kept apart or hidden (its copy has a fresh id), is one new parent.
fn kept_apart(
    (raw, got, want): (&Node, &Node, &Node),
    known: &HashSet<String>,
    hidden: &HashSet<String>,
) -> HashSet<String> {
    let mut ids = Vec::new();
    collect_ids(raw, &mut ids);
    ids.retain(|id| known.contains(id));
    let mut kept: HashSet<String> = HashSet::new();
    for _ in 0..64 {
        let new = |p: &str, k: &HashSet<String>| {
            !(p == "doc" || known.contains(p)) || k.contains(p) || hidden.contains(p)
        };
        let at = |d: &Node, id: &str, k: &HashSet<String>| {
            place(d, id)
                .map(|(kind, p, path)| (kind, if new(&p, k) { "new".to_string() } else { p }, path))
        };
        let apart = |id: &&String| at(got, id, &HashSet::new()) != at(want, id, &kept);
        let next: HashSet<String> = ids.iter().filter(apart).cloned().collect();
        if next == kept {
            break;
        }
        kept = next;
    }
    kept
}

fn collect_ids(n: &Node, out: &mut Vec<String>) {
    out.extend(n.block_id().map(String::from));
    n.content.iter().for_each(|c| collect_ids(c, out));
}

fn find(n: &Node, id: &str) -> bool {
    n.block_id() == Some(id) || n.content.iter().any(|c| find(c, id))
}

/// The tree without what a reduced holder may read as: `@Zed` (a planted entityLink read as text), then every empty
/// container or textblock (fillers), bottom up.
pub(crate) fn bare(n: &Node) -> Node {
    let mut out = n.clone();
    out.content = n.content.iter().filter_map(bare_child).collect();
    out
}

fn bare_child(n: &Node) -> Option<Node> {
    if let Some(t) = &n.text {
        let t = t.replace("@Zed", "");
        return (!t.is_empty()).then(|| Node {
            text: Some(t),
            ..n.clone()
        });
    }
    let out = bare(n);
    (!has_content(&n.kind) || !out.content.is_empty()).then_some(out)
}

/// True when the schema gives `kind` a content expression (a container or a textblock, not an atom).
fn has_content(kind: &str) -> bool {
    static KINDS: OnceLock<HashSet<String>> = OnceLock::new();
    let kinds = KINDS.get_or_init(|| {
        let s: Value = serde_json::from_str(omz_docmodel::SCHEMA_JSON).unwrap_or_default();
        let nodes = s["nodes"].as_array().cloned().unwrap_or_default();
        nodes
            .iter()
            .filter(|n| n["content"].is_string())
            .filter_map(|n| n["name"].as_str().map(String::from))
            .collect()
    });
    kinds.contains(kind)
}

/// A textblock holding a planted inline element was edited: where that element lands is not the model's to say.
fn lossy_touched(pg: &Page, expected: &Doc) -> bool {
    let textual = |id: &&String| {
        pg.read
            .doc
            .find_block(id)
            .is_some_and(|b| TEXT_HOSTS.contains(&b.kind.as_str()))
    };
    pg.read
        .damage
        .lossy
        .keys()
        .filter(textual)
        .any(|id| pg.read.doc.find_block(id) != expected.find_block(id))
}

/// Where a block sits: its type, its nearest ancestor block id and the child indices through id-less nodes below.
pub(crate) fn place(root: &Node, id: &str) -> Option<(String, String, Vec<usize>)> {
    fn walk(n: &Node, at: (&str, Vec<usize>), id: &str) -> Option<(String, String, Vec<usize>)> {
        for (i, c) in n.content.iter().enumerate() {
            if c.block_id() == Some(id) {
                return Some((c.kind.clone(), at.0.to_string(), at.1));
            }
            let inner = match c.block_id() {
                Some(b) => (b, Vec::new()),
                None => (at.0, [at.1.as_slice(), &[i]].concat()),
            };
            if let Some(p) = walk(c, inner, id) {
                return Some(p);
            }
        }
        None
    }
    walk(root, ("doc", Vec::new()), id)
}
