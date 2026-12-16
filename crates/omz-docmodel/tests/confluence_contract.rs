//! Refs contract amendments 5-7 and the importer's quiet-macro list: whole-page vs excerpt includes,
//! `ReplaceWithPageLink`, typed resolution errors, derived text that never shows a placeholder, quiet macros.
#[cfg(test)]
#[path = "confluence_parts/util.rs"]
mod util;

use omz_docmodel::{
    ConfluenceCtx, Imported, NoteKind, RefKind, Resolution, from_confluence_storage,
    has_placeholders, outline, refs, resolve_refs, to_text, validate,
};
use serde_json::{Map, json};
use std::collections::BTreeSet;
use util::{assert_no_text_lost, ctx, fixtures};

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE_ID: &str = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";

    fn convert(body: &str) -> Imported {
        from_confluence_storage(body, &ctx())
    }

    fn page_ref(name: &str, extra: &str) -> String {
        let link = "<ac:parameter ac:name=\"\"><ac:link><ri:page ri:content-title=\"Target\"/></ac:link></ac:parameter>";
        format!("<ac:structured-macro ac:name=\"{name}\">{link}{extra}</ac:structured-macro>")
    }

    #[test]
    fn includes_say_whole_page_or_excerpt() {
        let named = page_ref(
            "excerpt-include",
            "<ac:parameter ac:name=\"name\">limits</ac:parameter>",
        );
        let body = [
            page_ref("include", ""),
            page_ref("excerpt-include", ""),
            named,
        ]
        .concat();
        let imp = convert(&body);
        let kinds: Vec<(bool, Option<&str>)> = imp
            .refs
            .iter()
            .map(|r| match &r.kind {
                RefKind::Page {
                    whole_page,
                    excerpt,
                    ..
                } => (*whole_page, excerpt.as_deref()),
                other @ RefKind::Attachment { .. }
                | other @ RefKind::User { .. }
                | other @ RefKind::Space { .. }
                | other @ RefKind::WikiUrl { .. } => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(
            kinds,
            [(true, None), (false, None), (false, Some("limits"))]
        );
        assert!(
            imp.doc
                .blocks()
                .iter()
                .all(|b| b.kind == "include" && b.attrs["targetBlockId"].is_null())
        );
        let old = json!({"kind": "page", "content_id": null, "space_key": null, "title": "T", "posting_day": null,
        "anchor": null, "excerpt": null});
        let parsed: RefKind = serde_json::from_value(old).unwrap_or_else(|e| panic!("{e}"));
        assert!(
            matches!(
                parsed,
                RefKind::Page {
                    whole_page: false,
                    ..
                }
            ),
            "absent whole_page reads as false"
        );
    }

    #[test]
    fn replace_with_page_link_keeps_block_ids() {
        let inline = "<p>See <ac:link><ri:page ri:content-title=\"Target\"/></ac:link>, <ac:link><ri:page ri:content-title=\"Target\"/><ac:plain-text-link-body><![CDATA[custom body]]></ac:plain-text-link-body></ac:link> and <a href=\"https://widgetco.atlassian.net/wiki/spaces/WT/pages/123/X\">wiki</a>.</p>";
        let imp = convert(&[page_ref("excerpt-include", ""), inline.to_string()].concat());
        let include_id = imp.doc.blocks()[0].block_id().map(String::from);
        let link = |_: &omz_docmodel::SourceRef| Resolution::ReplaceWithPageLink {
            page_id: PAGE_ID.into(),
            target_block_id: Some("pn1aaaaaaa".into()),
        };
        let doc = resolve_refs(&imp.doc, &imp.refs, link).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(validate(doc.to_json()).as_ref(), Ok(&doc));
        assert!(!has_placeholders(&doc));
        let first = &doc.blocks()[0];
        assert_eq!(
            (first.kind.as_str(), first.block_id().map(String::from)),
            ("paragraph", include_id)
        );
        let links: Vec<_> = all_nodes(&doc)
            .into_iter()
            .filter(|n| n.kind == "pageLink")
            .collect();
        assert_eq!(links.len(), 2, "the include and the inline page link");
        assert!(links.iter().all(|l| l.attr_str("pageId") == Some(PAGE_ID)
            && l.attr_str("targetBlockId") == Some("pn1aaaaaaa")));
        let text = to_text(&doc);
        assert!(
            text.contains("custom body") && text.contains("wiki"),
            "link marks are removed, their text kept: {text}"
        );
    }

    #[test]
    fn refused_values_are_typed_errors() {
        let imp = convert(&page_ref("include", ""));
        let bad = |_: &omz_docmodel::SourceRef| {
            Resolution::Set(Map::from_iter([("pageId".into(), json!("nope"))]))
        };
        let err = resolve_refs(&imp.doc, &imp.refs, bad)
            .err()
            .unwrap_or_else(|| panic!("must fail"));
        assert_eq!(
            (err.index, err.attr.as_str(), err.placeholder.as_str()),
            (0, "pageId", imp.refs[0].placeholder.as_str())
        );
        let unknown = |_: &omz_docmodel::SourceRef| {
            Resolution::Set(Map::from_iter([("colour".into(), json!("x"))]))
        };
        assert!(resolve_refs(&imp.doc, &imp.refs, unknown).is_err());
        let bad_link = |_: &omz_docmodel::SourceRef| Resolution::ReplaceWithPageLink {
            page_id: "x".into(),
            target_block_id: None,
        };
        assert!(resolve_refs(&imp.doc, &imp.refs, bad_link).is_err());
        let ok = resolve_refs(&imp.doc, &imp.refs, |_| {
            Resolution::Set(Map::from_iter([("pageId".into(), json!(PAGE_ID))]))
        });
        assert!(ok.is_ok_and(|d| !has_placeholders(&d)));
    }

    #[test]
    fn derived_text_never_shows_placeholders() {
        let user = "<p>Ping <ac:link><ri:user ri:account-id=\"557058:abc\"/></ac:link> now.</p>";
        let mut bodies: Vec<String> = fixtures().into_iter().map(|(_, b)| b).collect();
        bodies.push(user.to_string());
        for body in &bodies {
            let imp = convert(body);
            let text = to_text(&imp.doc);
            let heads: String = outline(&imp.doc).into_iter().map(|h| h.text).collect();
            let r = serde_json::to_string(&refs(&imp.doc)).unwrap_or_default();
            for hay in [&text, &heads, &r] {
                assert!(
                    !hay.contains("unresolved.invalid")
                        && !hay.contains("00000000-0000-8000-8000-"),
                    "{hay}"
                );
            }
        }
        assert!(to_text(&convert(user).doc).contains("Ping @unknown user now."));
    }

    fn quiet(names: &[&str]) -> ConfluenceCtx {
        ConfluenceCtx {
            quiet_macros: names
                .iter()
                .map(ToString::to_string)
                .collect::<BTreeSet<_>>(),
            ..ctx()
        }
    }

    #[test]
    fn quiet_macros_show_one_line_and_keep_bodies() {
        let bare = "<ac:structured-macro ac:name=\"recently-updated\"><ac:parameter ac:name=\"spaces\">WT</ac:parameter></ac:structured-macro>";
        let bodied = "<ac:structured-macro ac:name=\"recently-updated\"><ac:rich-text-body><p>keep me</p></ac:rich-text-body></ac:structured-macro>";
        let loud = from_confluence_storage(bare, &ctx());
        assert!(to_text(&loud.doc).contains("spaces=WT"));
        let q = quiet(&["recently-updated"]);
        let imp = from_confluence_storage(bare, &q);
        assert_eq!(
            to_text(&imp.doc),
            "[recently-updated \u{2014} not migrated]"
        );
        let note = imp.notes.iter().find(|n| n.kind == NoteKind::UnmappedMacro);
        assert_eq!(
            note.map(|n| (n.name.as_str(), n.detail.as_str())),
            Some(("recently-updated", "parameters: spaces"))
        );
        assert_eq!(loud.notes, imp.notes, "the same notes either way");
        let kept = from_confluence_storage(bodied, &q);
        assert_eq!(
            to_text(&kept.doc),
            "[recently-updated \u{2014} not migrated]\nkeep me"
        );
    }

    #[test]
    fn quiet_set_never_loses_body_text() {
        let names = [
            "acme-burnup-chart",
            "com.example.widget-calculator",
            "recently-updated",
            "contributors",
            "contributors-summary",
            "livesearch",
            "blog-posts",
            "contentbylabel",
            "tasks-report-macro",
            "space-details",
            "create-from-template",
            "loremipsum",
            "legacy-wiki-macro",
            "toc-zone",
            "div",
            "detailssummary",
        ];
        let q = quiet(&names);
        for (name, body) in fixtures() {
            let imp = from_confluence_storage(&body, &q);
            assert!(validate(imp.doc.to_json()).is_ok(), "{name}");
            assert_no_text_lost(&name, &body, &imp);
            assert_eq!(
                imp.notes.len(),
                from_confluence_storage(&body, &ctx()).notes.len(),
                "{name}: same note count"
            );
        }
    }

    fn all_nodes(doc: &omz_docmodel::Doc) -> Vec<&omz_docmodel::Node> {
        fn walk<'a>(n: &'a omz_docmodel::Node, out: &mut Vec<&'a omz_docmodel::Node>) {
            out.push(n);
            n.content.iter().for_each(|c| walk(c, out));
        }
        let mut out = Vec::new();
        walk(doc.root(), &mut out);
        out
    }
}
