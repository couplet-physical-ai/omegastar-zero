//! The server's HTML against the editor's canonical golden (`contract/docs/schema/CANONICAL.md`):
//! `to_html(every-node, narrow)` in canonical form equals `every-node.canonical.html` after each server difference.
#[cfg(test)]
mod canonical_html;

use canonical_html::{
    El, Tree, canonical, canonical_rows, canonicalize, class, extra_attr, find, find_all,
    first_difference, golden_el, html_of, parse, serialize, swap_attr, swap_el, swap_text,
};
use omz_docmodel::{Doc, HtmlOpts, from_html, to_html, validate};
use serde_json::Value;

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../../../contract/docs/schema/fixtures/every-node.json");
    const GOLDEN: &str =
        include_str!("../../../contract/docs/schema/fixtures/every-node.canonical.html");
    const CANONICAL_MD: &str = include_str!("../../../contract/docs/schema/CANONICAL.md");
    const DIFFERENCES_MD: &str = include_str!("../src/html/DIFFERENCES.md");
    const PAGE: &str = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";

    /// CANONICAL.md's "Values the server may differ on" rows: the only allowances there are.
    const ROWS: &[&str] = &[
        "`pageLink` title text",
        "`pageLink` / `include` href",
        "`image`",
        "`file` download",
        "node attrs the view does not show",
        "`linkCard` variant",
        "`childPages`",
        "non-heading block ids",
        "comment highlights",
        "closed `expand` body",
        "task checkbox",
        "`expand` title",
        "inline icons",
        "`include` head title",
        "`include` body",
        "`code` with line numbers",
        "`math` / `diagram` output",
        "`embed` poster title",
        "`embed` player thumbnail",
        "`date` text",
    ];

    /// Applies one allowance, named by its CANONICAL.md row.
    fn allow(row: &str, edit: impl FnOnce()) {
        assert!(
            ROWS.contains(&row),
            "allowance names no CANONICAL.md row: {row}"
        );
        edit();
    }

    const DATA: &str = "node attrs the view does not show";

    fn extras(el: &mut El, pairs: &[(&str, &str)]) {
        for (k, v) in pairs.iter() {
            extra_attr(el, k, v);
        }
    }

    /// Every row the fixture exercises; anything else that differs fails the comparison.
    fn server_to_client(ours: &mut El, golden: &El) {
        page_link(ours);
        let entity = find(ours, "entityLink view", &class("os-entitylink"));
        allow(DATA, || {
            extras(entity, &[("data-id", "PO-1042"), ("data-label", "PO-1042")]);
        });
        let mention = find(ours, "mention view", &class("os-mention"));
        let ids = [
            ("data-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789ac"),
            ("data-label", "Ana Ruiz"),
        ];
        allow(DATA, || extras(mention, &ids));
        let checkbox = find(ours, "task checkbox", &|e| e.name == "input");
        allow("task checkbox", || extra_attr(checkbox, "disabled", ""));
        image(ours, golden);
        file(ours);
        let title = find(ours, "expand title", &class("os-expand-title"));
        let input = golden_el(golden, &class("os-expand-title"));
        allow("`expand` title", || {
            swap_el(
                title,
                "<span class=\"os-expand-title\">Details</span>",
                &input,
            );
        });
        let children = find(ours, "child pages view", &class("os-children"));
        allow(DATA, || extra_attr(children, "data-depth", "2"));
        include(ours);
    }

    /// href `/d/<id>#b-<target>` (client `#pg-<id>`), title "Linked page" (client "…"), target block as `data-*`.
    fn page_link(ours: &mut El) {
        let view = find(ours, "pageLink view", &class("os-pagelink"));
        allow(DATA, || {
            extra_attr(view, "data-target-block-id", "h1aaaaaaaa");
        });
        let a = find(view, "pageLink anchor", &|e| e.name == "a");
        let href = (format!("/d/{PAGE}#b-h1aaaaaaaa"), format!("#pg-{PAGE}"));
        allow("`pageLink` / `include` href", || {
            swap_attr(a, "href", &href.0, &href.1);
        });
        let title = find(a, "pageLink title", &class("os-pagelink-title"));
        allow("`pageLink` title text", || {
            swap_text(title, "Linked page", "…");
        });
    }

    /// `<img src>` from the attachment (client: the missing-image box without services); ids and width as `data-*`
    /// (the natural size is the `<img>`'s own `width`/`height`).
    fn image(ours: &mut El, golden: &El) {
        let figure = find(ours, "image view", &class("os-image"));
        let ids = [
            ("data-attachment-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789ad"),
            ("data-blob-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789ae"),
            ("data-width", "480"),
        ];
        allow(DATA, || extras(figure, &ids));
        let img = find(figure, "img", &|e| e.name == "img");
        let server = format!(
            "<img alt=\"A chart\" decoding=\"async\" height=\"800\" loading=\"lazy\" src=\"{}\" style=\"aspect-ratio: \
         1200 / 800\" width=\"1200\">",
            attachment("ad")
        );
        allow("`image`", || {
            swap_el(img, &server, &golden_el(golden, &class("os-image-missing")));
        });
    }

    /// The download link to the attachment (the client writes it only with a `fileUrl` service); ids, size, mime.
    fn file(ours: &mut El) {
        let view = find(ours, "file view", &class("os-file"));
        let ids = [
            ("data-attachment-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789af"),
            ("data-blob-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789b0"),
            ("data-mime", "application/pdf"),
            ("data-size", "123456"),
        ];
        allow(DATA, || extras(view, &ids));
        let link = format!(
            "<a aria-label=\"Download spec.pdf\" class=\"os-file-action\" download=\"spec.pdf\" href=\"{}\"></a>",
            attachment("af")
        );
        allow("`file` download", || {
            let last = view.kids.pop();
            assert_eq!(
                last.map(|k| if let Tree::El(e) = k {
                    html_of(&e)
                } else {
                    format!("{k:?}")
                }),
                Some(link)
            );
        });
    }

    /// The head link goes to the page (+ `#b-<target>`; client `#pg-<id>`); page and target as `data-*`.
    fn include(ours: &mut El) {
        let view = find(ours, "include view", &class("os-include"));
        allow(DATA, || {
            extras(
                view,
                &[
                    ("data-page-id", PAGE),
                    ("data-target-block-id", "pn1aaaaaaa"),
                ],
            );
        });
        let a = find(view, "include link", &|e| e.name == "a");
        let href = (format!("/d/{PAGE}#b-pn1aaaaaaa"), format!("#pg-{PAGE}"));
        allow("`pageLink` / `include` href", || {
            swap_attr(a, "href", &href.0, &href.1);
        });
    }

    fn attachment(id: &str) -> String {
        format!("/api/v1/docs/attachments/019a8f2e-7c1d-7a3b-9c2e-0123456789{id}/content")
    }

    fn fixture() -> Doc {
        let json: Value = serde_json::from_str(FIXTURE).unwrap_or_else(|e| panic!("fixture: {e}"));
        validate(json).unwrap_or_else(|e| panic!("fixture must validate: {e}"))
    }

    #[test]
    fn the_port_reproduces_the_golden() {
        assert_eq!(
            canonical(GOLDEN),
            GOLDEN,
            "canonical() of the golden must be the golden itself"
        );
    }

    #[test]
    fn allowances_are_exactly_the_canonical_rows_and_differences_md_lists_them() {
        assert_eq!(
            canonical_rows(CANONICAL_MD),
            ROWS,
            "CANONICAL.md's server table changed: follow it here"
        );
        for row in ROWS {
            assert!(
                DIFFERENCES_MD.contains(&format!("- {row}:")),
                "DIFFERENCES.md has no `- {row}:` entry"
            );
        }
        let listed = DIFFERENCES_MD
            .split("## Server differences")
            .nth(1)
            .unwrap_or("")
            .split("\n## ")
            .next();
        let bullets = listed
            .unwrap_or("")
            .lines()
            .filter(|l| l.starts_with("- "))
            .count();
        assert_eq!(
            bullets,
            ROWS.len(),
            "DIFFERENCES.md lists exactly CANONICAL.md's rows as server differences"
        );
    }

    #[test]
    fn server_html_is_the_canonical_golden_but_for_the_documented_differences() {
        let doc = fixture();
        let golden = canonicalize(parse(GOLDEN));
        let mut ours = canonicalize(parse(&to_html(&doc, &HtmlOpts::default())));
        server_to_client(&mut ours, &golden);
        let (mut a, mut b) = (String::new(), String::new());
        serialize(&ours, &mut a);
        serialize(&golden, &mut b);
        assert!(a == b, "{}", first_difference(&a, &b));
        let at = doc.blocks()[1]
            .content
            .iter()
            .position(|n| n.kind == "mention")
            .unwrap_or_default();
        let mut want = doc.to_json();
        want["content"][1]["content"][at]["attrs"]["email"] = Value::Null;
        let back = from_html(&to_html(&doc, &HtmlOpts::default())).to_json();
        assert_eq!(
            back, want,
            "and it still reads back exactly, less the mention's email"
        );
    }

    /// Both embeds with no allowance: the player poster with its foot and the compact row, never an iframe.
    #[test]
    fn embeds_are_the_clients_exactly() {
        let ours = canonicalize(parse(&to_html(&fixture(), &HtmlOpts::default())));
        let golden = canonicalize(parse(GOLDEN));
        let (mut a, mut b) = (Vec::new(), Vec::new());
        find_all(&ours, &class("node-embed"), &mut a);
        find_all(&golden, &class("node-embed"), &mut b);
        let (a, b): (Vec<String>, Vec<String>) = (
            a.into_iter().map(html_of).collect(),
            b.into_iter().map(html_of).collect(),
        );
        assert_eq!(a.len(), 2, "the fixture has a player and a row");
        assert!(
            a.iter().all(|e| !e.contains("<iframe")),
            "never an iframe: {a:?}"
        );
        assert!(
            a[1].contains("class=\"is-row os-embed\"") && !a[1].contains("os-embed-foot"),
            "{}",
            a[1]
        );
        assert_eq!(a, b, "embed subtrees (writer: src/html/write/embed.rs)");
    }

    #[test]
    fn widths_and_the_standalone_page_change_only_their_documented_parts() {
        let doc = fixture();
        let narrow = canonical(&to_html(&doc, &HtmlOpts::default()));
        for (width, class) in [
            ("wide", "os-doc os-doc--wide"),
            ("full", "os-doc os-doc--full"),
        ] {
            let width = width.parse().unwrap_or_else(|e| panic!("{e}"));
            let out = canonical(&to_html(
                &doc,
                &HtmlOpts {
                    width,
                    ..HtmlOpts::default()
                },
            ));
            assert_eq!(out.replacen(class, "os-doc os-doc--narrow", 1), narrow);
        }
        let page = to_html(
            &doc,
            &HtmlOpts {
                standalone: true,
                ..HtmlOpts::default()
            },
        );
        let mut body = parse(&page);
        let root = find(&mut body, "the doc root", &class("os-doc")).clone();
        let open = canonical(&html_of(&root));
        let open = open
            .replacen("class=\"is-open os-expand\"", "class=\"os-expand\"", 1)
            .replacen(
                "aria-expanded=\"true\" aria-label=\"Collapse\"",
                "aria-expanded=\"false\" aria-label=\"Expand\"",
                1,
            );
        let open = open.replacen(
            "<div class=\"os-expand-body\">",
            "<div class=\"os-expand-body\" style=\"display: none\">",
            1,
        );
        assert_eq!(
            open, narrow,
            "open expands (row: closed `expand` body) are the standalone page's only difference"
        );
    }

    #[test]
    fn server_html_is_a_fixed_point_of_reading_and_writing() {
        let doc = fixture();
        let once = to_html(&doc, &HtmlOpts::default());
        assert_eq!(to_html(&from_html(&once), &HtmlOpts::default()), once);
    }
}
