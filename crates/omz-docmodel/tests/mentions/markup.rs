//! The mention markup `@[Name](person:<uuid>)` in Markdown: written for every mention with an id and a label, read
//! back as the same `mention` node, next to the older `:mention[Name]{id=…}` directive and the `[@Name](person:…)`
//! form a rich-text export gives.
use super::ANA;
use omz_docmodel::{Doc, Node, PersonId, from_markdown, mentions, to_markdown, validate};
use serde_json::json;

const BEA: &str = "0190a8f2-7c1d-7a3b-9c2e-0123456789cd";

fn found(d: &Doc) -> Vec<(Option<String>, Option<String>)> {
    let mut out = Vec::new();
    let mut stack: Vec<&Node> = vec![d.root()];
    while let Some(n) = stack.pop() {
        if n.kind == "mention" {
            out.push((
                n.attr_str("id").map(String::from),
                n.attr_str("label").map(String::from),
            ));
        }
        stack.extend(n.content.iter().rev());
    }
    out
}

fn one(id: Option<&str>, label: &str) -> Vec<(Option<String>, Option<String>)> {
    vec![(id.map(String::from), Some(label.to_string()))]
}

fn page(kids: &[serde_json::Value]) -> Doc {
    let doc = json!({"type": "doc", "content": [{"type": "paragraph", "content": kids}]});
    validate(doc).unwrap_or_else(|e| panic!("{e:?}"))
}

fn mention(id: Option<&str>, label: &str) -> serde_json::Value {
    json!({"type": "mention", "attrs": {"id": id, "label": label}})
}

#[test]
fn a_mention_is_written_as_the_shared_markup() {
    let d = page(&[
        json!({"type": "text", "text": "ask "}),
        mention(Some(ANA), "Ana Ruiz"),
    ]);
    assert_eq!(
        to_markdown(&d).trim_end(),
        format!("ask @[Ana Ruiz](person:{ANA})")
    );
}

#[test]
fn the_shared_markup_reads_back_as_the_same_mention() {
    let d = page(&[mention(Some(ANA), "Ana Ruiz")]);
    let again = from_markdown(&to_markdown(&d));
    assert_eq!(found(&again), one(Some(ANA), "Ana Ruiz"));
    assert_eq!(
        found(&from_markdown(&to_markdown(&again))),
        one(Some(ANA), "Ana Ruiz")
    );
}

#[test]
fn the_older_directive_and_the_export_form_read_as_the_same_mention() {
    for md in [
        format!(":mention[Ana Ruiz]{{id={ANA}}}"),
        format!("@[Ana Ruiz](person:{ANA})"),
        format!("[@Ana Ruiz](person:{ANA})"),
        format!("@[Ana Ruiz](person:{})", ANA.to_uppercase()),
    ] {
        let d = from_markdown(&md);
        assert_eq!(found(&d), one(Some(ANA), "Ana Ruiz"), "{md}");
        assert_eq!(
            to_markdown(&d).trim_end(),
            format!("@[Ana Ruiz](person:{ANA})"),
            "{md}"
        );
    }
}

#[test]
fn brackets_and_backslashes_in_a_name_are_escaped_and_read_back() {
    let d = page(&[mention(Some(ANA), r"A]na\B")]);
    let md = to_markdown(&d);
    assert_eq!(md.trim_end(), format!(r"@[A\]na\\B](person:{ANA})"));
    assert_eq!(found(&from_markdown(&md)), one(Some(ANA), r"A]na\B"));
}

#[test]
fn a_mention_without_a_name_keeps_the_directive() {
    let d = page(&[json!({"type": "mention", "attrs": {"id": ANA}})]);
    let md = to_markdown(&d);
    assert!(md.starts_with(":mention"), "{md}");
    assert_eq!(
        found(&from_markdown(&md)).first().and_then(|m| m.0.clone()),
        Some(ANA.to_string())
    );
}

#[test]
fn a_name_over_two_lines_keeps_the_directive() {
    let d = page(&[mention(Some(ANA), "Ana\nRuiz")]);
    let md = to_markdown(&d);
    assert!(md.starts_with(":mention["), "{md}");
    assert_eq!(found(&from_markdown(&md)), one(Some(ANA), "Ana\nRuiz"));
}

#[test]
fn other_links_stay_links_or_text() {
    for md in [
        format!("@[Plan](doc:{ANA})"),
        format!("@[](person:{ANA})"),
        "@[Ana](person:not-an-id)".to_string(),
        format!("@[Ana](Person:{ANA})"),
        format!("[Ana](person:{ANA})"),
        format!("`@[Ana](person:{ANA})`"),
        format!(r"\@[Ana](person:{ANA})"),
        format!("@[Ana\nRuiz](person:{ANA})"),
        format!("@[Ana](person:{ANA}"),
    ] {
        assert_eq!(found(&from_markdown(&md)), Vec::new(), "{md}");
    }
}

#[test]
fn a_mention_sits_inside_a_line_of_text() {
    let d = from_markdown(&format!(
        "hi @[Ana](person:{ANA}) and @[Bea](person:{BEA})."
    ));
    assert_eq!(
        found(&d),
        [one(Some(ANA), "Ana"), one(Some(BEA), "Bea")].concat()
    );
    assert_eq!(
        to_markdown(&d).trim_end(),
        format!("hi @[Ana](person:{ANA}) and @[Bea](person:{BEA}).")
    );
}

#[test]
fn mentions_lists_each_person_once_in_document_order() {
    let d = page(&[
        mention(Some(BEA), "Bea"),
        mention(None, "Nobody"),
        mention(Some(ANA), "Ana"),
        mention(Some(BEA), "Bea again"),
    ]);
    let want: Vec<PersonId> = [BEA, ANA]
        .iter()
        .map(|s| PersonId::parse_str(s).unwrap_or_else(|e| panic!("{e}")))
        .collect();
    assert_eq!(mentions(&d), want);
    assert_eq!(
        mentions(&page(&[json!({"type": "text", "text": "x"})])),
        Vec::<PersonId>::new()
    );
}
