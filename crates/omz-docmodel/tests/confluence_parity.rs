// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! 1:1 parity mappings on synthetic bodies: math numbering, Forge macros, citations, captions, view snapshots of
//! dynamic macros, emoji, colours, panels, wide layouts, relative links and marks on inline atoms.
#[cfg(test)]
#[path = "confluence_parts/util.rs"]
mod util;

use omz_docmodel::{
    ConfluenceCtx, Imported, Node, NoteKind, RefKind, from_confluence, to_text, validate,
};
use serde_json::json;
use std::fmt::Write as _;
use util::{DIR, all, attr, ctx, has_note, of, s};

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn conv(body: &str, view: Option<&str>) -> Imported {
        let imp = from_confluence(body, view, &ctx());
        let again = validate(imp.doc.to_json()).unwrap_or_else(|e| panic!("must validate: {e}"));
        assert_eq!(again, imp.doc, "validate changed the converted doc");
        imp
    }

    fn unmapped(imp: &Imported) -> Vec<&str> {
        imp.notes
            .iter()
            .filter(|n| n.kind == NoteKind::UnmappedMacro)
            .map(|n| n.name.as_str())
            .collect()
    }

    fn mac(name: &str, params: &[(&str, &str)], body: &str) -> String {
        let p = params.iter().fold(String::new(), |mut out, (k, v)| {
            write!(out, "<ac:parameter ac:name=\"{k}\">{v}</ac:parameter>").unwrap_or_default();
            out
        });
        format!(
            "<ac:structured-macro ac:name=\"{name}\" ac:schema-version=\"1\">{p}{body}</ac:structured-macro>"
        )
    }

    fn plain(src: &str) -> String {
        format!("<ac:plain-text-body><![CDATA[{src}]]></ac:plain-text-body>")
    }

    /// The placeholder href of each link mark, with its text.
    fn links(imp: &Imported) -> Vec<(String, String)> {
        let href = |n: &Node| {
            n.marks
                .iter()
                .find(|m| m.kind == "link")
                .and_then(|m| m.attrs["href"].as_str())
                .map(String::from)
        };
        of(imp, "text")
            .iter()
            .filter_map(|n| Some((href(n)?, n.text.clone().unwrap_or_default())))
            .collect()
    }

    /// The anchor a same-page link ref points at, by its placeholder.
    fn anchor_of(imp: &Imported, placeholder: &str) -> Option<String> {
        let r = imp.refs.iter().find(|r| r.placeholder == placeholder)?;
        match &r.kind {
            RefKind::Page { anchor, .. } => anchor.clone(),
            RefKind::Attachment { .. }
            | RefKind::User { .. }
            | RefKind::Space { .. }
            | RefKind::WikiUrl { .. } => None,
        }
    }

    #[test]
    fn numbered_equations_their_references_and_the_equation_table() {
        let body = [
            mac(
                "mathblock",
                &[("anchor", "eq-flow"), ("alignment", "center")],
                &plain("Q = m c \\Delta T"),
            ),
            mac("mathblock", &[], &plain("x^2")),
            "<p>By ".to_string(),
            mac("mathblock-ref", &[("anchor", "eq-flow")], ""),
            " and ".into(),
            mac("mathblock-ref", &[("anchor", "eq-none")], ""),
            ", Zorblax holds.</p>".into(),
            mac(
                "mathblock",
                &[("anchor", "eq-sum")],
                &plain("\\begin{aligned} a &= b \\end{aligned}"),
            ),
            mac("mathblock-table", &[], ""),
            mac(
                "easy-math-block",
                &[("body", "E = m c^2"), ("align", "center")],
                "",
            ),
            "<p>".into(),
            mac("easy-math-inline", &[("body", "\\alpha")], ""),
            " at 20 ".into(),
            mac("unit", &[("body", "°C")], ""),
            "</p>".into(),
        ]
        .concat();
        let imp = conv(&body, None);
        assert!(unmapped(&imp).is_empty(), "{:?}", imp.notes);
        let blocks: Vec<String> = of(&imp, "mathBlock")
            .iter()
            .map(|m| m.plain_text())
            .collect();
        assert_eq!(blocks[0], "Q = m c \\Delta T\n\\tag{1}");
        assert_eq!(blocks[1], "x^2", "no anchor, no number");
        assert_eq!(
            blocks[2],
            "\\begin{aligned} a &= b \\end{aligned}\n\\tag{2}"
        );
        assert_eq!(blocks[3], "E = m c^2");
        let shown: Vec<(String, String)> = links(&imp);
        assert_eq!(shown[0].1, "(1)");
        assert_eq!(
            anchor_of(&imp, &shown[0].0).as_deref(),
            Some("mathblock:eq-flow")
        );
        assert!(
            to_text(&imp.doc).contains("and (??), Zorblax"),
            "an unknown anchor shows (??)"
        );
        let anchors: Vec<&str> = imp.anchors.iter().map(|a| a.name.as_str()).collect();
        assert!(anchors.contains(&"mathblock:eq-flow") && anchors.contains(&"mathblock:eq-sum"));
        let table = of(&imp, "table");
        assert_eq!(table[0].content.len(), 2, "one row per numbered equation");
        let math: Vec<&str> = of(&imp, "math").iter().map(|m| s(m, "latex")).collect();
        assert_eq!(
            math,
            [
                "Q = m c \\Delta T",
                "\\begin{aligned} a &= b \\end{aligned}",
                "\\alpha",
                "\\mathrm{{}^{\\circ}C}"
            ]
        );
    }

    fn forge(key: &str, node: &str, guest: &[(&str, &str)]) -> String {
        let g = guest.iter().fold(String::new(), |mut out, (k, v)| {
            write!(out, "<ac:adf-parameter key=\"{k}\">{v}</ac:adf-parameter>").unwrap_or_default();
            out
        });
        let n = format!(
            "<ac:adf-node type=\"{node}\"><ac:adf-attribute key=\"extension-key\">app-id/env-id/static/{key}</ac:adf-attribute>\
         <ac:adf-attribute key=\"extension-type\">com.atlassian.ecosystem</ac:adf-attribute>\
         <ac:adf-attribute key=\"parameters\"><ac:adf-parameter key=\"extension-title\">T</ac:adf-parameter>\
         <ac:adf-parameter key=\"guest-params\">{g}</ac:adf-parameter></ac:adf-attribute></ac:adf-node>"
        );
        format!(
            "<ac:adf-extension>{n}<ac:adf-fallback><p>fallback</p></ac:adf-fallback></ac:adf-extension>"
        )
    }

    #[test]
    fn forge_math_units_mermaid_and_the_project_linker() {
        let body = [
            mac(
                "code",
                &[("language", "mermaid")],
                &plain("graph TD; A-->B"),
            ),
            forge(
                "mathblock",
                "extension",
                &[("latex", "a+b"), ("anchor", "e1")],
            ),
            "<p>Rate ".into(),
            forge("mathinline", "inline-extension", &[("latex", "\\dot m")]),
            " in ".into(),
            forge("unit", "inline-extension", &[("latex", "$/m^2")]),
            " (".into(),
            forge(
                "eazy-math-inline",
                "inline-extension",
                &[("body", "\\beta")],
            ),
            ")</p>".into(),
            forge("mermaid-diagram", "extension", &[("index", "0")]),
            forge("project-linker", "extension", &[]),
        ]
        .concat();
        let imp = conv(&body, None);
        assert!(unmapped(&imp).is_empty(), "{:?}", imp.notes);
        assert!(
            !to_text(&imp.doc).contains("fallback"),
            "the fallback copy is not converted"
        );
        let blocks: Vec<String> = of(&imp, "mathBlock")
            .iter()
            .map(|m| m.plain_text())
            .collect();
        assert_eq!(blocks, ["a+b\n\\tag{1}"]);
        let math: Vec<&str> = of(&imp, "math").iter().map(|m| s(m, "latex")).collect();
        assert_eq!(math, ["\\dot m", "\\$/m^2", "\\beta"]);
        let diagrams: Vec<String> = of(&imp, "diagram").iter().map(|d| d.plain_text()).collect();
        assert_eq!(
            diagrams,
            ["graph TD; A-->B"],
            "the Forge diagram draws the page's first Mermaid code"
        );
        assert!(has_note(&imp, NoteKind::Lossy, "project-linker"));
    }

    #[test]
    fn citations_number_in_page_order_and_link_to_the_bibliography() {
        let cite = |id: &str, html: &str| {
            mac(
                "doi-cite",
                &[
                    ("citeID", id),
                    ("compiledCite", html),
                    ("superscript", "true"),
                ],
                "",
            )
        };
        let entry = "A. Zorblax, &lt;em&gt;Sprockets&lt;/em&gt;, &lt;a href=\"https://doi.org/10.1/z\"&gt;doi&lt;/a&gt;";
        let body = [
            "<p>Seen in ".to_string(),
            cite("10.1/z", entry),
            " and ".into(),
            mac(
                "single-cite-plain",
                &[("citeID", "plain-2"), ("compiledCite", "B. Widget, Gears.")],
                "",
            ),
            " and again ".into(),
            cite("10.1/z", entry),
            ".</p>".into(),
            mac("cite-summary", &[("style", "ieee")], ""),
        ]
        .concat();
        let imp = conv(&body, None);
        assert!(unmapped(&imp).is_empty(), "{:?}", imp.notes);
        let shown: Vec<String> = links(&imp)
            .into_iter()
            .map(|(_, t)| t)
            .filter(|t| t.starts_with('['))
            .collect();
        assert_eq!(
            shown,
            ["[1]", "[2]", "[1]"],
            "a work keeps its first number"
        );
        let sup = of(&imp, "text")
            .iter()
            .filter(|t| t.marks.iter().any(|m| m.kind == "superscript"))
            .count();
        assert_eq!(sup, 2, "superscript only where the macro asks for it");
        let list = of(&imp, "orderedList");
        assert_eq!(list[0].content.len(), 2);
        assert!(
            list[0].content[0]
                .plain_text()
                .starts_with("A. Zorblax, Sprockets, doi")
        );
        assert!(
            of(&imp, "text")
                .iter()
                .any(|t| t.marks.iter().any(|m| m.kind == "italic")),
            "entry HTML kept"
        );
        let anchors: Vec<&str> = imp.anchors.iter().map(|a| a.name.as_str()).collect();
        assert!(anchors.contains(&"cite:1") && anchors.contains(&"cite:2"));
    }

    #[test]
    fn captioned_items_number_per_label_and_references_link_to_them() {
        let image = "<ac:image><ri:attachment ri:filename=\"zorblax.png\" /></ac:image>";
        let item = |anchor: &str, name: &str, caption: &str, pos: &str, body: &str| {
            let params = [
                ("anchor", anchor),
                ("name", name),
                ("caption", caption),
                ("position", pos),
            ];
            mac(
                "captioneditem",
                &params,
                &format!("<ac:rich-text-body>{body}</ac:rich-text-body>"),
            )
        };
        let body = [
            item("fig-a", "Figure", "Zorblax hub", "bottom", image),
            item(
                "tab-a",
                "Table",
                "Loads",
                "top",
                "<table><tbody><tr><td><p>1</p></td></tr></tbody></table>",
            ),
            item("fig-b", "Figure", "Second", "bottom", image),
            "<p>See ".into(),
            mac("caption-ref", &[("anchor", "fig-b")], ""),
            " and ".into(),
            mac("caption-ref", &[("anchor", "tab-a")], ""),
            ".</p>".into(),
        ]
        .concat();
        let imp = conv(&body, None);
        assert!(unmapped(&imp).is_empty(), "{:?}", imp.notes);
        let captions: Vec<&str> = of(&imp, "image").iter().map(|i| s(i, "caption")).collect();
        assert_eq!(captions, ["Figure 1: Zorblax hub", "Figure 2: Second"]);
        let kinds: Vec<&str> = imp.doc.blocks().iter().map(|b| b.kind.as_str()).collect();
        assert_eq!(
            kinds[..4],
            ["image", "paragraph", "table", "image"],
            "a top caption comes before its table"
        );
        assert_eq!(imp.doc.blocks()[1].plain_text(), "Table 1: Loads");
        let shown: Vec<String> = links(&imp).into_iter().map(|(_, t)| t).collect();
        assert_eq!(shown, ["Figure 2", "Table 1"]);
    }

    fn fixture(name: &str) -> String {
        fs::read_to_string(format!("{DIR}/view/{name}")).unwrap_or_else(|e| panic!("{name}: {e}"))
    }

    #[test]
    fn dynamic_macros_copy_what_the_view_shows() {
        let (body, view) = (
            fixture("26-snapshots.xhtml"),
            fixture("26-snapshots.view.html"),
        );
        let imp = conv(&body, Some(&view));
        assert!(unmapped(&imp).is_empty(), "{:?}", imp.notes);
        assert!(has_note(&imp, NoteKind::Lossy, "search.box"));
        let text = to_text(&imp.doc);
        for gone in [
            "More",
            "Create blog post",
            "Page:",
            "Search",
            "changes.action",
            "Blog posts",
        ] {
            assert!(
                !text.contains(gone),
                "control or empty state copied: {gone}"
            );
        }
        let users: Vec<Option<&str>> = imp
            .refs
            .iter()
            .filter_map(|r| match &r.kind {
                RefKind::User { account_id, .. } => Some(account_id.as_deref()),
                RefKind::Page { .. }
                | RefKind::Attachment { .. }
                | RefKind::Space { .. }
                | RefKind::WikiUrl { .. } => None,
            })
            .collect();
        let a1 = "712020:00000000-0000-4000-8000-0000000000a1";
        assert_eq!(
            users,
            [
                Some(a1),
                Some("712020:00000000-0000-4000-8000-0000000000a2")
            ]
        );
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
        let site = "https://widgetco.atlassian.net/wiki";
        assert!(
            wiki.contains(&format!("{site}/spaces/WT/pages/9101/Zorblax+gearbox").as_str()),
            "{wiki:?}"
        );
        assert!(
            wiki.contains(&format!("{site}/spaces/WT/pages/100200999/zorblax-notes.md").as_str()),
            "page-relative"
        );
        let items = of(&imp, "listItem");
        assert!(
            items[0].content.len() == 2
                && items[0].content[1].plain_text().starts_with("Nov 02, 2026")
        );
        let headings: Vec<String> = of(&imp, "heading").iter().map(|h| h.plain_text()).collect();
        assert!(
            headings.contains(&"Zorblax guides".to_string()),
            "the contentbylabel title"
        );
        assert!(text.contains("Zorblax bearings and seals") && text.contains("zorblax"));
        assert_eq!(of(&imp, "toc").len(), 1);
    }

    #[test]
    fn without_a_matching_view_dynamic_macros_stay_unmapped() {
        let body = fixture("26-snapshots.xhtml");
        let alone = conv(&body, None);
        let names = unmapped(&alone);
        for m in [
            "recently-updated",
            "blog-posts",
            "contributors",
            "contentbylabel",
            "listlabels",
        ] {
            assert!(names.contains(&m), "{m}: {names:?}");
        }
        let view = fixture("26-snapshots.view.html").replace("plugin-contributors", "other");
        let partial = conv(&body, Some(&view));
        assert_eq!(
            unmapped(&partial),
            ["contributors"],
            "a kind whose counts differ is not matched"
        );
    }

    #[test]
    fn inline_atoms_never_carry_marks() {
        let body = "<p><strong>Ask <ac:link><ri:user ri:account-id=\"a-1\" /></ac:link> about \
                <ac:link><ri:page ri:content-title=\"Zorblax\" /></ac:link><br />now</strong></p>";
        let imp = conv(body, None);
        let atoms: Vec<&Node> = all(&imp)
            .into_iter()
            .filter(|n| !n.is_text() && n.kind != "paragraph")
            .collect();
        assert!(
            atoms.len() >= 3 && atoms.iter().all(|n| n.marks.is_empty()),
            "{atoms:?}"
        );
        assert!(has_note(&imp, NoteKind::Lossy, "atom.marks"));
        assert!(
            of(&imp, "text")
                .iter()
                .all(|t| t.marks.iter().any(|m| m.kind == "bold")),
            "text keeps its marks"
        );
        let plain = conv("<p>a<br />b</p>", None);
        assert!(!has_note(&plain, NoteKind::Lossy, "atom.marks"));
    }

    #[test]
    fn standard_emoji_by_shortname_and_atlassian_ids() {
        let emo = |attrs: &str| format!("<ac:emoticon {attrs} />");
        let body = format!(
            "<p>{}{}{}{}</p>",
            emo(
                "ac:name=\"plus\" ac:emoji-shortname=\":plus:\" ac:emoji-id=\"atlassian-plus\" ac:emoji-fallback=\":plus:\""
            ),
            emo("ac:name=\"blue-star\" ac:emoji-shortname=\":truck:\""),
            emo(
                "ac:name=\"blue-star\" ac:emoji-shortname=\":zorblax:\" ac:emoji-id=\"8868d77a-2534-46f3-a1a5-5b65e6a017ad\""
            ),
            emo(
                "ac:name=\"blue-star\" ac:emoji-shortname=\":star:\" ac:emoji-id=\"8868d77a-2534-46f3-a1a5-5b65e6a017ad\""
            ),
        );
        let imp = conv(&body, None);
        let chars: Vec<&str> = of(&imp, "emoji").iter().map(|e| s(e, "char")).collect();
        assert_eq!(chars, ["\u{2795}", "\u{1f69a}"]);
        assert_eq!(
            to_text(&imp.doc).matches(":zorblax:").count(),
            1,
            "an uploaded emoji stays its name"
        );
        assert!(
            to_text(&imp.doc).contains(":star:"),
            "an uploaded emoji is never swapped for a standard one"
        );
    }

    #[test]
    fn panels_take_the_kind_of_their_colour() {
        let panel = |bg: &str| {
            mac(
                "panel",
                &[("bgColor", bg)],
                "<ac:rich-text-body><p>Zorblax</p></ac:rich-text-body>",
            )
        };
        let body = [
            panel("#E3FCEF"),
            panel("#EAE6FF"),
            panel("#FFF0B3"),
            panel("#DEEBFF"),
        ]
        .concat();
        let imp = conv(&body, None);
        let kinds: Vec<&str> = of(&imp, "panel").iter().map(|p| s(p, "kind")).collect();
        assert_eq!(kinds, ["success", "note", "warning", "info"]);
        assert!(!has_note(&imp, NoteKind::Lossy, "panel.style"));
        let gray = conv(&panel("#F4F5F7"), None);
        assert_eq!(s(of(&gray, "panel")[0], "kind"), "note");
        assert!(
            has_note(&gray, NoteKind::Lossy, "panel.style"),
            "no gray panel kind"
        );
    }

    #[test]
    fn editor_palette_colours_are_exact() {
        let cell = |bg: &str| format!("<td data-highlight-colour=\"{bg}\"><p>x</p></td>");
        let row = ["#fedec8", "#fdd0ec", "#f2f2f2", "#c6edfb"]
            .map(cell)
            .concat();
        let imp = conv(
            &format!("<table><tbody><tr>{row}</tr></tbody></table>"),
            None,
        );
        let bgs: Vec<&str> = of(&imp, "tableCell")
            .iter()
            .map(|c| s(c, "background"))
            .collect();
        assert_eq!(bgs, ["orange", "pink", "gray", "teal"]);
        assert!(!has_note(&imp, NoteKind::Lossy, "color.nearest"));
        let lime = conv(
            &format!("<table><tbody><tr>{}</tr></tbody></table>", cell("#d3f1a7")),
            None,
        );
        assert!(
            has_note(&lime, NoteKind::Lossy, "color.nearest"),
            "lime has no token"
        );
    }

    #[test]
    fn five_layout_cells_become_rows_of_three_and_two() {
        let cell = |t: &str| format!("<ac:layout-cell><p>{t}</p></ac:layout-cell>");
        let cells: String = ["A", "B", "C", "D", "E"].map(cell).concat();
        let body = format!(
            "<ac:layout><ac:layout-section ac:type=\"five_equal\">{cells}</ac:layout-section></ac:layout>"
        );
        let imp = conv(&body, None);
        let rows: Vec<Vec<String>> = of(&imp, "columns")
            .iter()
            .map(|c| c.content.iter().map(Node::plain_text).collect())
            .collect();
        assert_eq!(rows, [vec!["A", "B", "C"], vec!["D", "E"]]);
        assert!(
            of(&imp, "column")
                .iter()
                .all(|c| attr(c, "width").is_null())
        );
        assert!(has_note(&imp, NoteKind::Lossy, "layout.columns"));
    }

    #[test]
    fn an_embedded_whiteboard_links_to_the_whiteboard() {
        let url = "https://widgetco.atlassian.net/wiki/spaces/OPS/whiteboard/9300?atl_f=PAGETREE";
        let imp = conv(
            &mac(
                "native-embed:whiteboard",
                &[("url", url), ("height", "600")],
                "",
            ),
            None,
        );
        assert!(unmapped(&imp).is_empty(), "{:?}", imp.notes);
        let link = &of(&imp, "pageLink")[0];
        let found = imp
            .refs
            .iter()
            .find(|r| Some(r.placeholder.as_str()) == link.attrs["pageId"].as_str());
        let r = found.unwrap_or_else(|| panic!("no ref for {link:?}"));
        let want = json!({"kind": "page", "content_id": "9300", "space_key": "OPS", "title": null, "posting_day": null,
        "anchor": null, "excerpt": null, "whole_page": false});
        assert_eq!(serde_json::to_value(&r.kind).ok(), Some(want));
        assert!(has_note(&imp, NoteKind::Lossy, "native-embed"));
        let other = conv(
            &mac(
                "native-embed:whiteboard",
                &[("url", "https://example.com/board/1")],
                "",
            ),
            None,
        );
        assert_eq!(unmapped(&other), ["native-embed:whiteboard"]);
    }

    #[test]
    fn page_relative_links_resolve_against_the_page_url() {
        let ctx = ConfluenceCtx {
            content_id: String::new(),
            ..ctx()
        };
        let body = "<p><a href=\"notes.md\">Zorblax notes</a></p>";
        let without_page = from_confluence(body, None, &ctx);
        assert!(
            has_note(&without_page, NoteKind::Lossy, "link.relative"),
            "no page URL to resolve against"
        );
        let imp = conv("<p><a href=\"../9100/Zorblax+hub\">hub</a></p>", None);
        let url = imp.refs.iter().find_map(|r| match &r.kind {
            RefKind::WikiUrl { url } => Some(url.clone()),
            RefKind::Page { .. }
            | RefKind::Attachment { .. }
            | RefKind::User { .. }
            | RefKind::Space { .. } => None,
        });
        assert_eq!(
            url.as_deref(),
            Some("https://widgetco.atlassian.net/wiki/spaces/WT/pages/9100/Zorblax+hub")
        );
    }
}
