//! Families 16-22: images, links and mentions, emoticons/dates/placeholders, ADF extensions, HTML and unknown
//! macros, and the two composite pages.
#![expect(
    clippy::cognitive_complexity,
    reason = "one test walks through a whole fixture"
)]
use super::util::{attr, convert, has_note, mark_attr, marked, of, page_title, s, top_kinds};
use omz_docmodel::{NoteKind, RefKind, to_text};
use serde_json::json;

#[test]
fn f16_images() {
    let imp = convert("16");
    let images = of(&imp, "image");
    assert_eq!(images.len(), 8);
    let front = images[0];
    assert_eq!(
        (s(front, "alt"), attr(front, "width"), s(front, "align")),
        ("Zorblax rig front view", &json!(760), "center")
    );
    assert_eq!(
        s(front, "caption"),
        "Front of the spin rig with a Zorblax mounted."
    );
    assert_eq!(
        (attr(front, "naturalWidth"), attr(front, "naturalHeight")),
        (&json!(1600), &json!(900))
    );
    assert_eq!(
        (s(images[1], "align"), attr(images[1], "width")),
        ("wrapLeft", &json!(300))
    );
    assert_eq!(
        s(images[2], "src"),
        "https://images.example.com/zorblax/teeth.png"
    );
    let blocks = imp.doc.blocks();
    let inline_at = blocks
        .iter()
        .position(|b| b.plain_text() == "Inline image inside a sentence.");
    assert_eq!(
        inline_at
            .and_then(|i| blocks.get(i + 1))
            .map(|b| b.kind.as_str()),
        Some("image"),
        "icon moved after its sentence"
    );
    assert!(
        matches!(&imp.refs[3].kind, RefKind::Attachment { owner: Some(o), filename, .. } if o.title.as_deref() == Some("Zorblax overview") && filename == "exploded-view.png")
    );
    assert_eq!(s(images[4], "align"), "full");
    assert_eq!(s(images[5], "align"), "right");
    assert_eq!(
        (s(images[6], "src"), s(images[6], "alt")),
        (
            "https://images.example.com/zorblax/legacy.gif",
            "legacy html img"
        )
    );
    assert!(
        has_note(&imp, NoteKind::Lossy, "image.inline")
            && has_note(&imp, NoteKind::Lossy, "image.caption")
    );
    assert!(
        imp.refs
            .iter()
            .all(|r| r.node == "image" && r.attr == "attachmentId")
    );
}

#[test]
fn f17_links_mentions() {
    let imp = convert("17");
    let pages: Vec<Option<&str>> = imp
        .refs
        .iter()
        .filter(|r| r.node == "pageLink")
        .map(|r| page_title(&r.kind))
        .collect();
    assert_eq!(
        pages,
        [
            Some("Zorblax overview"),
            Some("Deleted Zorblax page"),
            Some("Zorblax rev A retrospective"),
            None
        ]
    );
    let custom = &imp.refs[1];
    assert_eq!(
        (custom.node.as_str(), custom.text.as_deref()),
        ("link", Some("the SOP"))
    );
    let sop = of(&imp, "text")
        .into_iter()
        .find(|t| t.text.as_deref() == Some("SOP"));
    assert!(sop.is_some_and(
        |t| t.marks.iter().any(|m| m.kind == "bold") && mark_attr(t, "link", "href").is_some()
    ));
    assert!(matches!(&imp.refs[2].kind, RefKind::Page { space_key: Some(k), .. } if k == "OPS"));
    assert!(
        matches!(&imp.refs[6].kind, RefKind::Page { posting_day: Some(d), .. } if d == "2026/10/02")
    );
    assert!(matches!(&imp.refs[7].kind, RefKind::Space { space_key } if space_key == "OPS"));
    assert!(
        matches!(&imp.refs[8].kind, RefKind::Page { content_id: Some(c), .. } if c == "100200700")
    );
    let users: Vec<&RefKind> = imp
        .refs
        .iter()
        .filter(|r| r.node == "mention")
        .map(|r| &r.kind)
        .collect();
    assert_eq!(users.len(), 3);
    assert!(matches!(
        users[2],
        RefKind::User {
            userkey: Some(_),
            account_id: None,
            ..
        }
    ));
}

#[test]
fn f17_external_and_wiki_links() {
    let imp = convert("17");
    let wiki: Vec<&str> = imp
        .refs
        .iter()
        .filter_map(|r| match &r.kind {
            RefKind::WikiUrl { url } => Some(url.as_str()),
            RefKind::Page { .. }
            | RefKind::Attachment { .. }
            | RefKind::User { .. }
            | RefKind::Space { .. } => None,
        })
        .collect();
    assert_eq!(
        wiki,
        [
            "https://widgetco.atlassian.net/wiki/spaces/WT/pages/100200300/Zorblax+overview",
            "https://widgetco.atlassian.net/wiki/spaces/WT/pages/100200300/Zorblax+overview",
            "https://widgetco.atlassian.net/wiki/x/AbCdEf"
        ]
    );
    assert!(
        matches!(&imp.refs[12].kind, RefKind::Page { anchor: Some(a), .. } if a == "Zorblaxprogrampage-Goals")
    );
    let href = |t: &str| {
        of(&imp, "text")
            .into_iter()
            .find(|n| n.text.as_deref() == Some(t))
            .and_then(|n| mark_attr(n, "link", "href"))
    };
    assert_eq!(
        href("email the team").as_deref(),
        Some("mailto:widget-team@example.com")
    );
    assert_eq!(
        href("URL with query").as_deref(),
        Some("https://example.com/a?b=1&c=2")
    );
    assert_eq!(
        href("Jira issue URL").as_deref(),
        Some("https://widgetco.atlassian.net/browse/WID-101")
    );
    assert!(
        to_text(&imp.doc).contains(", unsafe link."),
        "unsafe link: text kept, link dropped"
    );
    assert!(has_note(&imp, NoteKind::Lossy, "link.unsafe"));
    assert_eq!(
        s(of(&imp, "linkCard")[0], "url"),
        "https://github.com/widgetco/zorblax-firmware/pull/42"
    );
    assert_eq!(s(of(&imp, "embed")[0], "provider"), "figma");
}

#[test]
fn f18_emoticons_dates_placeholders() {
    let imp = convert("18");
    let chars: Vec<&str> = of(&imp, "emoji").iter().map(|e| s(e, "char")).collect();
    assert_eq!(
        chars,
        [
            "✅",
            "❌",
            "⚠\u{fe0f}",
            "ℹ\u{fe0f}",
            "🙂",
            "👍",
            "💡",
            "⭐",
            "🚀",
            "✅"
        ]
    );
    assert_eq!(s(of(&imp, "emoji")[8], "name"), "rocket");
    let text = to_text(&imp.doc);
    assert!(text.contains("custom :widget-parrot:."), "{text}");
    assert!(has_note(&imp, NoteKind::Lossy, "emoji.custom"));
    let dates: Vec<&str> = of(&imp, "date").iter().map(|d| s(d, "date")).collect();
    assert_eq!(dates, ["2026-10-01", "2026-11-20"]);
    assert!(has_note(&imp, NoteKind::Invalid, "time"));
    assert!(
        !text.contains("Summarise") && !text.contains("mention the owner"),
        "placeholders dropped"
    );
    assert!(text.contains("\nOwner:\n"), "{text}");
    assert!(
        text.contains("The bearing preload was set by feel, and the grease type needs checking.")
    );
    assert_eq!(marked(&imp, "bold"), ["type"]);
    assert!(text.contains("Comment inside a cell on this phrase."));
}

#[test]
fn f19_adf_extensions() {
    let imp = convert("19");
    let items: Vec<(&str, String)> = of(&imp, "decisionItem")
        .iter()
        .map(|d| (s(d, "state"), d.plain_text()))
        .collect();
    assert_eq!(
        items,
        [
            (
                "decided",
                "Use stainless fasteners on the Zorblax hub".into()
            ),
            ("decided", "Keep the 24-tooth profile".into())
        ]
    );
    let panels: Vec<(&str, &str)> = of(&imp, "panel")
        .iter()
        .map(|p| (s(p, "kind"), s(p, "emoji")))
        .collect();
    assert_eq!(
        panels,
        [
            ("note", ""),
            ("success", ""),
            ("error", ""),
            ("warning", "⚡")
        ],
        "custom panel by colour"
    );
    assert!(
        has_note(&imp, NoteKind::Lossy, "panel.style"),
        "an off-palette panel colour is nearest"
    );
    let cell_expand = of(&imp, "tableCell")
        .iter()
        .flat_map(|c| c.content.iter())
        .any(|b| b.kind == "expand" && s(b, "title") == "Cell details");
    assert!(cell_expand);
    let text = to_text(&imp.doc);
    assert_eq!(
        text.matches("Use stainless fasteners").count(),
        1,
        "the fallback copy is not converted"
    );
    assert_eq!(
        text.matches("Calculator content the importer cannot run.")
            .count(),
        1
    );
    let note = imp.notes.iter().find(|n| n.name == "adf:bodied-extension");
    assert!(note.is_some_and(|n| n.kind == NoteKind::UnmappedMacro));
    assert!(has_note(&imp, NoteKind::Lossy, "panel.style"));
}

#[test]
fn f20_html_unknown_roadmap() {
    let imp = convert("20");
    let code = of(&imp, "codeBlock");
    assert_eq!(s(code[0], "language"), "html");
    assert!(
        code[0].plain_text().contains("<script>"),
        "html source kept as text, never executed"
    );
    assert_eq!(
        s(of(&imp, "linkCard")[0], "url"),
        "https://grafana.example.com/d/zorblax-rig?kiosk"
    );
    assert!(has_note(&imp, NoteKind::Lossy, "iframe"));
    let paras: Vec<String> = of(&imp, "paragraph")
        .iter()
        .map(|p| p.plain_text())
        .collect();
    assert!(
        paras.contains(
            &"[acme-burnup-chart macro — not migrated] board=42; sprint=current; showLegend=true"
                .into()
        )
    );
    assert!(paras.contains(&"Body text of an unknown vendor macro that must survive.".into()));
    assert!(paras.contains(&"[legacy-wiki-macro macro — not migrated] x=1".into()));
    assert!(code[1].plain_text().starts_with("h3. Old wiki markup"));
    assert!(paras.contains(&"[roadmap macro — not migrated] title=Zorblax roadmap".into()));
    assert!(to_text(&imp.doc).contains("Mechanical: Rev B (2026-03-01)"));
    assert_eq!(
        of(&imp, "blockquote")[0].plain_text(),
        "Old-style quote macro body."
    );
    for m in [
        "html",
        "acme-burnup-chart",
        "legacy-wiki-macro",
        "unmigrated-wiki-markup",
        "space-details",
        "loremipsum",
    ] {
        assert!(has_note(&imp, NoteKind::UnmappedMacro, m), "{m}");
    }
    let acme = imp
        .notes
        .iter()
        .find(|n| n.name == "acme-burnup-chart")
        .map(|n| n.detail.as_str());
    assert_eq!(acme, Some("parameters: board, sprint, showLegend"));
    assert!(has_note(&imp, NoteKind::Lossy, "roadmap"));
}

#[test]
fn f21_meeting_notes() {
    let imp = convert("21");
    assert_eq!(s(of(&imp, "date")[0], "date"), "2026-11-06");
    let participants = &imp.doc.blocks()[3];
    assert_eq!(participants.kind, "bulletList");
    assert!(
        participants
            .content
            .iter()
            .all(|li| li.content[0].content[0].kind == "mention")
    );
    let table = of(&imp, "table")[0];
    assert_eq!(attr(&table.content[0].content[0], "colwidth"), &json!([80]));
    assert!(of(&imp, "status").iter().any(|n| s(n, "tone") == "error"));
    assert!(marked(&imp, "link").contains(&"WID-101".to_string()));
    let last_cell = table.content[2].content[3].clone();
    assert_eq!(
        (last_cell.content.len(), last_cell.plain_text()),
        (1, String::new()),
        "placeholder dropped"
    );
    let checked: Vec<bool> = of(&imp, "taskItem")
        .iter()
        .filter_map(|t| attr(t, "checked").as_bool())
        .collect();
    assert_eq!(checked, [false, true]);
    let first_task = of(&imp, "taskItem")[0].content[0]
        .content
        .iter()
        .map(|n| n.kind.as_str())
        .collect::<Vec<_>>();
    assert_eq!(first_task, ["mention", "text", "date"]);
    assert_eq!(of(&imp, "decisionItem").len(), 1);
    assert_eq!(of(&imp, "mention").len(), 6);
    assert!(imp.notes.is_empty(), "{:?}", imp.notes);
}

#[test]
fn f22_test_report() {
    let imp = convert("22");
    assert_eq!(top_kinds(&imp)[..3], ["table", "toc", "columns"]);
    assert_eq!(s(of(&imp, "status")[0], "tone"), "success");
    let cols = of(&imp, "columns")[0];
    assert_eq!(s(&cols.content[1].content[0], "caption"), "Test setup");
    let names: Vec<&str> = of(&imp, "file").iter().map(|f| s(f, "name")).collect();
    assert_eq!(names, ["tr-0042-setup", "tr-0042.csv"]);
    let results = of(&imp, "table")[1];
    assert_eq!(
        (s(results, "layout"), attr(results, "numbered")),
        ("wide", &json!(true))
    );
    assert!(
        of(&imp, "tableCell")
            .iter()
            .any(|c| s(c, "background") == "yellow")
    );
    assert_eq!(of(&imp, "emoji").len(), 2);
    let expand = of(&imp, "expand")[0];
    let kinds: Vec<&str> = expand.content.iter().map(|b| b.kind.as_str()).collect();
    assert_eq!(
        (s(expand, "title"), kinds),
        ("Analysis script", vec!["codeBlock", "file"])
    );
    assert_eq!(s(&expand.content[0], "title"), "analyse.py");
    let warning = of(&imp, "panel")[0];
    assert_eq!(s(warning, "kind"), "warning");
    assert_eq!(of(&imp, "pageLink").len(), 1);
    assert!(
        has_note(&imp, NoteKind::Lossy, "jira.table") && has_note(&imp, NoteKind::Lossy, "drawio")
    );
    assert_eq!(of(&imp, "taskItem").len(), 1);
    assert_eq!(
        imp.notes
            .iter()
            .find(|n| n.name == "page.width")
            .map(|n| n.detail.as_str()),
        Some("page width: wide")
    );
}
