// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The write-back id rule as a property (markdown, HTML): whatever the agent edits, moves, deletes, copies or pastes,
//! every id that still exists names the same block, untouched blocks stay exact (and keep their Yjs elements).
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
#[cfg(test)]
mod docgen;

use docgen::Rng;
use omz_docmodel::{
    Doc, FRAGMENT, HtmlOpts, MarkdownOpts, Node, WriteSource, diff, from_html, from_html_onto,
    from_markdown, from_markdown_onto, read_y, repair, to_html, to_markdown_with, validate,
    write_y, write_y_checked,
};
use proptest::prelude::*;
use proptest::test_runner::{Config, TestRunner};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::env;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use yrs::types::xml::XmlFragment;
use yrs::{
    Assoc, Doc as YDoc, IndexedSequence, ReadTxn, StateVector, Transact, XmlFragmentRef, XmlOut,
};

/// One top-level block of the agent's page: where it came from in the current page, if anywhere.
#[cfg(test)]
#[derive(Clone)]
struct Slot {
    json: Value,
    original: Option<usize>,
}

/// The agent's page and what it did.
#[cfg(test)]
struct Agent {
    /// The lookalike arm changed something: one block replaced by a copy shown differently, with another's marker.
    lookalike: bool,
    slots: Vec<Slot>,
    edited: HashSet<String>,
    /// Placeholder id → the current id it stands for (copies and pasted blocks).
    aliases: Vec<(String, String)>,
}

#[cfg(test)]
fn ids(n: &Node, out: &mut Vec<String>) {
    out.extend(n.block_id().map(String::from));
    n.content.iter().for_each(|c| ids(c, out));
}

#[cfg(test)]
fn page(seed: u64) -> Doc {
    let mut r = Rng::new(seed);
    let blocks: Vec<Value> = (0..4 + r.below(6))
        .map(|_| docgen::block(&mut r, 1))
        .collect();
    let node: Node =
        serde_json::from_value(json!({"type": "doc", "content": blocks})).unwrap_or_default();
    repair(node)
}

#[cfg(test)]
fn find<'a>(n: &'a Node, id: &str) -> Option<&'a Node> {
    if n.block_id() == Some(id) {
        return Some(n);
    }
    n.content.iter().find_map(|c| find(c, id))
}

/// Checks one current block that the agent kept at slot `k` of the result.
#[cfg(test)]
fn check_block(cur: &Node, got: &Node, edited: &HashSet<String>) -> Result<(), String> {
    let mut all = Vec::new();
    ids(cur, &mut all);
    for id in &all {
        let (Some(was), Some(now)) = (find(cur, id), find(got, id)) else {
            return Err(format!(
                "{id} no longer names its block (in {:?})",
                got.plain_text()
            ));
        };
        let mut inner = Vec::new();
        ids(was, &mut inner);
        let touched = inner.iter().any(|i| edited.contains(i));
        if !touched && now != was {
            return Err(format!(
                "untouched {id} changed: {:?} -> {:?}",
                was.plain_text(),
                now.plain_text()
            ));
        }
        if edited.contains(id) && !now.plain_text().contains("zqedit") {
            return Err(format!("edited {id} lost the edit: {:?}", now.plain_text()));
        }
    }
    Ok(())
}

#[cfg(test)]
fn check(current: &Doc, a: &Agent, result: &Doc, same_page: bool) -> Result<(), String> {
    validate(result.to_json()).map_err(|e| format!("invalid: {e}"))?;
    let mut all = Vec::new();
    ids(result.root(), &mut all);
    if all.len() != all.iter().collect::<HashSet<_>>().len() {
        return Err("duplicate ids".into());
    }
    if same_page {
        // rules.md's Ids alone: what the agent sent reads as the stored page bar ids, so nothing is written.
        return if result == current {
            Ok(())
        } else {
            Err("an ids-alone write changed the page".into())
        };
    }
    if result.blocks().len() != a.slots.len() {
        return Err(format!(
            "{} blocks for {} slots",
            result.blocks().len(),
            a.slots.len()
        ));
    }
    check_blocks(current, a, result)?;
    let mut known = Vec::new();
    ids(current.root(), &mut known);
    let fresh = |s: &Slot, b: &Node| {
        s.original.is_some() || b.block_id().is_none_or(|id| !known.iter().any(|k| k == id))
    };
    if a.slots
        .iter()
        .zip(result.blocks())
        .all(|(s, b)| fresh(s, b))
    {
        Ok(())
    } else {
        Err("a copy or pasted block took a current id".into())
    }
}

/// Every current block the agent kept names the same block at its slot; deleted ones are gone.
#[cfg(test)]
fn check_blocks(current: &Doc, a: &Agent, result: &Doc) -> Result<(), String> {
    let at: HashMap<usize, usize> = a
        .slots
        .iter()
        .enumerate()
        .filter_map(|(k, s)| s.original.map(|o| (o, k)))
        .collect();
    for (o, b) in current.blocks().iter().enumerate() {
        match at.get(&o) {
            Some(&k) => check_block(b, &result.blocks()[k], &a.edited)?,
            None if b
                .block_id()
                .is_some_and(|id| result.find_block(id).is_some()) =>
            {
                return Err(format!("deleted {:?} still named", b.block_id()));
            }
            None => {}
        }
    }
    Ok(())
}

/// Cases per property run (`DOCMODEL_CASES` raises it for a soak).
#[cfg(test)]
fn cases(default: u32) -> u32 {
    env::var("DOCMODEL_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

#[cfg(test)]
fn para(id: &str, align: Option<&str>, content: Value) -> Value {
    json!({"type": "paragraph", "attrs": {"blockId": id, "textAlign": align}, "content": content})
}

#[cfg(test)]
mod tests {
    use super::*;

    /// JSON pointers of the textblocks (with ids) under `v`.
    fn textblocks(v: &Value, at: &str, out: &mut Vec<String>) {
        const TEXT: &[&str] = &[
            "paragraph",
            "heading",
            "decisionItem",
            "codeBlock",
            "mathBlock",
            "diagram",
        ];
        let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
        if TEXT.contains(&kind) && v.pointer("/attrs/blockId").is_some_and(Value::is_string) {
            out.push(at.to_string());
        }
        for (i, c) in v
            .get("content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
        {
            textblocks(c, &format!("{at}/content/{i}"), out);
        }
    }

    /// Appends a marked word to one textblock of `v`; returns its id.
    fn edit(v: &mut Value, r: &mut Rng) -> Option<String> {
        let mut found = Vec::new();
        textblocks(v, "", &mut found);
        let tb = v.pointer_mut(
            &r.pick(
                &found
                    .into_iter()
                    .map(Some)
                    .chain([None])
                    .collect::<Vec<_>>(),
            )?,
        )?;
        let id = tb
            .pointer("/attrs/blockId")
            .and_then(Value::as_str)
            .map(String::from);
        match tb.get_mut("content").and_then(Value::as_array_mut) {
            Some(c) => c.push(json!({"type": "text", "text": " zqedit"})),
            None => tb["content"] = json!([{"type": "text", "text": "zqedit"}]),
        }
        id
    }

    /// Every block id under `v` replaced by a fresh placeholder standing for it.
    fn alias(v: &mut Value, aliases: &mut Vec<(String, String)>) {
        if let Some(id) = v
            .pointer("/attrs/blockId")
            .and_then(Value::as_str)
            .map(String::from)
        {
            let ph = format!("zqph{:06}", aliases.len());
            v["attrs"]["blockId"] = json!(ph);
            aliases.push((ph, id));
        }
        v.get_mut("content")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
            .for_each(|c| alias(c, aliases));
    }

    fn json_ids(v: &Value, out: &mut Vec<String>) {
        out.extend(
            v.pointer("/attrs/blockId")
                .and_then(Value::as_str)
                .map(String::from),
        );
        v.get("content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .for_each(|c| json_ids(c, out));
    }

    /// A slot index to insert at that does not touch a target (targets keep both neighbours, so they stay in place).
    fn free(slots: &[Slot], targets: &HashSet<usize>, r: &mut Rng) -> Option<usize> {
        let hits = |k: Option<&Slot>| {
            k.and_then(|s| s.original)
                .is_some_and(|o| targets.contains(&o))
        };
        let ok: Vec<usize> = (0..=slots.len())
            .filter(|&p| !hits(slots.get(p)) && !hits(p.checked_sub(1).and_then(|q| slots.get(q))))
            .collect();
        (!ok.is_empty()).then(|| r.pick(&ok))
    }

    /// A block to copy or paste from, never next to another target (each target keeps a neighbour of its own).
    fn target(blocks: &[Value], targets: &mut HashSet<usize>, r: &mut Rng) -> Option<usize> {
        let i = r.below(blocks.len());
        let near =
            targets.contains(&(i + 1)) || i.checked_sub(1).is_some_and(|j| targets.contains(&j));
        (!near).then(|| targets.insert(i)).map(|_| i)
    }

    /// Copies of current blocks and pasted paragraphs carrying a current id (any depth) of a target block.
    fn extras(
        blocks: &[Value],
        a: &mut Agent,
        targets: &mut HashSet<usize>,
        r: &mut Rng,
    ) -> Vec<Value> {
        let mut out = Vec::new();
        for _ in 0..r.below(3) {
            let Some(i) = target(blocks, targets, r) else {
                continue;
            };
            let mut copy = blocks[i].clone();
            alias(&mut copy, &mut a.aliases);
            out.push(copy);
        }
        for _ in 0..r.below(3) {
            let Some(i) = target(blocks, targets, r) else {
                continue;
            };
            let mut all = Vec::new();
            json_ids(&blocks[i], &mut all);
            let ph = format!("zqph{:06}", a.aliases.len());
            a.aliases.push((ph.clone(), r.pick(&all)));
            out.push(
            json!({"type": "paragraph", "attrs": {"blockId": ph}, "content": [{"type": "text", "text": "zqimp"}]}),
        );
        }
        out.extend(
            (0..r.below(3)).map(
                |_| json!({"type": "paragraph", "content": [{"type": "text", "text": "zqnew"}]}),
            ),
        );
        out
    }

    /// Random agent edits of `current`; `moves` allows moving blocks.
    fn agent(current: &Doc, r: &mut Rng, moves: bool) -> Agent {
        let blocks = current.to_json()["content"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut a = Agent {
            lookalike: false,
            slots: Vec::new(),
            edited: HashSet::new(),
            aliases: Vec::new(),
        };
        let mut slots: Vec<Slot> = blocks
            .iter()
            .cloned()
            .enumerate()
            .map(|(i, json)| Slot {
                json,
                original: Some(i),
            })
            .collect();
        for s in &mut slots {
            if r.chance(30) {
                a.edited.extend(edit(&mut s.json, r));
            }
        }
        let mut targets = HashSet::new();
        let extra = extras(&blocks, &mut a, &mut targets, r);
        let fixed: HashSet<usize> = targets
            .iter()
            .flat_map(|&t| [t.wrapping_sub(1), t, t + 1])
            .collect();
        let movable = |s: &Slot| s.original.is_some_and(|o| !fixed.contains(&o));
        for _ in 0..r.below(3) {
            let k: Vec<usize> = (0..slots.len()).filter(|&k| movable(&slots[k])).collect();
            if k.is_empty() || slots.len() < 2 {
                break;
            }
            let gone = slots.remove(r.pick(&k));
            if moves && let Some(p) = free(&slots, &targets, r) {
                slots.insert(p, gone);
            }
        }
        for json in extra {
            if let Some(p) = free(&slots, &targets, r) {
                slots.insert(
                    p,
                    Slot {
                        json,
                        original: None,
                    },
                );
            }
        }
        a.slots = slots;
        a
    }

    fn agent_doc(a: &Agent) -> Doc {
        let blocks: Vec<Value> = a.slots.iter().map(|s| s.json.clone()).collect();
        validate(json!({"type": "doc", "content": blocks})).unwrap_or_else(|e| panic!("{e}"))
    }

    fn with_ids() -> MarkdownOpts<'static> {
        MarkdownOpts {
            block_ids: true,
            ..MarkdownOpts::default()
        }
    }

    fn markdown(a: &Agent) -> String {
        let mut md = to_markdown_with(&agent_doc(a), &with_ids());
        for (ph, id) in &a.aliases {
            md = md.replace(&format!("b:{ph}"), &format!("b:{id}"));
        }
        md
    }

    fn html(a: &Agent) -> String {
        let mut html = to_html(&agent_doc(a), &HtmlOpts::default());
        for (ph, id) in &a.aliases {
            html = html.replace(&format!("\"{ph}\""), &format!("\"{id}\""));
        }
        html
    }

    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Format {
        Markdown,
        Html,
    }

    /// How often the ids-alone hatch applied, per format (printed by the property, so a jump is visible).
    static HATCH: [AtomicUsize; 2] = [AtomicUsize::new(0), AtomicUsize::new(0)];
    /// Lookalike-arm cases run, and how often the hatch applied in one (a reader that shows every change: never).
    static ARM: [AtomicUsize; 2] = [AtomicUsize::new(0), AtomicUsize::new(0)];

    /// The agent's text and the current page's, as `f` reads them back, are equal once block ids are ignored. That
    /// reader is under test, so the agent's JSON may differ from the current page's only by `f`'s documented lossy pairs.
    fn hatch(f: Format, current: &Doc, a: &Agent, sent: &str) -> Result<bool, String> {
        let (stored, back) = match f {
            Format::Markdown => (to_markdown_with(current, &with_ids()), from_markdown(sent)),
            Format::Html => (to_html(current, &HtmlOpts::default()), from_html(sent)),
        };
        let read = |t: &str| {
            if f == Format::Markdown {
                from_markdown(t)
            } else {
                from_html(t)
            }
        };
        if no_ids(&back.to_json()) != no_ids(&read(&stored).to_json()) {
            return Ok(false);
        }
        HATCH[f as usize].fetch_add(1, Relaxed);
        if a.lookalike {
            ARM[1].fetch_add(1, Relaxed);
        }
        let (agent, cur) = (no_ids(&agent_doc(a).to_json()), no_ids(&current.to_json()));
        if only_lossy(f, &agent, &cur) {
            Ok(true)
        } else {
            Err(format!("ids-alone on a difference {f:?} shows"))
        }
    }

    /// The test's own walk: `a` and `b` are equal but for pairs `f` documents as written alike.
    fn only_lossy(f: Format, a: &Value, b: &Value) -> bool {
        if a == b || lossy_pair(f, a, b) || lossy_pair(f, b, a) {
            return true;
        }
        let same = |k: &str| a.get(k) == b.get(k);
        let (ka, kb) = (kids(a), kids(b));
        let shell =
            same("type") && same("attrs") && same("text") && same("marks") && ka.len() == kb.len();
        shell && ka.iter().zip(kb).all(|(x, y)| only_lossy(f, x, y))
    }

    fn kids(v: &Value) -> &[Value] {
        v.get("content")
            .and_then(Value::as_array)
            .map_or(&[], Vec::as_slice)
    }

    const LONE_BREAK: &str =
        "A paragraph or decision holding one lone `hardBreak` reads back empty";

    /// Node kinds a format writes alike with one lone `hardBreak` and empty, each with the dialect.md sentence that says
    /// so (`lossy_pairs_are_documented_in_dialect_md`). HTML has none.
    const LOSSY: &[(Format, &str, &str)] = &[
        (Format::Markdown, "paragraph", LONE_BREAK),
        (Format::Markdown, "decisionItem", LONE_BREAK),
    ];

    fn lossy_pair(f: Format, lone_break: &Value, empty: &Value) -> bool {
        let kind = lone_break.get("type").and_then(Value::as_str).unwrap_or("");
        let alike = lone_break.get("type") == empty.get("type")
            && lone_break.get("attrs") == empty.get("attrs");
        let is_break = kids(lone_break) == [json!({"type": "hardBreak"})];
        let listed = LOSSY.iter().any(|(g, k, _)| *g == f && *k == kind);
        listed && alike && is_break && kids(empty).is_empty()
    }

    /// `v` without block ids.
    fn no_ids(v: &Value) -> Value {
        match v {
            Value::Object(m) => Value::Object(
                m.iter()
                    .filter(|(k, _)| k.as_str() != "blockId")
                    .map(|(k, x)| (k.clone(), no_ids(x)))
                    .collect(),
            ),
            Value::Array(xs) => Value::Array(xs.iter().map(no_ids).collect()),
            other @ (Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_)) => {
                other.clone()
            }
        }
    }

    fn load(d: &Doc) -> (YDoc, XmlFragmentRef, Doc) {
        let y = YDoc::new();
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut y.transact_mut(), &f, d);
        let read = read_y(&y.transact(), &f);
        (y, f, read)
    }

    fn elements(y: &YDoc, f: &XmlFragmentRef) -> HashMap<String, String> {
        let txn = y.transact();
        let read = read_y(&txn, f);
        let ids = read
            .blocks()
            .iter()
            .map(|b| b.block_id().unwrap_or("").to_string());
        ids.zip(f.children(&txn).map(|c| format!("{:?}", c.as_ref().id())))
            .collect()
    }

    /// Untouched, unmoved top-level blocks keep their Yjs element after `result` is written.
    fn check_yjs(
        current: &Doc,
        a: &Agent,
        result: &Doc,
        y: &YDoc,
        f: &XmlFragmentRef,
    ) -> Result<(), String> {
        let before = elements(y, f);
        write_y(&mut y.transact_mut(), f, result);
        let after = elements(y, f);
        let kept: HashSet<usize> = a.slots.iter().filter_map(|s| s.original).collect();
        for (_, b) in current
            .blocks()
            .iter()
            .enumerate()
            .filter(|(o, _)| kept.contains(o))
        {
            let mut inner = Vec::new();
            ids(b, &mut inner);
            let id = b.block_id().unwrap_or_default();
            if !inner.iter().any(|i| a.edited.contains(i)) && before.get(id) != after.get(id) {
                return Err(format!("untouched {id} got a new Yjs element"));
            }
        }
        Ok(())
    }

    /// One write-back of seed's page by its agent through markdown, HTML and (without moves) Yjs.
    fn case(seed: u64, moves: bool) -> Result<(), String> {
        run_case(seed, moves, Rng::new(seed ^ 0x5bd1_e995).chance(25))
    }

    /// `lookalike`: the agent is the lookalike arm instead of random edits (one case in four in the property).
    fn run_case(seed: u64, moves: bool, lookalike: bool) -> Result<(), String> {
        omz_docmodel::seed_new_block_ids(Some(seed));
        let (y, f, current) = load(&page(seed));
        let mut r = Rng::new(seed ^ 0x9e37_79b9);
        let a = if lookalike {
            lookalike_agent(&current, &mut r)
        } else {
            agent(&current, &mut r, moves)
        };
        write_back(&current, &a, &y, &f, moves || lookalike)
            .map_err(|e| format!("seed {seed}: {e}"))
    }

    /// Block `i` replaced by a copy shown differently in one thing (alignment, code language, heading level, bold, a
    /// link target) carrying the marker of block `k`, never next to `i` (as for `extras`, so the original's claim wins).
    fn lookalike_agent(current: &Doc, r: &mut Rng) -> Agent {
        let blocks = current.to_json()["content"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut slots: Vec<Slot> = blocks
            .iter()
            .cloned()
            .enumerate()
            .map(|(i, json)| Slot {
                json,
                original: Some(i),
            })
            .collect();
        let mut a = Agent {
            lookalike: false,
            slots: Vec::new(),
            edited: HashSet::new(),
            aliases: Vec::new(),
        };
        let (i, k) = (r.below(blocks.len()), r.below(blocks.len()));
        let apart = i.abs_diff(k) >= 2;
        let mut copy = no_ids(&blocks[i]);
        let k_id = blocks[k]
            .pointer("/attrs/blockId")
            .and_then(Value::as_str)
            .map(String::from);
        if let (true, Some(k_id)) = (apart && shown_differently(&mut copy, r), k_id) {
            copy["attrs"]["blockId"] = json!("zqph000000");
            a.aliases.push(("zqph000000".to_string(), k_id));
            slots[i] = Slot {
                json: copy,
                original: None,
            };
            a.lookalike = true;
            ARM[0].fetch_add(1, Relaxed);
        }
        a.slots = slots;
        a
    }

    /// Changes one thing every format shows on `v`'s first textblock (never a mark in a code block, which holds none);
    /// false when none applies.
    fn shown_differently(v: &mut Value, r: &mut Rng) -> bool {
        let Some(tb) = first_textblock(v) else {
            return false;
        };
        let kind = tb["type"].as_str().unwrap_or("").to_string();
        let mut ways: Vec<&str> = Vec::new();
        if tb.pointer("/attrs/textAlign").is_some() {
            ways.push("align");
        }
        ways.extend(match kind.as_str() {
            "codeBlock" => Some("language"),
            "heading" => Some("level"),
            _ => None,
        });
        ways.extend(
            plain_word(tb)
                .filter(|_| kind != "codeBlock")
                .map(|_| "bold"),
        );
        ways.extend(linked(tb).map(|_| "href"));
        if ways.is_empty() {
            return false;
        }
        change(tb, r.pick(&ways), r);
        true
    }

    fn first_textblock(v: &mut Value) -> Option<&mut Value> {
        let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
        if ["paragraph", "heading", "codeBlock"].contains(&kind) {
            return Some(v);
        }
        v.get_mut("content")
            .and_then(Value::as_array_mut)?
            .iter_mut()
            .find_map(first_textblock)
    }

    /// Index of a mark-less text child made only of ASCII words (markdown writes `**…**` around it faithfully).
    fn plain_word(tb: &Value) -> Option<usize> {
        let word = |t: &str| {
            !t.is_empty()
                && t.split(' ')
                    .all(|w| !w.is_empty() && w.chars().all(|c| c.is_ascii_alphanumeric()))
        };
        kids(tb).iter().position(|c| {
            c["type"] == "text" && c.get("marks").is_none() && c["text"].as_str().is_some_and(word)
        })
    }

    fn linked(tb: &Value) -> Option<usize> {
        let has_link = |c: &Value| {
            c["marks"]
                .as_array()
                .is_some_and(|m| m.iter().any(|m| m["type"] == "link"))
        };
        kids(tb).iter().position(has_link)
    }

    fn change(tb: &mut Value, way: &str, r: &mut Rng) {
        match way {
            "align" => {
                let now = tb["attrs"]["textAlign"].clone();
                let other: Vec<&str> = ["left", "center", "right", "justify"]
                    .into_iter()
                    .filter(|a| now != *a)
                    .collect();
                tb["attrs"]["textAlign"] = json!(r.pick(&other));
            }
            "language" => {
                tb["attrs"]["language"] = json!(if tb["attrs"]["language"] == "rust" {
                    "c++"
                } else {
                    "rust"
                });
            }
            "level" => {
                tb["attrs"]["level"] = json!(tb["attrs"]["level"].as_u64().unwrap_or(1) % 6 + 1);
            }
            "bold" => {
                let i = plain_word(tb).unwrap_or(0);
                tb["content"][i]["marks"] = json!([{"type": "bold"}]);
            }
            _ => {
                let i = linked(tb).unwrap_or(0);
                let marks = tb["content"][i]["marks"]
                    .as_array_mut()
                    .into_iter()
                    .flatten();
                marks
                    .filter(|m| m["type"] == "link")
                    .for_each(|m| m["attrs"]["href"] = json!("https://x.io/zq-changed"));
            }
        }
    }

    fn write_back(
        current: &Doc,
        a: &Agent,
        y: &YDoc,
        f: &XmlFragmentRef,
        moves: bool,
    ) -> Result<(), String> {
        let md = markdown(a);
        let result = from_markdown_onto(current, &md);
        let same = hatch(Format::Markdown, current, a, &md).map_err(|e| format!("{e}\n{md}"))?;
        check(current, a, &result, same).map_err(|e| format!("{e}\n{md}"))?;
        let page_html = html(a);
        let via_html = from_html_onto(current, &page_html);
        let same = hatch(Format::Html, current, a, &page_html).map_err(|e| format!("html: {e}"))?;
        check(current, a, &via_html, same).map_err(|e| format!("html: {e}"))?;
        if !moves {
            check_yjs(current, a, &result, y, f)?;
        }
        Ok(())
    }

    /// The property, counting how often the ids-alone hatch applied.
    #[test]
    fn write_back_keeps_every_id_on_its_block() {
        let config = Config {
            cases: cases(128),
            failure_persistence: None,
            ..Config::default()
        };
        let r = TestRunner::new(config).run(&(any::<u64>(), any::<bool>()), |(seed, moves)| {
            let r = case(seed, moves);
            prop_assert!(r.is_ok(), "{}", r.err().unwrap_or_default());
            Ok(())
        });
        let n = |f: Format| HATCH[f as usize].load(Relaxed);
        let (arm, arm_hatch) = (ARM[0].load(Relaxed), ARM[1].load(Relaxed));
        eprintln!(
            "HATCH markdown {} html {} of {} cases",
            n(Format::Markdown),
            n(Format::Html),
            cases(128)
        );
        eprintln!(
            "HATCH lookalike arm: {arm} cases changed one shown thing, hatch applied in {arm_hatch}"
        );
        r.unwrap_or_else(|e| panic!("{e}"));
    }

    // Soak of 50c246ea: the agent only moved ids between equal empty paragraphs; every format keeps the page as is.
    #[test]
    fn soak_seed_8549336170044528086_moving_ids_between_equal_blocks_keeps_the_page() {
        run_case(8_549_336_170_044_528_086, false, false).unwrap_or_else(|e| panic!("{e}"));
    }

    // Soak of 04ead55a (also fails on 1fae61ea): the agent deleted an empty paragraph and pasted, with its marker, a
    // copy of a lone-hard-break paragraph, which markdown writes as the same `&nbsp;`; Ids alone keeps the page.
    #[test]
    fn soak_seed_17071480777313151982_a_paste_that_reads_as_the_deleted_block_keeps_the_page() {
        run_case(17_071_480_777_313_151_982, false, false).unwrap_or_else(|e| panic!("{e}"));
    }

    /// Each top-level block id → a sticky position at the start of its element (a comment thread's anchor) and its node.
    fn anchors(y: &YDoc, f: &XmlFragmentRef) -> Vec<(String, Option<yrs::Offset>, Value)> {
        let txn = y.transact();
        let read = read_y(&txn, f);
        let els = f.children(&txn).filter_map(|c| {
            if let XmlOut::Element(e) = c {
                Some(e)
            } else {
                None
            }
        });
        let sticky = els.map(|e| {
            e.sticky_index(&txn, 0, Assoc::After)
                .and_then(|s| s.get_offset(&txn))
        });
        let blocks = read.blocks().iter().map(|b| {
            (
                b.block_id().unwrap_or("").to_string(),
                serde_json::to_value(b).unwrap_or_default(),
            )
        });
        blocks
            .zip(sticky)
            .map(|((id, json), at)| (id, at, json))
            .collect()
    }

    /// The agent deletes an empty paragraph and pastes, with its marker, a copy of a lone-hard-break paragraph: markdown
    /// shows the page as it was. Nothing is written, the answer says so, and every anchor and link keeps its block.
    #[test]
    fn an_ids_alone_write_never_moves_an_id_to_other_content() {
        let doc = json!({"type": "doc", "content": [
            para("hardbreak1", None, json!([{"type": "hardBreak"}])),
            para("textblock1", None, json!([{"type": "text", "text": "x"}])),
            para("emptypara1", None, json!([])),
        ]});
        let (y, f, current) = load(&validate(doc).unwrap_or_else(|e| panic!("{e}")));
        let stored = to_markdown_with(&current, &with_ids());
        let sent = stored.replace("b:emptypara1", "b:hardbreak1");
        assert_ne!(
            sent, stored,
            "the agent dropped emptypara1's marker and wrote hardbreak1's twice"
        );
        let result = from_markdown_onto(&current, &sent);
        assert_eq!(result, current, "nothing is written");
        assert!(
            diff(&current, &result).is_empty(),
            "the server answers changed_blocks 0 and the same content_rev"
        );
        let (before, state) = (
            anchors(&y, &f),
            y.transact()
                .encode_state_as_update_v1(&StateVector::default()),
        );
        let w = write_y_checked(
            &mut y.transact_mut(),
            &f,
            &result,
            WriteSource::Markdown(&sent),
        );
        assert!(
            w.is_ok_and(|w| w.deleted.is_empty()),
            "no block reported deleted"
        );
        assert_eq!(
            y.transact()
                .encode_state_as_update_v1(&StateVector::default()),
            state,
            "the room is unchanged"
        );
        assert_eq!(
            anchors(&y, &f),
            before,
            "every anchor and link resolves to the same block and content"
        );
        let kinds = |id: &str| {
            result
                .find_block(id)
                .map(|b| b.content.iter().map(|c| c.kind.clone()).collect::<Vec<_>>())
        };
        assert_eq!(
            (kinds("hardbreak1"), kinds("emptypara1")),
            (Some(vec!["hardBreak".into()]), Some(vec![]))
        );
    }

    /// A copy that differs in a way markdown shows (alignment) is never an ids-alone write: the property's hatch is
    /// bounded by markdown's documented lossy pairs (a reader that dropped alignment turns this row red).
    #[test]
    fn the_hatch_never_excuses_a_difference_the_format_shows() {
        let x = || json!([{"type": "text", "text": "x"}]);
        let doc = json!({"type": "doc", "content": [
            para("leftalign1", Some("left"), x()),
            para("centered01", Some("center"), x()),
            para("lastblock1", None, json!([{"type": "text", "text": "y"}])),
        ]});
        let (y, f, current) = load(&validate(doc).unwrap_or_else(|e| panic!("{e}")));
        let blocks = current.to_json()["content"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut copy = blocks[0].clone();
        copy["attrs"]["blockId"] = json!("zqph000000");
        let slots = vec![
            Slot {
                json: blocks[0].clone(),
                original: Some(0),
            },
            Slot {
                json: copy,
                original: None,
            },
            Slot {
                json: blocks[2].clone(),
                original: Some(2),
            },
        ];
        let aliases = vec![("zqph000000".to_string(), "leftalign1".to_string())];
        let a = Agent {
            lookalike: false,
            slots,
            edited: HashSet::new(),
            aliases,
        };
        write_back(&current, &a, &y, &f, false).unwrap_or_else(|e| panic!("{e}"));
    }

    /// The lossy table and dialect.md cannot drift: each listed pair is documented there.
    #[test]
    fn lossy_pairs_are_documented_in_dialect_md() {
        let flat = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
        let dialect = flat(include_str!("../src/markdown/dialect.md"));
        for (f, kind, sentence) in LOSSY {
            assert!(
                dialect.contains(&flat(sentence)),
                "{f:?} {kind}: {sentence:?} is not in dialect.md"
            );
        }
    }

    /// Each listed pair is written alike by its format, and differently by every format not listed for it.
    #[test]
    fn each_lossy_pair_is_written_alike_only_by_its_format() {
        let wrap = |kind: &str, content: Value| {
            let node = json!({"type": kind, "content": content});
            let block = if kind == "decisionItem" {
                json!({"type": "decisionList", "content": [node]})
            } else {
                node
            };
            validate(json!({"type": "doc", "content": [block]}))
                .unwrap_or_else(|e| panic!("{kind}: {e}"))
        };
        for (_, kind, _) in LOSSY {
            let (lone, empty) = (
                wrap(kind, json!([{"type": "hardBreak"}])),
                wrap(kind, json!([])),
            );
            let first = |d: &Doc| no_ids(&d.to_json()["content"][0]);
            let node = |d: &Doc| {
                if *kind == "decisionItem" {
                    first(d)["content"][0].clone()
                } else {
                    first(d)
                }
            };
            assert!(
                lossy_pair(Format::Markdown, &node(&lone), &node(&empty)),
                "{kind} is in the table"
            );
            assert_eq!(
                markdown_of(&lone),
                markdown_of(&empty),
                "{kind}: markdown writes both alike"
            );
            let html = |d: &Doc| to_html(d, &HtmlOpts::default());
            assert_ne!(
                html(&lone),
                html(&empty),
                "{kind}: HTML shows the difference, so it lists no pair"
            );
            assert!(!lossy_pair(Format::Html, &node(&lone), &node(&empty)));
        }
    }

    fn markdown_of(d: &Doc) -> String {
        omz_docmodel::to_markdown(d)
    }

    /// The lookalike cases that caught a reader dropping alignment (98d99e0e's mutation run): they keep passing on the
    /// real reader, so the arm still produces them.
    #[test]
    fn lookalike_seeds_that_caught_a_reader_dropping_alignment() {
        for seed in [
            16_289_377_154_210_230_260,
            3_929_943_469_507_042_740,
            6_740_334_455_453_978_010,
            10_274_507_483_491_101_114,
            10_118_874_768_673_289_096,
        ] {
            run_case(seed, false, true).unwrap_or_else(|e| panic!("{e}"));
        }
    }

    // Soak of 98d99e0e (PROPTEST_RNG_SEED=1255898947289249133): the lookalike arm bolded a word in a code block, which
    // the schema refuses (a generator fault, not a product one); code blocks get no mark from the arm.
    #[test]
    fn the_lookalike_arm_never_marks_code() {
        let mut r = Rng::new(1_255_898_947_289_249_133);
        let mut code = 0;
        for _ in 0..5000 {
            let mut block = docgen::block(&mut r, 1);
            if block["type"] == "codeBlock" {
                let before = block["content"].clone();
                shown_differently(&mut block, &mut r);
                assert_eq!(
                    block["content"], before,
                    "a mark added inside a code block: {block}"
                );
                code += 1;
            }
        }
        assert!(code > 50, "{code} code blocks generated");
    }

    // Soak of 9b56463c (PROPTEST_RNG_SEED=8045471991798884540, seed 1414346459083564080): the lookalike arm put block k's
    // marker on a copy next to k that reads exactly as k; rules.md breaks that tie by document order.
    #[test]
    fn an_identical_copy_next_to_its_block_takes_the_id_and_the_stored_element_stays() {
        let doc = json!({"type": "doc", "content": [
            para("textblock1", None, json!([{"type": "text", "text": "x"}])),
            para("emptynull1", None, json!([])),
            para("emptyleft1", Some("left"), json!([])),
        ]});
        let (y, f, current) = load(&validate(doc).unwrap_or_else(|e| panic!("{e}")));
        let stored = to_markdown_with(&current, &with_ids());
        let sent = stored.replace("<!-- b:emptynull1 -->", "<!-- b:emptyleft1 align=left -->");
        assert_ne!(sent, stored);
        let result = from_markdown_onto(&current, &sent);
        let ids: Vec<Option<&str>> = result.blocks().iter().map(|b| b.block_id()).collect();
        assert_eq!(
            ids[..2],
            [Some("textblock1"), Some("emptyleft1")],
            "both claims untouched: the first one wins"
        );
        assert!(
            ids[2].is_some_and(|id| id != "emptyleft1" && id != "emptynull1"),
            "the other gets a fresh id"
        );
        let element = |d: &YDoc, id: &str| elements(d, &f).get(id).cloned();
        let before = element(&y, "emptyleft1");
        write_y(&mut y.transact_mut(), &f, &result);
        assert_eq!(
            element(&y, "emptyleft1"),
            before,
            "the id keeps its stored element, and its content is the same"
        );
        assert!(
            element(&y, "emptynull1").is_none(),
            "the replaced block is gone"
        );
    }
}
