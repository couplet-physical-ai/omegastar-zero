//! Families 08-15: navigation macros, excerpts and includes, status and Jira, page properties, media,
//! diagrams and math, layouts, legacy columns.
#![expect(
    clippy::cognitive_complexity,
    reason = "one test walks through a whole fixture"
)]
use super::util::{
    attr, convert, count_notes, has_note, mark_attr, marked, of, page_title, s, top_kinds,
};
use omz_docmodel::{NoteKind, RefKind};
use serde_json::json;

#[test]
fn f08_navigation_macros() {
    let imp = convert("08");
    let pages = of(&imp, "childPages");
    let depths: Vec<u64> = pages
        .iter()
        .filter_map(|p| attr(p, "depth").as_u64())
        .collect();
    assert_eq!(
        depths,
        [2, 1, 1, 5],
        "three children macros, then the page tree"
    );
    assert_eq!(
        s(pages[1], "pageId"),
        "00000000-0000-8000-8000-000000000000"
    );
    assert_eq!(page_title(&imp.refs[0].kind), Some("Zorblax test reports"));
    assert!(
        pages[3]
            .attrs
            .get("pageId")
            .is_some_and(serde_json::Value::is_null),
        "@self root → this page"
    );
    let fallbacks: Vec<String> = of(&imp, "paragraph")
        .iter()
        .map(|p| p.plain_text())
        .filter(|t| t.starts_with('['))
        .collect();
    assert_eq!(
        fallbacks.len(),
        6,
        "dynamic macros without the page view stay unmapped"
    );
    assert!(
        fallbacks[0].starts_with("[recently-updated macro — not migrated] spaces=WT; max=10"),
        "{}",
        fallbacks[0]
    );
    for m in [
        "recently-updated",
        "contributors",
        "contributors-summary",
        "contentbylabel",
        "blog-posts",
    ] {
        assert!(has_note(&imp, NoteKind::UnmappedMacro, m), "{m}");
    }
    assert!(has_note(&imp, NoteKind::UnmappedMacro, "pagetreesearch"));
    assert!(
        has_note(&imp, NoteKind::Lossy, "search.box"),
        "livesearch is dropped, noted"
    );
    assert!(
        has_note(&imp, NoteKind::Lossy, "pagetree")
            && has_note(&imp, NoteKind::Lossy, "children.params")
    );
    let detail = imp
        .notes
        .iter()
        .find(|n| n.name == "contentbylabel")
        .map(|n| n.detail.as_str());
    let names = "parameters: showLabels, max, showSpace, sort, reverse, cql";
    assert_eq!(detail, Some(names), "names only, no values");
    assert_eq!(of(&imp, "mention").len(), 1, "profile → mention");
    assert!(marked(&imp, "code").iter().all(|c| !c.is_empty()));
}

#[test]
fn f09_excerpt_include() {
    let imp = convert("09");
    let para = |t: &str| {
        of(&imp, "paragraph")
            .into_iter()
            .find(|p| p.plain_text().starts_with(t))
            .and_then(|p| p.block_id())
    };
    let excerpt = |n: Option<&str>| {
        imp.excerpts
            .iter()
            .find(|e| e.name.as_deref() == n)
            .map(|e| e.block_id.as_str())
    };
    assert_eq!(excerpt(None), para("The Zorblax sprocket is"));
    assert_eq!(excerpt(Some("limits")), para("Hidden named excerpt"));
    assert_eq!(excerpt(Some("torque")), para("Vendor multi-excerpt"));
    assert_eq!(of(&imp, "include").len(), 5);
    let ex: Vec<Option<&str>> = imp
        .refs
        .iter()
        .map(|r| match &r.kind {
            RefKind::Page { excerpt, .. } => excerpt.as_deref(),
            RefKind::Attachment { .. }
            | RefKind::User { .. }
            | RefKind::Space { .. }
            | RefKind::WikiUrl { .. } => Some("?"),
        })
        .collect();
    assert_eq!(ex, [None, Some("limits"), None, None, Some("torque")]);
    let includes = of(&imp, "include");
    assert!(
        includes.iter().all(|i| i
            .attrs
            .get("targetBlockId")
            .is_some_and(serde_json::Value::is_null)),
        "set at load, never here"
    );
    assert!(matches!(&imp.refs[1].kind, RefKind::Page { space_key: Some(k), .. } if k == "OPS"));
    assert!(
        imp.refs
            .iter()
            .all(|r| r.node == "include" && r.attr == "pageId")
    );
    assert!(has_note(&imp, NoteKind::Lossy, "excerpt.hidden"));
}

#[test]
fn f10_status_jira() {
    let imp = convert("10");
    let statuses: Vec<(&str, &str)> = of(&imp, "status")
        .iter()
        .map(|n| (s(n, "text"), s(n, "tone")))
        .collect();
    assert_eq!(
        statuses,
        [
            ("ON TRACK", "success"),
            ("AT RISK", "warning"),
            ("BLOCKED", "error"),
            ("IN REVIEW", "info"),
            ("NEW", "discovery"),
            ("NO COLOUR", "neutral"),
            ("DONE", "success")
        ]
    );
    let href = |t: &str| {
        of(&imp, "text")
            .into_iter()
            .find(|n| n.text.as_deref() == Some(t))
            .and_then(|n| mark_attr(n, "link", "href"))
    };
    assert_eq!(
        href("WID-101").as_deref(),
        Some("https://widgetco.atlassian.net/browse/WID-101")
    );
    assert_eq!(
        href("WID-102").as_deref(),
        Some("https://widgetco.atlassian.net/browse/WID-102")
    );
    let cards: Vec<&str> = of(&imp, "linkCard").iter().map(|c| s(c, "url")).collect();
    assert_eq!(cards.len(), 2);
    assert!(cards[0].starts_with("https://widgetco.atlassian.net/issues/?jql=project%20%3D%20WID"));
    assert!(
        has_note(&imp, NoteKind::Lossy, "jira.table")
            && has_note(&imp, NoteKind::Lossy, "jira.count")
    );
    assert!(
        href("https://widgetco.atlassian.net/browse/WID-103").is_some(),
        "inline smart link stays a link"
    );
}

#[test]
fn f11_page_properties() {
    let imp = convert("11");
    assert_eq!(top_kinds(&imp)[..2], ["table", "table"]);
    let first = &imp.doc.blocks()[0];
    assert_eq!(first.content.len(), 5);
    assert!(
        first
            .content
            .iter()
            .all(|r| r.content[0].kind == "tableHeader" && r.content[1].kind == "tableCell")
    );
    assert_eq!(of(&imp, "mention").len(), 1);
    assert_eq!(s(of(&imp, "status")[0], "tone"), "warning");
    assert_eq!(s(of(&imp, "date")[0], "date"), "2026-11-03");
    assert!(marked(&imp, "link").contains(&"WID-101".to_string()));
    assert!(has_note(&imp, NoteKind::Lossy, "details.hidden"));
    assert!(has_note(&imp, NoteKind::UnmappedMacro, "detailssummary"));
    let last = imp
        .doc
        .blocks()
        .last()
        .map_or_default(omz_docmodel::Node::plain_text);
    assert!(
        last.starts_with("[detailssummary macro — not migrated] id=test-report;"),
        "{last}"
    );
}

#[test]
fn f12_attachments_media() {
    let imp = convert("12");
    let files: Vec<(&str, &str)> = of(&imp, "file")
        .iter()
        .map(|f| (s(f, "name"), s(f, "mime")))
        .collect();
    assert_eq!(files.len(), 5);
    assert_eq!(files[0], ("zorblax-spec-rev-b.pdf", "application/pdf"));
    assert_eq!(files[4], ("spin-test-run-2.mp4", "video/mp4"));
    assert!(matches!(
        &imp.refs[0].kind,
        RefKind::Attachment {
            version_at_save: Some(2),
            owner: None,
            ..
        }
    ));
    let embeds: Vec<(&str, &serde_json::Value)> = of(&imp, "embed")
        .iter()
        .map(|e| (s(e, "provider"), attr(e, "height")))
        .collect();
    assert_eq!(
        embeds,
        [
            ("youtube", &json!(360)),
            ("loom", &json!(null)),
            ("loom", &json!(null))
        ]
    );
    let cards: Vec<&str> = of(&imp, "linkCard").iter().map(|c| s(c, "url")).collect();
    assert_eq!(cards[0], "https://vimeo.example.com/123456");
    assert!(
        cards[1].starts_with("https://docs.google.com/spreadsheets/"),
        "block smart link → linkCard"
    );
    assert_eq!(of(&imp, "image").len(), 3, "gallery with an include list");
    for n in ["attachments", "multimedia.player", "widget.card", "gallery"] {
        assert!(has_note(&imp, NoteKind::Lossy, n), "{n}");
    }
    assert!(
        of(&imp, "paragraph")
            .iter()
            .any(|p| p.plain_text() == "[gallery macro — not migrated]")
    );
}

#[test]
fn f13_diagrams_math() {
    let imp = convert("13");
    let names: Vec<String> = imp
        .refs
        .iter()
        .filter_map(|r| match &r.kind {
            RefKind::Attachment { filename, .. } => Some(format!("{}:{filename}", r.node)),
            RefKind::Page { .. }
            | RefKind::User { .. }
            | RefKind::Space { .. }
            | RefKind::WikiUrl { .. } => None,
        })
        .collect();
    let want = [
        "image:zorblax-spin-flow.png",
        "file:zorblax-spin-flow",
        "image:widget-team-architecture.png",
    ];
    assert_eq!(names[..3], want);
    assert_eq!(
        names[3..],
        [
            "image:pump-loop.png",
            "file:pump-loop",
            "image:zorblax-sequence.png"
        ]
    );
    assert!(
        matches!(&imp.refs[2].kind, RefKind::Attachment { owner: Some(o), .. } if o.content_id.as_deref() == Some("100200600"))
    );
    assert_eq!(attr(of(&imp, "image")[0], "width"), &json!(812));
    let diagram = of(&imp, "diagram");
    assert!(
        diagram[0]
            .plain_text()
            .starts_with("sequenceDiagram\n    Operator->>Rig")
    );
    assert_eq!(s(of(&imp, "codeBlock")[0], "language"), "plantuml");
    let math: Vec<&str> = of(&imp, "math").iter().map(|m| s(m, "latex")).collect();
    assert_eq!(math, ["v_{max} = 2.8\\,\\mathrm{mm/s}", "F = m a"]);
    let blocks: Vec<String> = of(&imp, "mathBlock")
        .iter()
        .map(|m| m.plain_text())
        .collect();
    assert_eq!(
        blocks,
        [
            "\\omega = \\frac{2\\pi \\cdot \\mathrm{rpm}}{60}",
            "E = \\tfrac{1}{2} I \\omega^2"
        ]
    );
    assert!(has_note(&imp, NoteKind::UnmappedMacro, "plantuml"));
    assert_eq!(
        count_notes(&imp, NoteKind::Lossy),
        4,
        "drawio, inc-drawio, gliffy, mermaid-cloud"
    );
}

#[test]
fn f14_layouts() {
    let imp = convert("14");
    let cols = of(&imp, "columns");
    assert_eq!(cols.len(), 7, "the four-column section is two rows of two");
    let widths: Vec<Vec<serde_json::Value>> = cols
        .iter()
        .map(|c| {
            c.content
                .iter()
                .map(|col| attr(col, "width").clone())
                .collect()
        })
        .collect();
    assert_eq!(widths[0], [json!(50.0), json!(50.0)]);
    assert_eq!(widths[1], [json!(33.3), json!(66.7)]);
    assert_eq!(widths[2], [json!(66.7), json!(33.3)]);
    assert_eq!(widths[3], [json!(null), json!(null), json!(null)]);
    assert_eq!(widths[4], [json!(25.0), json!(50.0), json!(25.0)]);
    assert_eq!(
        widths[5..],
        [[json!(null), json!(null)], [json!(null), json!(null)]]
    );
    let quarters: Vec<String> = cols[5..]
        .iter()
        .flat_map(|c| c.content.iter().map(omz_docmodel::Node::plain_text))
        .collect();
    assert_eq!(quarters, ["Q1", "Q2", "Q3", "Q4"]);
    assert_eq!(
        top_kinds(&imp)[..2],
        ["heading", "paragraph"],
        "single section → blocks at top level"
    );
    assert_eq!(cols[1].content[0].content[0].kind, "toc");
    assert!(cols[1].content[1].content.iter().any(|b| b.kind == "panel"));
    assert!(cols[4].content[1].content.iter().any(|b| b.kind == "table"));
    let tail: Vec<String> = imp
        .doc
        .blocks()
        .iter()
        .rev()
        .take(1)
        .map(omz_docmodel::Node::plain_text)
        .collect();
    assert_eq!(tail, ["Fixed-width section from the newest editor."]);
    assert!(has_note(&imp, NoteKind::Lossy, "layout.columns"));
    let width = imp
        .notes
        .iter()
        .find(|n| n.name == "page.width")
        .map(|n| n.detail.as_str());
    assert_eq!(width, Some("page width: full"));
}

#[test]
fn f15_legacy_columns() {
    let imp = convert("15");
    let cols = of(&imp, "columns");
    assert_eq!(cols.len(), 3, "the four-column section is two rows of two");
    let widths: Vec<&serde_json::Value> =
        cols[0].content.iter().map(|c| attr(c, "width")).collect();
    assert_eq!(widths, [&json!(30.0), &json!(70.0)]);
    assert!(cols[0].content[0].content.iter().any(|b| b.kind == "panel"));
    let four: Vec<String> = cols[1..]
        .iter()
        .flat_map(|c| c.content.iter().map(omz_docmodel::Node::plain_text))
        .collect();
    assert_eq!(
        four,
        [
            "Left, no width.",
            "Middle, no width.",
            "Right, no width.",
            "A fourth column."
        ]
    );
    let texts: Vec<String> = imp
        .doc
        .blocks()
        .iter()
        .skip(3)
        .map(omz_docmodel::Node::plain_text)
        .collect();
    assert!(texts.contains(&"A stray column macro outside any section.".to_string()));
    assert!(texts.contains(&"Content wrapped in a div macro.".to_string()));
    assert!(has_note(&imp, NoteKind::Lossy, "section.columns"));
    assert!(has_note(&imp, NoteKind::Lossy, "column.orphan"));
    assert!(has_note(&imp, NoteKind::UnmappedMacro, "div"));
}
