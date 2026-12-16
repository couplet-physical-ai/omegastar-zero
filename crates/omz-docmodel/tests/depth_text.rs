// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Text past the depth bound, through every writer: each token ends on the page or held unread in Yjs, never in
//! neither (a writer refuses typed or stores what the reader reads or holds); validate and the reader agree at 48.
use omz_docmodel::{
    BlockOp, ConfluenceCtx, Doc, FRAGMENT, MAX_DEPTH, Node, OpError, PageRead, SchemaErrorCode,
    WriteSource, apply_ops, from_confluence_storage, from_html, from_markdown, read_full,
    repair_full, validate, write_y, write_y_checked,
};
use proptest::prelude::*;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::env;
use std::fmt::Write as _;
use std::iter;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{
    Doc as YDoc, GetString, ReadTxn, Transact, Xml, XmlElementPrelim, XmlFragmentRef, XmlTextPrelim,
};

#[cfg(test)]
const KINDS: [&str; 5] = ["blockquote", "panel", "bulletList", "taskList", "expand"];

/// One nesting step of `kind` around `inner`, with a token paragraph first; returns (node, levels added).
#[cfg(test)]
fn step(kind: &str, n: usize, tok: &str, inner: Option<Value>) -> (Value, usize) {
    let p = json!({"type": "paragraph", "attrs": {"blockId": format!("p{n:08}x")},
                   "content": [{"type": "text", "text": tok}]});
    let content: Vec<Value> = iter::once(p).chain(inner).collect();
    let id = |k: &str| json!(format!("{k}{n:07}x"));
    match kind {
        "bulletList" | "taskList" => {
            let item = if kind == "bulletList" {
                "listItem"
            } else {
                "taskItem"
            };
            let mut attrs = json!({"blockId": id("i")});
            if item == "taskItem" {
                attrs["checked"] = json!(false);
            }
            let li = json!({"type": item, "attrs": attrs, "content": content});
            (
                json!({"type": kind, "attrs": {"blockId": id("l")}, "content": [li]}),
                2,
            )
        }
        _ => {
            let mut attrs = json!({"blockId": id("c")});
            if kind == "panel" {
                attrs["kind"] = json!("info");
            }
            (json!({"type": kind, "attrs": attrs, "content": content}), 1)
        }
    }
}

/// A page whose deepest token's text sits at `target` levels (doc = 1) or one past it, with a token at every level.
#[cfg(test)]
fn page(kinds: &[usize], target: usize) -> (Value, Vec<(String, usize)>) {
    let mut plan = Vec::new();
    let mut depth = 1;
    let mut i = 0;
    while depth + 2 < target {
        let kind = KINDS[kinds[i % kinds.len()]];
        let add = if kind.ends_with("List") { 2 } else { 1 };
        plan.push((kind, depth + add));
        depth += add;
        i += 1;
    }
    let mut toks = Vec::new();
    let mut inner: Option<Value> = None;
    for (n, (kind, at)) in plan.iter().enumerate().rev() {
        let tok = format!("tok{n:03}q");
        toks.push((tok.clone(), at + 2));
        inner = Some(step(kind, n, &tok, inner).0);
    }
    let top = json!({"type": "paragraph", "attrs": {"blockId": "toppara01x"}, "content": [{"type": "text", "text": "top"}]});
    let content: Vec<Value> = iter::once(top).chain(inner).collect();
    (json!({"type": "doc", "content": content}), toks)
}

#[cfg(test)]
fn cases(default: u32) -> u32 {
    env::var("DOCMODEL_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Writes JSON into Yjs as a peer would, at any depth (no validation).
    fn raw_yjs(doc: &Value) -> (YDoc, XmlFragmentRef) {
        let y = YDoc::new();
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        {
            let mut txn = y.transact_mut();
            for c in doc["content"].as_array().into_iter().flatten() {
                let el = f.push_back(
                    &mut txn,
                    XmlElementPrelim::empty(c["type"].as_str().unwrap_or("paragraph")),
                );
                fill(&mut txn, &el, c);
            }
        }
        (y, f)
    }

    fn fill(txn: &mut yrs::TransactionMut<'_>, el: &yrs::XmlElementRef, v: &Value) {
        for (k, a) in v["attrs"].as_object().into_iter().flatten() {
            let s = a.as_str().map_or_else(|| a.to_string(), String::from);
            el.insert_attribute(txn, k.as_str(), s);
        }
        for c in v["content"].as_array().into_iter().flatten() {
            if c["type"] == "text" {
                el.push_back(txn, XmlTextPrelim::new(c["text"].as_str().unwrap_or("")));
            } else {
                let kid = el.push_back(
                    txn,
                    XmlElementPrelim::empty(c["type"].as_str().unwrap_or("paragraph")),
                );
                fill(txn, &kid, c);
            }
        }
    }

    /// Text of every Yjs element whose block id the read reports unread (held whole).
    fn held_text(y: &YDoc, f: &XmlFragmentRef, read: &PageRead) -> String {
        let txn = y.transact();
        let ids: HashSet<&String> = read.damage.unreadable.keys().collect();
        let mut out = String::new();
        let mut stack: Vec<XmlOut> = f.children(&txn).collect();
        while let Some(c) = stack.pop() {
            if let XmlOut::Element(e) = c {
                let id = e.get_attribute(&txn, "blockId").map(|v| v.to_string(&txn));
                if id.as_ref().is_some_and(|i| ids.contains(i)) {
                    out.push_str(&e.get_string(&txn));
                    out.push('\n');
                } else {
                    stack.extend(e.children(&txn));
                }
            }
        }
        out
    }

    fn page_text(d: &Doc) -> String {
        d.root().plain_text()
    }

    /// Every token is on the page or held unread; none in neither.
    fn accounted(
        y: &YDoc,
        f: &XmlFragmentRef,
        toks: &[(String, usize)],
        what: &str,
    ) -> Result<PageRead, String> {
        let read = read_full(&y.transact(), f);
        let (on, held) = (page_text(&read.doc), held_text(y, f, &read));
        for (t, d) in toks {
            if !on.contains(t.as_str()) && !held.contains(t.as_str()) {
                return Err(format!(
                    "{what}: {t} (text at depth {d}) is neither on the page nor held: {:?}",
                    read.damage
                ));
            }
        }
        Ok(read)
    }

    fn all_on_page(d: &Doc, toks: &[(String, usize)], what: &str) -> Result<(), String> {
        let on = page_text(d);
        match toks.iter().find(|(t, _)| !on.contains(t.as_str())) {
            Some((t, d)) => Err(format!("{what}: {t} (text at depth {d}) lost")),
            None => Ok(()),
        }
    }

    /// A validated document written into a fresh page reads back exactly, with nothing held.
    fn stores_whole(doc: &Doc, what: &str) -> Result<(), String> {
        let y = YDoc::new();
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut y.transact_mut(), &f, doc);
        let back = read_full(&y.transact(), &f);
        if !back.damage.unreadable.is_empty() || !back.damage.lossy.is_empty() {
            return Err(format!(
                "{what}: an accepted document reads back with unread content: {:?}",
                back.damage
            ));
        }
        (back.doc.to_json() == doc.to_json())
            .then_some(())
            .ok_or_else(|| format!("{what}: the read differs from the write"))
    }

    fn raw_path(json: &Value, toks: &[(String, usize)]) -> Result<(), String> {
        let (y, f) = raw_yjs(json);
        let read = accounted(&y, &f, toks, "raw Yjs read")?;
        let mut edited = read.doc.to_json();
        edited["content"][0]["content"] = json!([{"type": "text", "text": "top edited"}]);
        let edited = validate(edited).map_err(|e| format!("read revalidates: {e}"))?;
        for (doc, what) in [
            (&read.doc, "saving the read"),
            (&edited, "an edit elsewhere"),
        ] {
            write_y_checked(&mut y.transact_mut(), &f, doc, WriteSource::Json)
                .map_err(|e| format!("{what}: {e}"))?;
            accounted(&y, &f, toks, what)?;
        }
        stores_whole(&read.doc, "a copy of the read (copy, template, restore)")
    }

    fn json_path(json: &Value, toks: &[(String, usize)], deepest: usize) -> Result<(), String> {
        match validate(json.clone()) {
            Ok(doc) => {
                all_on_page(&doc, toks, "validate")?;
                stores_whole(&doc, "PUT content")
            }
            Err(e) if e.code == SchemaErrorCode::TooDeep && deepest > MAX_DEPTH => Ok(()),
            Err(e) => Err(format!("validate refused text at depth {deepest}: {e}")),
        }
    }

    fn lenient_path(json: &Value, toks: &[(String, usize)]) -> Result<(), String> {
        let root: Node = serde_json::from_value(json.clone()).map_err(|e| e.to_string())?;
        let read = repair_full(root);
        if read.damage.cut.is_some() {
            return Ok(());
        }
        all_on_page(&read.doc, toks, "repair_full without a cut")?;
        stores_whole(&read.doc, "repair_full")
    }

    /// Markdown of the same nesting where markdown has it (blockquotes, lists); other kinds as blockquotes.
    fn markdown(kinds: &[usize], toks: &[(String, usize)]) -> String {
        let mut out = String::from("top\n\n");
        let mut prefix = String::new();
        for (i, (t, _)) in toks.iter().rev().enumerate() {
            match KINDS[kinds[i % kinds.len()]] {
                "bulletList" => prefix.push_str("- "),
                "taskList" => prefix.push_str("- [ ] "),
                _ => prefix.push_str("> "),
            }
            writeln!(out, "{prefix}{t}").unwrap_or_default();
            prefix = prefix
                .chars()
                .map(|c| if c == '>' { '>' } else { ' ' })
                .collect();
            writeln!(out, "{}", prefix.trim_end()).unwrap_or_default();
        }
        out
    }

    fn html(kinds: &[usize], toks: &[(String, usize)]) -> String {
        let mut open = String::from("<p>top</p>");
        let mut close = String::new();
        for (i, (t, _)) in toks.iter().rev().enumerate() {
            let (o, c) = match KINDS[kinds[i % kinds.len()]] {
                "bulletList" => ("<ul><li>", "</li></ul>"),
                "taskList" => ("<ol><li>", "</li></ol>"),
                _ => ("<blockquote>", "</blockquote>"),
            };
            write!(open, "{o}<p>{t}</p>").unwrap_or_default();
            close = format!("{c}{close}");
        }
        format!("{open}{close}")
    }

    fn imported(doc: &Doc, toks: &[(String, usize)], what: &str) -> Result<(), String> {
        all_on_page(doc, toks, what)?;
        stores_whole(doc, what)
    }

    fn ops_path(json: &Value, toks: &[(String, usize)]) -> Result<(), String> {
        let Ok(doc) = validate(json.clone()) else {
            return Ok(());
        };
        let y = YDoc::new();
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut y.transact_mut(), &f, &doc);
        let deepest = toks
            .iter()
            .max_by_key(|(_, d)| *d)
            .map_or_default(|(t, _)| t.clone());
        let n = deepest
            .get(3..6)
            .and_then(|n| n.parse::<usize>().ok())
            .unwrap_or_default();
        let id = format!("p{n:08}x");
        let md = "- ins1q\n  - ins2q\n    > ins3q\n";
        let ops: Vec<BlockOp> =
            serde_json::from_value(json!([{"op": "insert_after", "block_id": id, "markdown": md}]))
                .map_err(|e| e.to_string())?;
        let before = y.transact().state_vector();
        let applied = apply_ops(&mut y.transact_mut(), &f, &ops);
        match applied {
            Ok(_) => {
                let read = read_full(&y.transact(), &f);
                let mut all = toks.to_vec();
                all.extend(["ins1q", "ins2q", "ins3q"].map(|t| (t.to_string(), 0)));
                all_on_page(&read.doc, &all, "apply_ops insert")?;
                read.damage
                    .unreadable
                    .is_empty()
                    .then_some(())
                    .ok_or_else(|| format!("ops stored unread: {:?}", read.damage))
            }
            Err(OpError::InvalidContent { error, .. })
                if error.code == SchemaErrorCode::TooDeep =>
            {
                (y.transact().state_vector() == before)
                    .then_some(())
                    .ok_or_else(|| "a refused op wrote".into())
            }
            Err(e) => Err(format!("apply_ops: {e}")),
        }
    }

    fn every_path(kinds: &[usize], target: usize) -> Result<(), String> {
        let (json, toks) = page(kinds, target);
        let deepest = toks.iter().map(|(_, d)| *d).max().unwrap_or(0);
        raw_path(&json, &toks)?;
        json_path(&json, &toks, deepest)?;
        lenient_path(&json, &toks)?;
        ops_path(&json, &toks)?;
        imported(
            &from_markdown(&markdown(kinds, &toks)),
            &toks,
            "markdown import",
        )?;
        imported(&from_html(&html(kinds, &toks)), &toks, "HTML import")?;
        let storage = html(kinds, &toks)
            .replace("<ol>", "<ul>")
            .replace("</ol>", "</ul>");
        imported(
            &from_confluence_storage(&storage, &ConfluenceCtx::default()).doc,
            &toks,
            "Confluence import",
        )
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: cases(64), failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn text_past_the_depth_bound_is_never_lost(kinds in prop::collection::vec(0..KINDS.len(), 1..6), target in 45usize..54) {
            if let Err(e) = every_path(&kinds, target) {
                prop_assert!(false, "kinds {:?} target {}: {}", kinds, target, e);
            }
        }
    }

    #[test]
    fn every_kind_alone_at_every_depth() {
        for (k, kind) in KINDS.iter().enumerate() {
            for target in 45..54 {
                every_path(&[k], target).unwrap_or_else(|e| panic!("{kind} at {target}: {e}"));
            }
        }
    }

    /// The deepest node `validate` accepts is exactly the deepest the reader reads: an empty block at `MAX_DEPTH`
    /// is accepted and read back as itself (never held), one holding text there is refused.
    #[test]
    fn validate_and_the_reader_agree_at_the_last_level() {
        let leaves = [
            json!({"type": "paragraph", "attrs": {"blockId": "leafpara1x"}}),
            json!({"type": "heading", "attrs": {"blockId": "leafhead1x", "level": 2}}),
            json!({"type": "horizontalRule", "attrs": {"blockId": "leafrule1x"}}),
            json!({"type": "codeBlock", "attrs": {"blockId": "leafcode1x"}}),
        ];
        for leaf in leaves {
            let mut node = leaf.clone();
            for n in (0..MAX_DEPTH - 2).rev() {
                node = json!({"type": "blockquote", "attrs": {"blockId": format!("q{n:08}x")}, "content": [node]});
            }
            let doc = validate(json!({"type": "doc", "content": [node]})).unwrap_or_else(|e| {
                panic!(
                    "{}: an empty block at {MAX_DEPTH} is valid: {e}",
                    leaf["type"]
                )
            });
            stores_whole(&doc, leaf["type"].as_str().unwrap_or(""))
                .unwrap_or_else(|e| panic!("{e}"));
        }
        let mut node = json!({"type": "paragraph", "content": [{"type": "text", "text": "deep"}]});
        for _ in 0..MAX_DEPTH - 2 {
            node = json!({"type": "blockquote", "content": [node]});
        }
        let refused = validate(json!({"type": "doc", "content": [node]})).map(|_| ());
        assert!(
            matches!(refused, Err(ref e) if e.code == SchemaErrorCode::TooDeep),
            "{refused:?}"
        );
    }

    /// A raw Yjs peer writes an empty paragraph at `MAX_DEPTH`: it reads as itself, and saving the read is a no-op.
    #[test]
    fn a_peers_empty_block_at_the_last_level_reads_and_stays() {
        let mut node = json!({"type": "paragraph", "attrs": {"blockId": "leafpara1x"}});
        for n in (0..MAX_DEPTH - 2).rev() {
            node = json!({"type": "blockquote", "attrs": {"blockId": format!("q{n:08}x")}, "content": [node]});
        }
        let (y, f) = raw_yjs(&json!({"type": "doc", "content": [node]}));
        let read = read_full(&y.transact(), &f);
        assert!(read.damage.unreadable.is_empty(), "{:?}", read.damage);
        assert!(read.doc.find_block("leafpara1x").is_some());
        let sv = y.transact().state_vector();
        write_y_checked(&mut y.transact_mut(), &f, &read.doc, WriteSource::Json)
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(y.transact().state_vector(), sv);
    }
}
