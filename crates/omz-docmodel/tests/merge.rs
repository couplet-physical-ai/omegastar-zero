//! The agent write-back path: read as markdown with ids, edit one block, write the whole page back. Untouched
//! blocks, including every shape the markdown dialect documents as lossy, must not change in Yjs at all.
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use omz_docmodel::{
    Doc, FRAGMENT, HtmlOpts, MarkdownOpts, from_html_onto, from_markdown, from_markdown_onto,
    read_y, to_html, to_markdown_with, validate, write_y,
};
use serde_json::{Value, json};
use yrs::types::xml::XmlFragment;
use yrs::{Doc as YDoc, ReadTxn, Transact, XmlFragmentRef, XmlOut};

#[cfg(test)]
fn text(t: &str) -> Value {
    json!({"type": "text", "text": t})
}

#[cfg(test)]
fn p(id: &str, content: Value) -> Value {
    json!({"type": "paragraph", "attrs": {"blockId": id}, "content": content})
}

/// One block per documented lossy shape, plus the paragraph the agent edits.
#[cfg(test)]
fn page() -> Value {
    let bold = json!({"type": "text", "text": " bold edges ", "marks": [{"type": "bold"}]});
    let hard = json!({"type": "hardBreak", "marks": [{"type": "italic"}]});
    let mention = json!({"type": "mention", "attrs": {"email": "ana@example.com", "label": ""}});
    let date =
        json!({"type": "date", "attrs": {"date": "2026-11-13"}, "marks": [{"type": "code"}]});
    let cell =
        |id: &str, t: &str| json!({"type": "tableCell", "content": [p(id, json!([text(t)]))]});
    json!({"type": "doc", "content": [
        p("editme0001", json!([text("Ship on Friday")])),
        p("lossbold01", json!([text("a"), bold, text("b")])),
        p("losshard01", json!([text("line one"), hard, text("line two")])),
        p("lossatom01", json!([text("hi "), mention, text(" on "), date])),
        {"type": "codeBlock", "attrs": {"blockId": "lossmerm01", "language": "mermaid"}, "content": [text("graph TD\n  A --> B")]},
        {"type": "codeBlock", "attrs": {"blockId": "lossmath01", "language": "math"}, "content": [text("x^2")]},
        p("lossonly01", json!([{"type": "hardBreak"}])),
        p("lossnl0001", json!([text("soft\nnewline")])),
        {"type": "table", "attrs": {"blockId": "losstbl001"}, "content": [
            {"type": "tableRow", "content": [cell("cellid0001", "A"), cell("cellid0002", "B")]}]},
        p("tailpara01", json!([text("end")]))]})
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::branch::Branch;

    fn load() -> (YDoc, XmlFragmentRef, Doc) {
        let doc = validate(page()).unwrap_or_else(|e| panic!("{e}"));
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut y.transact_mut(), &frag, &doc);
        let read = read_y(&y.transact(), &frag);
        (y, frag, read)
    }

    /// Every Yjs item under each top-level element: element and text ids, in order.
    fn items(y: &YDoc, frag: &XmlFragmentRef) -> Vec<Vec<String>> {
        let txn = y.transact();
        let mut out = Vec::new();
        for child in frag.children(&txn) {
            let mut ids = Vec::new();
            collect(&txn, &child, &mut ids);
            out.push(ids);
        }
        out
    }

    fn collect<T: ReadTxn>(txn: &T, n: &XmlOut, ids: &mut Vec<String>) {
        match n {
            XmlOut::Element(e) => {
                let b: &Branch = e.as_ref();
                ids.push(format!("{:?}", b.id()));
                e.children(txn).for_each(|c| collect(txn, &c, ids));
            }
            XmlOut::Text(t) => {
                let b: &Branch = t.as_ref();
                ids.push(format!(
                    "{:?}{:?}",
                    b.id(),
                    yrs::GetString::get_string(t, txn)
                ));
            }
            XmlOut::Fragment(_) => {}
        }
    }

    #[test]
    fn lossy_shapes_are_lossy_through_plain_markdown() {
        let (_, _, doc) = load();
        let md = to_markdown_with(
            &doc,
            &MarkdownOpts {
                block_ids: true,
                ..MarkdownOpts::default()
            },
        );
        assert_ne!(
            from_markdown(&md),
            doc,
            "the fixture must exercise real lossy cases"
        );
    }

    #[test]
    fn agent_write_back_touches_only_the_edited_block() {
        let (y, frag, doc) = load();
        let before = items(&y, &frag);
        let md = to_markdown_with(
            &doc,
            &MarkdownOpts {
                block_ids: true,
                ..MarkdownOpts::default()
            },
        );
        let edited = md.replacen("Ship on Friday", "Ship on Monday", 1);
        assert_ne!(edited, md);
        let next = from_markdown_onto(&doc, &edited);
        assert!(validate(next.to_json()).is_ok());
        write_y(&mut y.transact_mut(), &frag, &next);
        let after = items(&y, &frag);
        assert_eq!(after.len(), before.len());
        assert_ne!(after[0], before[0], "the edited paragraph changed");
        assert_eq!(
            after[1..],
            before[1..],
            "every untouched block keeps all of its Yjs items and text"
        );
        let read = read_y(&y.transact(), &frag);
        assert_eq!(read.blocks()[1..], doc.blocks()[1..]);
        assert_eq!(read.blocks()[0].plain_text(), "Ship on Monday");
    }

    #[test]
    fn unchanged_markdown_is_a_no_op() {
        let (y, frag, doc) = load();
        let md = to_markdown_with(
            &doc,
            &MarkdownOpts {
                block_ids: true,
                ..MarkdownOpts::default()
            },
        );
        let sv = y.transact().state_vector();
        write_y(&mut y.transact_mut(), &frag, &from_markdown_onto(&doc, &md));
        assert_eq!(
            y.transact().state_vector(),
            sv,
            "writing back what was read changes nothing"
        );
    }

    #[test]
    fn edited_lossy_block_is_rewritten_and_others_kept() {
        let (_, _, doc) = load();
        let md = to_markdown_with(
            &doc,
            &MarkdownOpts {
                block_ids: true,
                ..MarkdownOpts::default()
            },
        );
        let next = from_markdown_onto(&doc, &md.replacen("line two", "line 2", 1));
        assert!(
            next.find_block("losshard01")
                .is_some_and(|b| b.plain_text().contains("line 2"))
        );
        for id in [
            "lossbold01",
            "lossatom01",
            "lossmerm01",
            "lossmath01",
            "lossonly01",
            "lossnl0001",
            "losstbl001",
        ] {
            assert_eq!(next.find_block(id), doc.find_block(id), "{id} untouched");
        }
    }

    #[test]
    fn nested_edits_keep_sibling_items_and_cells() {
        let bold = json!({"type": "text", "text": " edge ", "marks": [{"type": "bold"}]});
        let item = |id: &str, pid: &str, c: Value| json!({"type": "listItem", "attrs": {"blockId": id}, "content": [p(pid, c)]});
        let cell =
            |id: &str, t: &str| json!({"type": "tableCell", "content": [p(id, json!([text(t)]))]});
        let doc = validate(json!({"type": "doc", "content": [
        {"type": "bulletList", "attrs": {"blockId": "list000001"}, "content": [
            item("item000001", "ipara00001", json!([text("first")])),
            item("item000002", "ipara00002", json!([text("x"), bold, text("y")]))]},
        {"type": "table", "attrs": {"blockId": "table00001"}, "content": [
            {"type": "tableRow", "content": [cell("cellp00001", "Alpha"), cell("cellp00002", "Beta")]}]}]}))
    .unwrap_or_else(|e| panic!("{e}"));
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut y.transact_mut(), &frag, &doc);
        let doc = read_y(&y.transact(), &frag);
        let md = to_markdown_with(
            &doc,
            &MarkdownOpts {
                block_ids: true,
                ..MarkdownOpts::default()
            },
        );
        let edited = md.replacen("first", "1st", 1).replacen("Alpha", "Alef", 1);
        let next = from_markdown_onto(&doc, &edited);
        assert_eq!(
            next.find_block("item000002"),
            doc.find_block("item000002"),
            "untouched item keeps its bold edges"
        );
        assert_eq!(
            next.find_block("cellp00002"),
            doc.find_block("cellp00002"),
            "untouched cell keeps its paragraph"
        );
        assert!(
            next.find_block("cellp00001")
                .is_some_and(|b| b.plain_text() == "Alef"),
            "edited cell keeps its id"
        );
        let before = items(&y, &frag);
        write_y(&mut y.transact_mut(), &frag, &next);
        let after = items(&y, &frag);
        let tail = |v: &Vec<String>, k: &str| {
            v.iter()
                .skip_while(|s| !s.contains(k))
                .cloned()
                .collect::<Vec<_>>()
        };
        assert_eq!(tail(&after[1], "Beta"), tail(&before[1], "Beta"));
        assert_eq!(after[0].iter().filter(|s| s.contains("edge")).count(), 1);
        assert_eq!(read_y(&y.transact(), &frag), next);
    }

    #[test]
    fn pipe_table_cells_keep_their_paragraphs() {
        let head = |id: &str, t: &str| json!({"type": "tableHeader", "content": [p(id, json!([text(t)]))]});
        let cell =
            |id: &str, t: &str| json!({"type": "tableCell", "content": [p(id, json!([text(t)]))]});
        let doc =
        validate(json!({"type": "doc", "content": [{"type": "table", "attrs": {"blockId": "table00001"}, "content": [
        {"type": "tableRow", "content": [head("headp00001", "Name"), head("headp00002", "Value")]},
        {"type": "tableRow", "content": [cell("cellp00001", "Alpha"), cell("cellp00002", "Beta")]}]}]}))
        .unwrap_or_else(|e| panic!("{e}"));
        let md = to_markdown_with(
            &doc,
            &MarkdownOpts {
                block_ids: true,
                ..MarkdownOpts::default()
            },
        );
        assert!(
            md.contains("| Name"),
            "a simple table is a pipe table: {md}"
        );
        let next = from_markdown_onto(&doc, &md.replacen("Alpha", "Alef", 1));
        for id in ["headp00001", "headp00002", "cellp00002"] {
            assert_eq!(next.find_block(id), doc.find_block(id), "{id} untouched");
        }
        assert!(
            next.find_block("cellp00001")
                .is_some_and(|b| b.plain_text() == "Alef"),
            "edited cell keeps its id"
        );
    }

    #[test]
    fn a_block_cannot_take_another_blocks_identity() {
        let (_, _, doc) = load();
        let md = to_markdown_with(
            &doc,
            &MarkdownOpts {
                block_ids: true,
                ..MarkdownOpts::default()
            },
        );
        let stolen = format!("<!-- b:tailpara01 -->\nimpostor\n\n{md}");
        let next = from_markdown_onto(&doc, &stolen);
        assert!(validate(next.to_json()).is_ok());
        let holders: Vec<String> = next
            .blocks()
            .iter()
            .filter(|b| b.block_id() == Some("tailpara01"))
            .map(omz_docmodel::Node::plain_text)
            .collect();
        assert_eq!(
            holders,
            ["end"],
            "the original block keeps its id, the pasted one gets a fresh id"
        );
        assert_eq!(next.find_block("tailpara01"), doc.find_block("tailpara01"));
    }

    #[test]
    fn html_write_back_touches_only_the_edited_block() {
        let (y, frag, doc) = load();
        let before = items(&y, &frag);
        let html = to_html(&doc, &HtmlOpts::default());
        let edited = html.replacen("Ship on Friday", "Ship on Monday", 1);
        assert_ne!(edited, html);
        let sv = y.transact().state_vector();
        write_y(&mut y.transact_mut(), &frag, &from_html_onto(&doc, &html));
        assert_eq!(
            y.transact().state_vector(),
            sv,
            "writing back the HTML that was read changes nothing"
        );
        let next = from_html_onto(&doc, &edited);
        assert!(validate(next.to_json()).is_ok());
        write_y(&mut y.transact_mut(), &frag, &next);
        let after = items(&y, &frag);
        assert_ne!(after[0], before[0], "the edited paragraph changed");
        assert_eq!(
            after[1..],
            before[1..],
            "every untouched block keeps all of its Yjs items and text"
        );
        assert_eq!(
            read_y(&y.transact(), &frag).blocks()[0].plain_text(),
            "Ship on Monday"
        );
    }

    #[test]
    fn html_block_cannot_take_another_blocks_identity() {
        let (_, _, doc) = load();
        let html = to_html(&doc, &HtmlOpts::default());
        let stolen = format!("<p data-block-id=\"tailpara01\">impostor</p>{html}");
        let next = from_html_onto(&doc, &stolen);
        assert!(validate(next.to_json()).is_ok());
        let holders: Vec<String> = next
            .blocks()
            .iter()
            .filter(|b| b.block_id() == Some("tailpara01"))
            .map(omz_docmodel::Node::plain_text)
            .collect();
        assert_eq!(
            holders,
            ["end"],
            "the original block keeps its id, the pasted one gets a fresh id"
        );
        assert_eq!(next.find_block("tailpara01"), doc.find_block("tailpara01"));
    }
}
