//! Families 00-07: parser tolerance, text and marks, lists, tasks, tables, code, panels, expand/toc/anchors.
#![expect(
    clippy::cognitive_complexity,
    reason = "one test walks through a whole fixture"
)]
use super::util::{attr, convert, has_note, mark_attr, marked, of, s, top_kinds};
use omz_docmodel::{NoteKind, RefKind};
use serde_json::json;

#[test]
fn f00_tolerance() {
    let imp = convert("00");
    let paras = of(&imp, "paragraph");
    let first = paras[0].plain_text();
    assert!(
        first.contains("café – 5\u{a0}µm ← → ©\u{a0}Widget Team ™; numeric © —"),
        "{first}"
    );
    assert!(
        first.contains("unknown &zorblax; entity; a lone R&D ampersand"),
        "{first}"
    );
    assert_eq!(
        paras[1]
            .content
            .iter()
            .filter(|n| n.kind == "hardBreak")
            .count(),
        2
    );
    let code = of(&imp, "codeBlock");
    assert_eq!(
        code[0].plain_text(),
        "if (a < b && c > d) { return \"]]>\" ; }"
    );
    let link = of(&imp, "text")
        .into_iter()
        .find(|t| t.text.as_deref() == Some("link"))
        .map(|t| mark_attr(t, "link", "href"));
    assert_eq!(
        link.flatten().as_deref(),
        Some("https://example.com/?a=1&b=2")
    );
    assert!(
        paras
            .iter()
            .any(|p| p.plain_text() == "Unclosed span inside a paragraph")
    );
    assert!(
        paras
            .iter()
            .any(|p| p.plain_text() == "Comment next: after.")
    );
    assert_eq!(marked(&imp, "bold"), ["loud"]);
    assert_eq!(marked(&imp, "italic"), ["case"]);
    assert!(imp.notes.is_empty(), "{:?}", imp.notes);
}

#[test]
fn f01_text_marks() {
    let imp = convert("01");
    let levels: Vec<u64> = of(&imp, "heading")
        .iter()
        .filter_map(|h| attr(h, "level").as_u64())
        .collect();
    assert_eq!(levels, [1, 2, 3, 4, 5, 6]);
    for (mark, text) in [
        ("bold", "Zorblax sprocket"),
        ("italic", "small"),
        ("underline", "big"),
        ("strike", "brass"),
    ] {
        assert!(marked(&imp, mark).iter().any(|t| t == text), "{mark}");
    }
    assert_eq!(marked(&imp, "subscript"), ["2"]);
    assert_eq!(marked(&imp, "superscript"), ["3"]);
    assert_eq!(
        marked(&imp, "code"),
        ["torque_nm = 4.2", "code"],
        "code wins over the enclosing bold"
    );
    let colour = |text: &str| {
        of(&imp, "text")
            .into_iter()
            .find(|t| t.text.as_deref() == Some(text))
            .and_then(|t| mark_attr(t, "textColor", "color"))
    };
    assert_eq!(colour("Red text marks a hazard").as_deref(), Some("red"));
    assert_eq!(colour("blue text marks a note").as_deref(), Some("blue"));
    assert_eq!(colour("Green bold").as_deref(), Some("green"));
    assert_eq!(colour("token purple").as_deref(), Some("purple"));
    assert_eq!(
        marked(&imp, "highlight"),
        ["highlighted text marks a change"]
    );
    let aligns: Vec<&str> = of(&imp, "paragraph")
        .iter()
        .filter_map(|p| attr(p, "textAlign").as_str())
        .collect();
    assert_eq!(aligns, ["center", "right"]);
    assert_eq!(of(&imp, "blockquote").len(), 1);
    assert_eq!(of(&imp, "horizontalRule").len(), 1);
    assert_eq!(
        marked(&imp, "bold").first().map(String::as_str),
        Some("Zorblax sprocket")
    );
    assert!(imp.anchors.iter().any(|a| a.name == "Secondlevel"));
}

#[test]
fn f02_lists() {
    let imp = convert("02");
    assert_eq!(
        top_kinds(&imp),
        [
            "heading",
            "bulletList",
            "heading",
            "orderedList",
            "paragraph",
            "orderedList",
            "heading",
            "orderedList"
        ]
    );
    let bullets = of(&imp, "bulletList");
    assert_eq!(
        bullets.len(),
        4,
        "outer, nested, doubly nested, inside the ordered list"
    );
    let starts: Vec<u64> = of(&imp, "orderedList")
        .iter()
        .filter_map(|l| attr(l, "start").as_u64())
        .collect();
    assert_eq!(starts, [1, 1, 4, 1]);
    let bare = &imp.doc.blocks()[7].content[0];
    assert_eq!(
        bare.content[0].kind, "paragraph",
        "a bare li gets a paragraph"
    );
    let with_code = &imp.doc.blocks()[7].content[2];
    assert_eq!(with_code.content[1].kind, "codeBlock");
    assert_eq!(attr(&with_code.content[1], "language"), "bash");
    assert!(
        of(&imp, "text")
            .iter()
            .any(|t| mark_attr(t, "link", "href").as_deref()
                == Some("https://example.com/zorblax/torque"))
    );
}

#[test]
fn f03_tasks() {
    let imp = convert("03");
    let items = of(&imp, "taskItem");
    let checked: Vec<bool> = items
        .iter()
        .filter_map(|i| attr(i, "checked").as_bool())
        .collect();
    assert_eq!(checked, [true, false, false, false, true]);
    assert_eq!(
        items[2].content[1].kind, "taskList",
        "nested task list inside the item"
    );
    assert_eq!(of(&imp, "mention").len(), 3);
    assert_eq!(s(of(&imp, "date")[0], "date"), "2026-11-20");
    assert_eq!(of(&imp, "pageLink").len(), 1);
    let cell_tasks = of(&imp, "tableCell")
        .iter()
        .any(|c| c.content.iter().any(|b| b.kind == "taskList"));
    assert!(cell_tasks, "a task list inside a table cell");
    assert!(
        matches!(&imp.refs[0].kind, RefKind::User { account_id: Some(a), .. } if a.ends_with("0a1"))
    );
    assert_eq!(
        super::util::page_title(&imp.refs[1].kind),
        Some("Zorblax assembly SOP")
    );
    assert_eq!(items[0].plain_text(), "Order spare Zorblax hubs");
}

#[test]
fn f04_tables() {
    let imp = convert("04");
    let tables = of(&imp, "table");
    assert_eq!(tables.len(), 5, "four tables plus the nested one");
    assert_eq!(
        (s(tables[0], "layout"), attr(tables[0], "numbered")),
        ("full", &json!(false))
    );
    assert_eq!(
        (s(tables[1], "layout"), attr(tables[1], "numbered")),
        ("wide", &json!(true))
    );
    let headers: Vec<_> = of(&imp, "tableHeader");
    assert_eq!(attr(headers[0], "colwidth"), &json!([220]));
    let cells = of(&imp, "tableCell");
    let bg: Vec<&str> = cells
        .iter()
        .filter_map(|c| attr(c, "background").as_str())
        .collect();
    assert_eq!(bg, ["green", "red", "gray"]);
    assert_eq!(
        s(
            headers
                .iter()
                .find(|h| h.plain_text() == "Material")
                .copied()
                .unwrap_or(headers[0]),
            "background"
        ),
        "blue"
    );
    let merged = cells
        .iter()
        .find(|c| c.plain_text() == "Merged cell across two columns")
        .copied();
    assert_eq!(
        merged.map(|c| (attr(c, "colspan").clone(), attr(c, "colwidth").clone())),
        Some((json!(2), json!([220, 160])))
    );
    let tall = cells
        .iter()
        .find(|c| c.plain_text() == "Spans two rows")
        .copied();
    assert_eq!(tall.map(|c| attr(c, "rowspan").clone()), Some(json!(2)));
    let row4 = cells.iter().find(|c| c.plain_text() == "Row 4").copied();
    assert_eq!(
        row4.map(|c| attr(c, "colwidth").clone()),
        Some(json!([400])),
        "rowspan shifts the next row"
    );
    assert!(
        cells
            .iter()
            .any(|c| c.content.iter().any(|b| b.kind == "bulletList"))
    );
    assert!(
        cells
            .iter()
            .any(|c| c.content.iter().any(|b| b.kind == "table")),
        "nested table kept"
    );
    assert!(has_note(&imp, NoteKind::UnmappedMacro, "chart"));
    assert!(has_note(&imp, NoteKind::Lossy, "table.colwidth"));
    assert!(
        matches!(&imp.refs[0].kind, RefKind::Page { anchor: Some(a), content_id: Some(c), .. } if a == "analysis" && c == "100200999")
    );
}

#[test]
fn f05_code() {
    let imp = convert("05");
    let code = of(&imp, "codeBlock");
    let langs: Vec<&str> = code
        .iter()
        .map(|c| attr(c, "language").as_str().unwrap_or("-"))
        .collect();
    assert_eq!(langs, ["python", "yaml", "-", "sql", "-", "-"]);
    assert_eq!(
        (s(code[0], "title"), attr(code[0], "lineNumbers")),
        ("zorblax/spin.py", &json!(true))
    );
    assert!(
        code[0].plain_text().ends_with("* 1.0  # mm/s"),
        "trailing newline trimmed"
    );
    let expand = of(&imp, "expand");
    assert_eq!(
        s(expand[0], "title"),
        "Code",
        "collapse=true → codeBlock inside an expand"
    );
    assert_eq!(expand[0].content[0].kind, "codeBlock");
    assert_eq!(
        code[2].plain_text(),
        "plain code without a language & with <angle> brackets"
    );
    assert_eq!(code[5].plain_text(), "raw <pre> block\n  keeps   spacing");
    assert_eq!(marked(&imp, "code"), ["zorblax-cli --help"]);
    assert!(has_note(&imp, NoteKind::Lossy, "code.firstline"));
}

#[test]
fn f06_panels() {
    let imp = convert("06");
    let kinds: Vec<&str> = of(&imp, "panel").iter().map(|p| s(p, "kind")).collect();
    assert_eq!(
        kinds,
        [
            "info", "note", "tip", "warning", "warning", "success", "info"
        ],
        "classic panels by colour"
    );
    let panels = of(&imp, "panel");
    assert_eq!(
        marked(&imp, "bold"),
        ["About the Zorblax sprocket", "Pinch hazard", "Rig contacts"]
    );
    assert_eq!(
        panels[0].content[0].plain_text(),
        "About the Zorblax sprocket"
    );
    assert_eq!(s(panels[5], "emoji"), "🚀");
    assert_eq!(panels[6].content[0].kind, "codeBlock");
    assert!(has_note(&imp, NoteKind::Lossy, "panel.style"));
    assert!(panels[2].content.iter().any(|b| b.kind == "bulletList"));
}

#[test]
fn f07_expand_toc_anchor() {
    let imp = convert("07");
    assert_eq!(top_kinds(&imp)[0], "toc");
    let toc = of(&imp, "toc");
    assert_eq!(
        (attr(toc[0], "minLevel"), attr(toc[0], "maxLevel")),
        (&json!(1), &json!(3))
    );
    let expands = of(&imp, "expand");
    let titles: Vec<&str> = expands.iter().map(|e| s(e, "title")).collect();
    assert_eq!(titles, ["Raw Zorblax logs", "Even more detail", ""]);
    assert!(
        expands[0].content.iter().any(|b| b.kind == "expand"),
        "nested expand"
    );
    assert!(
        expands[0].content.iter().any(|b| b.kind == "codeBlock"),
        "noformat inside expand"
    );
    let results = of(&imp, "heading")
        .into_iter()
        .find(|h| h.plain_text() == "Results")
        .and_then(|h| h.block_id());
    let anchor = |n: &str| {
        imp.anchors
            .iter()
            .find(|a| a.name == n)
            .map(|a| a.block_id.as_str())
    };
    let heading = |n: &str| imp.anchors.iter().find(|a| a.name == n).map(|a| a.heading);
    assert_eq!(
        (anchor("results"), heading("results")),
        (results, Some(false)),
        "anchor macro → the block holding it"
    );
    assert_eq!(
        (anchor("Results"), heading("Results")),
        (results, Some(true)),
        "heading text anchor"
    );
    let inline = of(&imp, "paragraph")
        .into_iter()
        .find(|p| p.plain_text() == "Inline anchor before text.");
    assert_eq!(anchor("appendix-a"), inline.and_then(|p| p.block_id()));
    assert_eq!(heading("appendix-a"), Some(false));
    assert!(
        matches!(&imp.refs[0].kind, RefKind::Page { anchor: Some(a), title: None, .. } if a == "results")
    );
    let other = &imp.refs[1];
    assert!(
        matches!(&other.kind, RefKind::Page { anchor: Some(a), title: Some(t), .. } if a == "limits" && t == "Zorblax assembly SOP")
    );
    assert_eq!(
        (other.node.as_str(), other.text.as_deref()),
        ("link", Some("SOP limits"))
    );
    assert!(has_note(&imp, NoteKind::UnmappedMacro, "toc-zone"));
    assert!(has_note(&imp, NoteKind::Lossy, "toc.params"));
    assert!(
        of(&imp, "heading")
            .iter()
            .any(|h| h.plain_text() == "Zone heading"),
        "toc-zone content kept"
    );
}
