// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The shared URL cases (`contract/docs/schema/url-cases.json`; the editor's `url.ts` runs the same file)
//! through `url_allowed`, the schema's url attrs, and every reader of a link: validate, markdown and HTML.
#![expect(
    clippy::option_option,
    reason = "test generators model absent, null and set attributes"
)]
use omz_docmodel::{
    ConfluenceCtx, Doc, HtmlOpts, Node, SchemaErrorCode, doc_schema, from_confluence_storage,
    from_html, from_markdown, to_html, to_markdown, url_allowed, validate,
};
use serde::Deserialize;
use serde_json::{Value, json};

#[cfg(test)]
const CASES: &str = include_str!("../../../contract/docs/schema/url-cases.json");

#[cfg(test)]
#[derive(Deserialize)]
struct Case {
    value: String,
    schemes: Vec<String>,
    relative: bool,
    #[serde(rename = "maxLength")]
    max_length: usize,
    allowed: bool,
    /// Pasted-HTML and Confluence readers allow the value once they drop surrounding whitespace (+ U+00A0).
    #[serde(rename = "readerTrimmed", default)]
    reader_trimmed: bool,
    /// What every reader stores for the value (`null`: no link, the words stay); absent when not stated.
    #[serde(default, deserialize_with = "present")]
    stored: Option<Option<String>>,
    note: String,
}

#[cfg(test)]
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[cfg(test)]
fn cases() -> Vec<Case> {
    let cases: Vec<Case> =
        serde_json::from_str(CASES).unwrap_or_else(|e| panic!("url-cases.json: {e}"));
    assert_eq!(
        cases.len(),
        121,
        "url-cases.json changed: check the new cases here"
    );
    cases
}

#[cfg(test)]
mod tests {
    use super::*;
    use omz_docmodel::Relative;

    /// The whole rule for a case: `url_allowed` plus `maxLength` in UTF-16 units.
    fn rule(c: &Case, value: &str) -> bool {
        url_allowed(value, &c.schemes, Relative::from(c.relative))
            && value.encode_utf16().count() <= c.max_length
    }

    /// The url attr a case stands for: `(owner, attr, is_mark)`, matched on schemes, `relative` and `maxLength`.
    fn attr_of(c: &Case) -> (&'static str, &'static str, bool) {
        let s = doc_schema();
        let owners = [
            ("link", "href", true),
            ("image", "src", false),
            ("embed", "url", false),
            ("linkCard", "url", false),
        ];
        let spec = |(o, a, mark): (&str, &str, bool)| {
            if mark {
                s.mark(o).and_then(|(_, m)| m.attr(a))
            } else {
                s.node(o).and_then(|(_, n)| n.attr(a))
            }
        };
        let matches = |o| {
            spec(o).is_some_and(|a| {
                (&a.schemes, a.relative, a.max_length)
                    == (&c.schemes, c.relative, Some(c.max_length))
            })
        };
        owners
            .into_iter()
            .find(|o| matches(*o))
            .unwrap_or_else(|| panic!("no url attr has the case's rule: {}", c.note))
    }

    fn links(doc: &Doc) -> Vec<String> {
        fn walk(n: &Node, out: &mut Vec<String>) {
            let hrefs = n
                .marks
                .iter()
                .filter(|m| m.kind == "link")
                .filter_map(|m| m.attrs.get("href")?.as_str());
            out.extend(hrefs.map(String::from));
            n.content.iter().for_each(|c| walk(c, out));
        }
        let mut out = Vec::new();
        walk(doc.root(), &mut out);
        out.dedup();
        out
    }

    fn linked(value: &str) -> Value {
        let text = json!({"type": "text", "text": "x", "marks": [{"type": "link", "attrs": {"href": value}}]});
        json!({"type": "doc", "content": [{"type": "paragraph", "content": [text]}]})
    }

    /// The case's value through `validate` on its own attr: kept exactly, or refused (dropped, or the node refused).
    /// U+0000 cannot be stored: validate refuses the whole document with `invalid_character`.
    fn through_validate(c: &Case) -> bool {
        let (owner, attr, mark) = attr_of(c);
        if c.value.contains('\0') {
            let block =
                json!({"type": "doc", "content": [{"type": owner, "attrs": {attr: c.value}}]});
            let doc = if mark { linked(&c.value) } else { block };
            let code = validate(doc).err().map(|e| e.code);
            assert_eq!(
                code,
                Some(SchemaErrorCode::InvalidCharacter),
                "{}: U+0000 is refused",
                c.note
            );
            return false;
        }
        if mark {
            let doc = validate(linked(&c.value)).unwrap_or_else(|e| panic!("{}: {e}", c.note));
            assert_eq!(doc.root().plain_text(), "x", "{}: the text stays", c.note);
            return links(&doc) == [c.value.clone()];
        }
        let mut attrs = json!({ attr: c.value });
        if owner == "embed" {
            attrs["provider"] = json!("youtube");
        }
        let doc = validate(json!({"type": "doc", "content": [{"type": owner, "attrs": attrs}]}));
        doc.ok().and_then(|d| {
            d.blocks()
                .first()
                .and_then(|b| b.attr_str(attr))
                .map(String::from)
        }) == Some(c.value.clone())
    }

    #[test]
    fn every_case_through_url_allowed_and_its_schema_attr() {
        for c in cases() {
            assert_eq!(
                rule(&c, &c.value),
                c.allowed,
                "url_allowed: {} ({:?})",
                c.note,
                c.value
            );
            assert_eq!(
                through_validate(&c),
                c.allowed,
                "validate: {} ({:?})",
                c.note,
                c.value
            );
        }
    }

    /// What an HTML source can carry: the parser turns NUL into U+FFFD and CR into LF; `None` when that changes it.
    fn html_carries(value: &str) -> Option<String> {
        let v = value
            .replace('\0', "\u{FFFD}")
            .replace("\r\n", "\n")
            .replace('\r', "\n");
        (v == value).then_some(v)
    }

    /// Markdown carries every value but NUL (`CommonMark` replaces it; the reader makes no link of it).
    fn markdown_carries(value: &str) -> Option<String> {
        (!value.contains('\0')).then(|| value.to_string())
    }

    /// `[x](<value>)`: the bracketed destination keeps leading and trailing spaces, and backslash escapes keep `\`,
    /// `&`, `<` and `>` literal, so the destination is the value itself (a line ending makes it no link).
    fn markdown_link(value: &str) -> String {
        let mut dest = String::new();
        for ch in value.chars() {
            if matches!(ch, '\\' | '&' | '<' | '>') {
                dest.push('\\');
            }
            dest.push(ch);
        }
        format!("[x](<{dest}>)")
    }

    fn html_link(value: &str) -> String {
        let attr = value
            .replace('&', "&amp;")
            .replace('"', "&quot;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        format!("<p><a href=\"{attr}\">x</a></p>")
    }

    /// What every reader drops around a URL before the rule: ASCII whitespace and U+00A0 (the paste trim, one set for
    /// markdown, HTML and Confluence). The rest is stored as written; nothing is percent-encoded.
    fn reader_trim(_format: &str, value: &str) -> String {
        value
            .trim_matches(|c: char| c.is_ascii_whitespace() || c == '\u{a0}')
            .to_string()
    }

    /// Readers check the URL as written without what [`reader_trim`] drops, so a value differing only by that reads as
    /// the trimmed URL; any other value as the case says.
    fn check_reader(c: &Case, format: &str, doc: &Doc, carried: Option<&str>) {
        let got = links(doc);
        let text = doc.root().plain_text();
        let trimmed = reader_trim(format, &c.value);
        let allowed = rule(c, &trimmed);
        assert!(
            text == "x" || (format == "markdown" && !allowed),
            "{format}: {} keeps the text: {text:?}",
            c.note
        );
        assert!(
            !got.contains(&c.value) || c.allowed,
            "{format}: refused {:?} became a link",
            c.value
        );
        assert!(
            got.iter().all(|h| rule(c, h)),
            "{format}: {} read a link the rule refuses: {got:?}",
            c.note
        );
        if carried.is_some() {
            let want: Vec<String> = if allowed { vec![trimmed] } else { Vec::new() };
            assert_eq!(got, want, "{format}: {} ({:?})", c.note, c.value);
        }
    }

    /// `readerTrimmed` rows: stored values stay strict, the pasted-HTML and Confluence readers allow the trimmed value;
    /// a trim is surrounding TAB LF FF CR SPACE (+ U+00A0 there), never another Unicode space or one inside.
    #[test]
    fn reader_trims_only_surrounding_whitespace() {
        let all = cases();
        for c in all.iter().filter(|c| c.reader_trimmed) {
            assert!(
                !c.allowed && !rule(c, &c.value),
                "{}: stored values are strict",
                c.note
            );
            assert!(
                rule(c, &reader_trim("html", &c.value)),
                "{}: readers allow the trimmed value",
                c.note
            );
            let ctx = ConfluenceCtx::default();
            let imp = from_confluence_storage(&html_link(&c.value), &ctx);
            assert_eq!(
                links(&imp.doc),
                [reader_trim("html", &c.value)],
                "confluence: {}",
                c.note
            );
        }
        let turned = |format: &str| -> Vec<&str> {
            let refused = all.iter().filter(|c| !c.allowed);
            refused
                .filter(|c| rule(c, &reader_trim(format, &c.value)))
                .map(|c| c.note.as_str())
                .collect()
        };
        let ascii = [
            "leading space on an allowed URL",
            "trailing space",
            "leading space",
        ];
        assert_eq!(
            turned("markdown"),
            turned("html"),
            "one trim for every reader"
        );
        let flagged: Vec<&str> = all
            .iter()
            .filter(|c| c.reader_trimmed)
            .map(|c| c.note.as_str())
            .collect();
        let html = turned("html");
        assert!(
            flagged.iter().chain(&ascii).all(|n| html.contains(n)),
            "{html:?}"
        );
        let kept = from_html("<a href=\"&nbsp;https://a.example/&nbsp;\">x</a>");
        assert_eq!(
            links(&kept),
            ["https://a.example/"],
            "HTML drops a surrounding no-break space"
        );
        for refused in [
            "https://a.example/a&nbsp;b",
            "https://a.example/\u{2028}",
            "https://a.example/\u{2003}",
        ] {
            let doc = from_html(&format!("<a href=\"{refused}\">x</a>"));
            assert!(
                links(&doc).is_empty() && doc.root().plain_text() == "x",
                "{refused:?}"
            );
        }
    }

    /// The markdown reader trims ASCII whitespace and U+00A0 at a destination's edges and stores the rest as written:
    /// an inner or other Unicode space is refused by the URL rule (the text stays), and nothing is percent-encoded.
    #[test]
    fn markdown_trims_edges_and_stores_destinations_as_written() {
        let cases = [
            ("[x](https://a.example/\u{a0})", Some("https://a.example/")),
            ("[x](https://a.example/a\u{a0}b)", None),
            ("[x](\u{a0}https://a.example/)", Some("https://a.example/")),
            ("[x](<https://a.example/\u{3000}>)", None),
            (
                "[x](https://a.example/%C2%A0)",
                Some("https://a.example/%C2%A0"),
            ),
            (
                "[x](https://a.example/caf\u{e9}?q=\u{e9}#\u{e9})",
                Some("https://a.example/caf\u{e9}?q=\u{e9}#\u{e9}"),
            ),
            (
                "[x](https://b\u{fc}cher.example/)",
                Some("https://b\u{fc}cher.example/"),
            ),
            (
                "[x](https://a.example/100%)",
                Some("https://a.example/100%"),
            ),
        ];
        for (md, want) in cases {
            let doc = from_markdown(md);
            assert_eq!(
                links(&doc),
                want.into_iter().map(String::from).collect::<Vec<_>>(),
                "{md:?}"
            );
            assert_eq!(doc.root().plain_text(), "x", "{md:?}");
            assert_eq!(
                links(&from_markdown(&to_markdown(&doc))),
                links(&doc),
                "{md:?}: written back, read the same"
            );
        }
        for literal in [
            "[x](https://a.example/\u{1}x)",
            "[x](https://a.example/a b)",
        ] {
            let doc = from_markdown(literal);
            assert!(
                links(&doc).is_empty(),
                "{literal:?}: a control character or an inner space makes no link"
            );
            assert!(
                doc.root().plain_text().contains("https://a.example/"),
                "{literal:?}: the text stays as typed"
            );
        }
    }

    /// Confluence also drops a surrounding no-break space (its editor leaves `&nbsp;` at link edges), nothing else.
    #[test]
    fn confluence_trims_a_surrounding_nbsp_only() {
        let ctx = ConfluenceCtx::default();
        let read =
            |href: &str| from_confluence_storage(&format!("<p><a href=\"{href}\">x</a></p>"), &ctx);
        let kept = read("https://a.example/&nbsp;");
        assert_eq!(links(&kept.doc), ["https://a.example/"]);
        for refused in [
            "https://a.example/a&nbsp;b",
            "https://a.example/\u{2028}",
            "https://a.example/\u{3000}",
        ] {
            let imp = read(refused);
            assert!(
                links(&imp.doc).is_empty() && imp.doc.root().plain_text() == "x",
                "{refused}"
            );
            assert!(
                imp.notes.iter().any(|n| n.name == "link.unsafe"),
                "{refused}: {:?}",
                imp.notes
            );
        }
    }

    #[test]
    fn every_link_case_through_markdown_and_html_readers() {
        let mut reshaped = Vec::new();
        for c in cases().iter().filter(|c| attr_of(c).2) {
            let md = markdown_carries(&c.value);
            check_reader(
                c,
                "markdown",
                &from_markdown(&markdown_link(&c.value)),
                md.as_deref(),
            );
            let html = html_carries(&c.value);
            check_reader(c, "html", &from_html(&html_link(&c.value)), html.as_deref());
            if md.is_none() || html.is_none() {
                reshaped.push(c.note.clone());
            }
        }
        let reshaped: Vec<&str> = reshaped.iter().map(String::as_str).collect();
        assert_eq!(
            reshaped,
            ["CR split", "NUL", "NUL in path"],
            "only these values cannot be carried as written"
        );
    }

    /// A bare destination's backslash escape: `\`, `&` (else an entity decodes), `<`, `>` and parentheses.
    fn bare_escape(ch: char) -> Option<char> {
        matches!(ch, '\\' | '&' | '<' | '>' | '(' | ')').then_some('\\')
    }

    /// `stored` rows: every reader (markdown bare and angle-bracketed, pasted HTML, Confluence) stores exactly that, or
    /// no link with the words kept; nothing is percent-encoded or otherwise repaired.
    #[test]
    fn every_stored_row_is_what_every_reader_stores() {
        let rows: Vec<Case> = cases().into_iter().filter(|c| c.stored.is_some()).collect();
        assert_eq!(
            rows.len(),
            21,
            "url-cases.json: stored rows changed; check the new ones here"
        );
        let ctx = ConfluenceCtx::default();
        for c in &rows {
            let want: Vec<String> = c.stored.clone().flatten().into_iter().collect();
            let bare: String = c
                .value
                .chars()
                .flat_map(|ch| bare_escape(ch).into_iter().chain([ch]))
                .collect();
            let bare = from_markdown(&format!("[x]({bare})"));
            let reads = [
                ("markdown <>", from_markdown(&markdown_link(&c.value))),
                ("markdown", bare),
                ("html", from_html(&html_link(&c.value))),
                (
                    "confluence",
                    from_confluence_storage(&html_link(&c.value), &ctx).doc,
                ),
            ];
            for (format, doc) in reads {
                assert_eq!(links(&doc), want, "{format}: {} ({:?})", c.note, c.value);
                assert_eq!(
                    doc.root().plain_text(),
                    "x",
                    "{format}: {}: the words stay",
                    c.note
                );
            }
        }
    }

    fn relative_doc() -> Doc {
        let run = |t: &str, href: &str| json!({"type": "text", "text": t, "marks": [{"type": "link", "attrs": {"href": href}}]});
        let para = json!({"type": "paragraph", "content": [run("page", "/d/abc"), {"type": "text", "text": " "}, run("block", "#b-id")]});
        validate(json!({"type": "doc", "content": [para]})).unwrap_or_else(|e| panic!("{e}"))
    }

    #[test]
    fn relative_links_survive_every_format_and_stay_relative_without_a_base() {
        let doc = relative_doc();
        assert_eq!(links(&doc), ["/d/abc", "#b-id"]);
        let html = to_html(&doc, &HtmlOpts::default());
        assert!(
            html.contains("href=\"/d/abc\"") && html.contains("href=\"#b-id\""),
            "{html}"
        );
        assert_eq!(from_html(&html), doc, "HTML reads them back");
        assert_eq!(
            links(&from_markdown(&to_markdown(&doc))),
            ["/d/abc", "#b-id"],
            "markdown reads them back"
        );
        let base = HtmlOpts {
            base_url: Some("https://omz.example.com/".into()),
            ..HtmlOpts::default()
        };
        let out = to_html(&doc, &base);
        assert!(
            out.contains("href=\"https://omz.example.com/d/abc\"")
                && out.contains("href=\"#b-id\""),
            "{out}"
        );
        let odd = HtmlOpts {
            base_url: Some("javascript:".into()),
            ..HtmlOpts::default()
        };
        assert!(
            to_html(&doc, &odd).contains("href=\"/d/abc\""),
            "a base the rule refuses is not used"
        );
    }

    #[test]
    fn confluence_relative_links_are_relative_to_confluence_so_they_stay_text() {
        let ctx = ConfluenceCtx {
            site_base: "https://x.atlassian.net/wiki".into(),
            ..ConfluenceCtx::default()
        };
        let imp = from_confluence_storage(
            "<p><a href=\"/d/abc\">rel</a> <a href=\"https://a.example/\">abs</a></p>",
            &ctx,
        );
        assert_eq!(links(&imp.doc), ["https://a.example/"]);
        assert!(
            imp.notes.iter().any(|n| n.name == "link.relative"),
            "{:?}",
            imp.notes
        );
    }

    /// The overseer's userinfo list (docs-editor adds the same rows to url-cases.json): the authority only.
    #[test]
    fn userinfo_is_refused_only_in_the_authority() {
        let all = ["http", "https", "mailto", "tel", "omegastar"].map(String::from);
        let refused = [
            "https://user@host.example/",
            "https://user:pass@host.example/p?sig=x",
            "https://a@b@host.example/",
            "https://user:@host.example/",
            "https://:pass@host.example/",
            "HTTPS://USER@HOST.EXAMPLE/",
            "https://user@b\u{fc}cher.example/",
            "https://us%40er@host.example/",
            "https:user@host.example/",
            "omegastar://user@docs/x",
        ];
        for v in refused {
            assert!(!url_allowed(v, &all, Relative::Allowed), "{v}");
        }
        let allowed = [
            "https://host.example/@user",
            "https://host.example/p?u=a@b.c",
            "https://host.example/#@x",
            "mailto:a@b.c",
            "https://b\u{fc}cher.example/",
            "/d/a@b",
            "#@x",
        ];
        for v in allowed {
            assert!(url_allowed(v, &all, Relative::Allowed), "{v}");
        }
    }
}
