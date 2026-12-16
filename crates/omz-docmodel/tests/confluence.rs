//! Confluence storage format → Doc: every fixture family (golden tests in `confluence_parts/`), determinism,
//! placeholder contract and `resolve_refs`.
#[cfg(test)]
mod confluence_parts;

use confluence_parts::util::{all, convert, ctx, fixture, fixtures};
use omz_docmodel::{
    Imported, Node, RefKind, Resolution, from_confluence_storage, has_placeholders, resolve_refs,
    validate,
};
use serde_json::{Map, Value, json};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_fixture_validates_and_keeps_its_text() {
        let names = fixtures();
        assert_eq!(names.len(), 23, "23 fixture families");
        for (name, _) in names {
            convert(&name);
        }
    }

    #[test]
    fn conversion_is_deterministic() {
        for (name, body) in fixtures() {
            let a =
                serde_json::to_string(&from_confluence_storage(&body, &ctx())).unwrap_or_default();
            let b =
                serde_json::to_string(&from_confluence_storage(&body, &ctx())).unwrap_or_default();
            assert!(!a.is_empty() && a == b, "{name}: two conversions differ");
        }
    }

    #[test]
    fn imported_round_trips_through_serde() {
        let imp = from_confluence_storage(&fixture("17"), &ctx());
        let json = serde_json::to_string(&imp).unwrap_or_else(|e| panic!("{e}"));
        let back: Imported = serde_json::from_str(&json).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(back, imp);
        let v: Value = serde_json::from_str(&json).unwrap_or_default();
        assert_eq!(v["refs"][0]["kind"]["kind"], "page");
        assert!(
            v["notes"]
                .as_array()
                .is_some_and(|n| n.iter().any(|n| n["kind"] == "lossy"))
        );
    }

    /// Placeholder values in document order: node attrs (a mention's in its `id`), then link marks.
    fn placeholders(imp: &Imported) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for n in all(imp) {
            let id = (n.kind == "mention").then_some("id");
            let attrs = ["pageId", "attachmentId"]
                .into_iter()
                .chain(id)
                .filter_map(|k| n.attr_str(k));
            let hrefs = n
                .marks
                .iter()
                .filter(|m| m.kind == "link")
                .filter_map(|m| m.attrs.get("href")?.as_str());
            for v in attrs.chain(hrefs) {
                let ph =
                    v.starts_with("00000000-0000-8000-8000-") || v.contains("unresolved.invalid");
                if ph && !out.iter().any(|o| o == v) {
                    out.push(v.to_string());
                }
            }
        }
        out
    }

    #[test]
    fn refs_follow_the_frozen_placeholder_contract() {
        for (name, _) in fixtures() {
            let imp = convert(&name);
            let found = placeholders(&imp);
            let listed: Vec<String> = imp.refs.iter().map(|r| r.placeholder.clone()).collect();
            assert_eq!(
                found, listed,
                "{name}: refs must be the doc's placeholders in document order"
            );
            for (n, r) in imp.refs.iter().enumerate() {
                let want = match r.node.as_str() {
                    "link" => format!("https://unresolved.invalid/cfref/{n}"),
                    _ => format!("00000000-0000-8000-8000-{n:012x}"),
                };
                assert_eq!(r.placeholder, want, "{name}: ref {n}");
                let attr = match r.node.as_str() {
                    "mention" => "id",
                    "link" => "href",
                    "image" | "file" => "attachmentId",
                    _ => "pageId",
                };
                assert_eq!(r.attr, attr, "{name}: ref {n} attr");
                assert!(
                    r.block_id.as_ref().is_some_and(|b| imp
                        .doc
                        .blocks()
                        .iter()
                        .any(|t| t.block_id() == Some(b)))
                );
            }
            let ids: Vec<&str> = all(&imp).into_iter().filter_map(Node::block_id).collect();
            for b in imp
                .anchors
                .iter()
                .map(|a| &a.block_id)
                .chain(imp.excerpts.iter().map(|e| &e.block_id))
            {
                assert!(
                    ids.contains(&b.as_str()),
                    "{name}: anchor/excerpt block {b} missing"
                );
            }
            assert_eq!(has_placeholders(&imp.doc), !imp.refs.is_empty(), "{name}");
        }
    }

    /// Resolves each ref by kind: pages as links or real ids, people by id (an email too, which is dropped), attachments
    /// by id or text.
    fn decide(n: usize, kind: &RefKind, node: &str) -> Resolution {
        let id = format!("019a8f2e-7c1d-7a3b-9c2e-{n:012x}");
        match (kind, node) {
            (RefKind::User { .. }, _) if n.is_multiple_of(2) => Resolution::Set(Map::from_iter([
                ("id".into(), json!(id)),
                ("email".into(), json!(format!("p{n}@example.com"))),
                ("label".into(), json!("P")),
            ])),
            (RefKind::User { .. }, _) => Resolution::ReplaceWithText("@unknown user".into()),
            (RefKind::Page { .. }, "pageLink") if !n.is_multiple_of(2) => {
                Resolution::ReplaceWithLink {
                    href: "https://widgetco.atlassian.net/wiki/x/1".into(),
                    text: "Page".into(),
                }
            }
            (_, "image" | "file") if n.is_multiple_of(2) => Resolution::Set(Map::from_iter([
                ("attachmentId".into(), json!(id)),
                ("blobId".into(), json!(id)),
            ])),
            (_, "image" | "file" | "include" | "childPages") => {
                Resolution::ReplaceWithParagraph("Missing attachment".into())
            }
            (_, "link") => Resolution::ReplaceWithLink {
                href: "https://omz.example.com/app/docs/WT/x".into(),
                text: String::new(),
            },
            _ => Resolution::Set(Map::from_iter([("pageId".into(), json!(id))])),
        }
    }

    #[test]
    fn resolve_refs_clears_every_placeholder() {
        for prefix in ["17", "21", "03", "13", "09", "08"] {
            let imp = convert(prefix);
            assert!(
                has_placeholders(&imp.doc),
                "{prefix}: placeholders before resolution"
            );
            let pos =
                |r: &omz_docmodel::SourceRef| imp.refs.iter().position(|x| x == r).unwrap_or(0);
            let doc = resolve_refs(&imp.doc, &imp.refs, |r| decide(pos(r), &r.kind, &r.node))
                .unwrap_or_else(|e| panic!("{e}"));
            let again = validate(doc.to_json())
                .unwrap_or_else(|e| panic!("{prefix}: resolved doc must validate: {e}"));
            assert_eq!(again, doc);
            assert!(
                !has_placeholders(&doc),
                "{prefix}: placeholders left: {}",
                doc.to_json()
            );
            let emails = all_nodes(&doc)
                .into_iter()
                .filter(|n| n.kind == "mention")
                .filter_map(|n| n.attr_str("email"));
            assert_eq!(
                emails.count(),
                0,
                "{prefix}: a set email is stripped on write"
            );
            let kept = resolve_refs(&imp.doc, &imp.refs, |_| Resolution::Keep)
                .unwrap_or_else(|e| panic!("{e}"));
            assert!(
                has_placeholders(&kept) && kept == imp.doc,
                "{prefix}: Keep changes nothing"
            );
            let twice = resolve_refs(&imp.doc, &imp.refs, |r| decide(pos(r), &r.kind, &r.node))
                .unwrap_or_else(|e| panic!("{e}"));
            assert_eq!(twice, doc, "{prefix}: resolution is deterministic");
        }
    }

    #[test]
    fn resolution_shapes() {
        let imp = convert("17");
        let doc = resolve_refs(&imp.doc, &imp.refs, |r| match (&r.kind, r.node.as_str()) {
            (RefKind::User { .. }, _) => Resolution::ReplaceWithText("@unknown user".into()),
            (_, "pageLink") => Resolution::ReplaceWithLink {
                href: "https://x.example/p".into(),
                text: "Linked".into(),
            },
            _ => Resolution::ReplaceWithText(String::new()),
        })
        .unwrap_or_else(|e| panic!("{e}"));
        let text = omz_docmodel::to_text(&doc);
        assert!(
            text.contains("Mentions: @unknown user and @unknown user (unknown account)"),
            "{text}"
        );
        assert!(text.contains("Same space, title only: Linked."), "{text}");
        assert!(
            text.contains("Same space with a custom body: the SOP."),
            "{text}"
        );
        assert!(!has_placeholders(&doc));
        let bad = resolve_refs(&imp.doc, &imp.refs, |_| {
            Resolution::Set(Map::from_iter([("email".into(), json!(null))]))
        });
        assert!(
            bad.is_err(),
            "a refused value is an error, never a silently kept placeholder"
        );
    }

    #[test]
    fn mention_with_id_and_label_validates() {
        let mention = json!({"type": "mention", "attrs": {"id": "019a8f2e-7c1d-7a3b-9c2e-0123456789ac", "email": "a@example.com", "label": "A"}});
        let doc = json!({"type": "doc", "content": [{"type": "paragraph", "content": [mention]}]});
        let doc = validate(doc).unwrap_or_else(|e| panic!("{e}"));
        let m = &doc.blocks()[0].content[0];
        assert_eq!(
            (m.attr_str("id"), m.attr_str("email"), m.attr_str("label")),
            (
                Some("019a8f2e-7c1d-7a3b-9c2e-0123456789ac"),
                Some("a@example.com"),
                Some("A")
            )
        );
        let imp = convert("21");
        let set = |r: &omz_docmodel::SourceRef| {
            let n = imp.refs.iter().position(|x| x == r).unwrap_or(0);
            let attrs = [
                ("email", json!(format!("p{n}@example.com"))),
                ("id", json!(format!("0190a8f2-7c1d-7a3b-9c2e-{n:012x}"))),
                ("label", json!("Pat")),
            ];
            Resolution::Set(attrs.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
        };
        let resolved = resolve_refs(&imp.doc, &imp.refs, set).unwrap_or_else(|e| panic!("{e}"));
        let again = validate(resolved.to_json()).unwrap_or_else(|e| panic!("{e}"));
        let mentions: Vec<(Option<&str>, Option<&str>)> = all_nodes(&again)
            .into_iter()
            .filter(|n| n.kind == "mention")
            .map(|n| (n.attr_str("id"), n.attr_str("label")))
            .collect();
        assert_eq!(mentions.len(), 6);
        let person = |i: &str| i.starts_with("0190a8f2-7c1d-7a3b-9c2e-");
        assert!(
            mentions
                .iter()
                .all(|(id, label)| id.is_some_and(person) && *label == Some("Pat"))
        );
        assert!(!has_placeholders(&again));
    }

    #[test]
    fn replace_with_paragraph_keeps_the_block_id() {
        let imp = convert("12");
        let files: Vec<(String, String)> = all(&imp)
            .into_iter()
            .filter(|n| n.kind == "file")
            .filter_map(|n| Some((n.block_id()?.to_string(), n.attr_str("name")?.to_string())))
            .collect();
        assert_eq!(files.len(), 5);
        let doc = resolve_refs(&imp.doc, &imp.refs, |r| match &r.kind {
            RefKind::Attachment { filename, .. } if r.node == "file" => {
                Resolution::ReplaceWithParagraph(format!("Missing attachment: {filename}"))
            }
            RefKind::Page { .. }
            | RefKind::Attachment { .. }
            | RefKind::User { .. }
            | RefKind::Space { .. }
            | RefKind::WikiUrl { .. } => Resolution::Keep,
        })
        .unwrap_or_else(|e| panic!("{e}"));
        let doc =
            validate(doc.to_json()).unwrap_or_else(|e| panic!("resolved doc must validate: {e}"));
        for (id, name) in files {
            let block = doc
                .find_block(&id)
                .unwrap_or_else(|| panic!("block {id} lost"));
            assert_eq!(block.kind, "paragraph");
            assert_eq!(block.plain_text(), format!("Missing attachment: {name}"));
        }
        assert!(has_placeholders(&doc), "the gallery images were kept");
    }

    fn all_nodes(doc: &omz_docmodel::Doc) -> Vec<&Node> {
        let mut out = Vec::new();
        let mut stack = vec![doc.root()];
        while let Some(n) = stack.pop() {
            out.push(n);
            stack.extend(n.content.iter().rev());
        }
        out
    }

    #[test]
    fn anchor_macros_bind_to_the_block_holding_them() {
        let a = |n: &str| {
            format!(
                r#"<ac:structured-macro ac:name="anchor"><ac:parameter ac:name="">{n}</ac:parameter></ac:structured-macro>"#
            )
        };
        let input = format!(
            r##"<p>{}</p><h2>Next</h2><ac:structured-macro ac:name="info"><ac:rich-text-body>{}<p>Body</p></ac:rich-text-body></ac:structured-macro><p>Text {} here <a href="#Mypage-Next">up</a> <a href="#in-panel">p</a></p>"##,
            a("lonely"),
            a("in-panel"),
            a("in-text")
        );
        let imp = from_confluence_storage(&input, &ctx());
        let id = |i: usize| imp.doc.blocks()[i].block_id().map(String::from);
        let found = |n: &str| {
            imp.anchors
                .iter()
                .find(|x| x.name == n)
                .map(|x| (Some(x.block_id.clone()), x.heading))
        };
        assert_eq!(
            imp.doc.blocks().len(),
            3,
            "the anchor leaves no visible node"
        );
        assert_eq!(
            found("lonely"),
            Some((id(0), false)),
            "alone in an empty paragraph → the next block"
        );
        assert_eq!(found("Next"), Some((id(0), true)));
        assert_eq!(
            found("in-panel"),
            Some((id(1), false)),
            "loose in a panel body → the panel"
        );
        assert_eq!(
            found("in-text"),
            Some((id(2), false)),
            "inside text → that paragraph"
        );
        assert_eq!(
            omz_docmodel::to_text(&imp.doc),
            "Next\nBody\nText here up p"
        );
        let anchors: Vec<Option<&str>> = imp
            .refs
            .iter()
            .map(|r| match &r.kind {
                RefKind::Page {
                    anchor, content_id, ..
                } if content_id.as_deref() == Some("100200999") => anchor.as_deref(),
                RefKind::Page { .. }
                | RefKind::Attachment { .. }
                | RefKind::User { .. }
                | RefKind::Space { .. }
                | RefKind::WikiUrl { .. } => Some("?"),
            })
            .collect();
        assert_eq!(
            anchors,
            [Some("Next"), Some("in-panel")],
            "`#Title-Heading` links name the recorded anchor"
        );
    }

    /// Reports count pages per `(kind, name)`, so lossy and invalid notes must use a published code.
    #[test]
    fn note_names_are_stable_codes() {
        use omz_docmodel::{NOTE_CODES, NoteKind, from_confluence_storage};
        let hostile = [
            "<ac:layout><ac:layout-section ac:type=\"four_equal\"><ac:layout-cell><p>a</p></ac:layout-cell><ac:layout-cell><p>b</p></ac:layout-cell><ac:layout-cell><p>c</p></ac:layout-cell><ac:layout-cell><p>d</p></ac:layout-cell></ac:layout-section></ac:layout>",
            "<p><a href=\"javascript:x\">x</a><a href=\"rel/path\">y</a></p>",
            &"<blockquote>".repeat(200),
        ];
        let inputs = fixtures()
            .into_iter()
            .map(|(_, b)| b)
            .chain(hostile.iter().map(ToString::to_string));
        for body in inputs {
            let imp = from_confluence_storage(&body, &ctx());
            for n in imp
                .notes
                .iter()
                .filter(|n| matches!(n.kind, NoteKind::Lossy | NoteKind::Invalid))
            {
                assert!(
                    NOTE_CODES.contains(&n.name.as_str()),
                    "unpublished note code `{}`",
                    n.name
                );
            }
        }
    }
}
