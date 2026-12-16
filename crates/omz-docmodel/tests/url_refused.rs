// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! A URL the rule refuses never fails a format read and never becomes page text: a link keeps its text, an image
//! its alt text, a card or embed its title, else a placeholder naming at most the host; each one is counted.
#![expect(
    clippy::string_slice,
    reason = "assertions slice ASCII test strings at known offsets"
)]
use omz_docmodel::{
    ConfluenceCtx, Doc, HtmlOpts, Imported, NoteKind, ReadNotes, from_confluence_storage,
    from_html_noted, from_markdown_noted, to_html, to_markdown, to_text,
};

#[cfg(test)]
fn links(doc: &Doc) -> Vec<String> {
    fn walk(n: &omz_docmodel::Node, out: &mut Vec<String>) {
        let hrefs = n
            .marks
            .iter()
            .filter(|m| m.kind == "link")
            .filter_map(|m| m.attrs.get("href")?.as_str());
        out.extend(hrefs.map(String::from));
        out.extend(
            ["src", "url"]
                .into_iter()
                .filter_map(|k| n.attr_str(k))
                .map(String::from),
        );
        n.content.iter().for_each(|c| walk(c, out));
    }
    let mut out = Vec::new();
    walk(doc.root(), &mut out);
    out
}

#[cfg(test)]
fn check(
    format: &str,
    input: &str,
    (doc, notes): (Doc, ReadNotes),
    case: (&str, &[&str], &[&str]),
) {
    let (text, urls, refused) = case;
    assert_eq!(to_text(&doc).trim(), text, "{format}: {input}");
    assert_eq!(links(&doc), urls, "{format}: {input}");
    assert_eq!(notes.refused_urls, refused, "{format}: {input}");
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `(input, the read's text, its URLs, the ReadNotes entries)`.
    type Case = (
        &'static str,
        &'static str,
        &'static [&'static str],
        &'static [&'static str],
    );

    const MARKDOWN: &[Case] = &[
        (
            "[keep](javascript:x)",
            "keep",
            &[],
            &["link javascript:: a scheme that is not allowed"],
        ),
        ("[ok](< https://ok.io/ >)", "ok", &["https://ok.io/"], &[]),
        (
            "![alt text](data:image/png;base64,AAAA)",
            "alt text",
            &[],
            &["image data:: a scheme that is not allowed"],
        ),
        (
            "![](ftp://files.example/x.png)",
            "Image from files.example (link removed)",
            &[],
            &["image ftp://files.example: a scheme that is not allowed"],
        ),
        (
            "::card{url=\"javascript:x\"}",
            "Link (removed)",
            &[],
            &["card javascript:: a scheme that is not allowed"],
        ),
        (
            "::card{url=\" https://ok.io/ \"}",
            "https://ok.io/",
            &["https://ok.io/"],
            &[],
        ),
        (
            "::embed{url=\"ftp://files.example/x\"}",
            "Link to files.example (removed)",
            &[],
            &["embed ftp://files.example: a scheme that is not allowed"],
        ),
        (
            "::image{src=\"data:x\" alt=a}",
            "a",
            &[],
            &["image data:: a scheme that is not allowed"],
        ),
    ];

    const HTML: &[Case] = &[
        (
            "<p><a href=\"javascript:x\">keep</a></p>",
            "keep",
            &[],
            &["link javascript:: a scheme that is not allowed"],
        ),
        (
            "<p><a href=\" https://ok.io/ \">ok</a></p>",
            "ok",
            &["https://ok.io/"],
            &[],
        ),
        (
            "<img src=\"data:image/png;base64,AAAA\" alt=\"alt text\">",
            "alt text",
            &[],
            &["image data:: a scheme that is not allowed"],
        ),
        (
            "<img src=\"ftp://files.example/x.png\">",
            "Image from files.example (link removed)",
            &[],
            &["image ftp://files.example: a scheme that is not allowed"],
        ),
        (
            "<a data-type=\"linkCard\" href=\"ftp://files.example/x\">Spec sheet</a>",
            "Spec sheet",
            &[],
            &["card ftp://files.example: a scheme that is not allowed"],
        ),
        (
            "<div class=\"os-linkcard\"><a href=\"ftp://files.example/x\"><span class=\"os-linkcard-title\">ftp://files.example/x</span></a></div>",
            "Link to files.example (removed)",
            &[],
            &["card ftp://files.example: a scheme that is not allowed"],
        ),
        (
            "<div class=\"os-embed is-row\" data-provider=\"figma\"><div class=\"os-embed-frame\"><div class=\"os-embed-row\"><span class=\"os-embed-poster-text\"><b>Figma</b><span>figma.com</span></span><a class=\"os-embed-row-open\" href=\"ftp://files.example/x\">Open</a></div></div></div>",
            "Figma",
            &[],
            &["embed ftp://files.example: a scheme that is not allowed"],
        ),
        (
            "<figure class=\"os-image\" data-src=\"data:x\" data-alt=\"A plot\"><div class=\"os-image-frame\"></div><figcaption>Cap</figcaption></figure>",
            "A plot\nCap",
            &[],
            &["image data:: a scheme that is not allowed"],
        ),
    ];

    #[test]
    fn refused_urls_leave_text_and_are_counted() {
        for (md, text, urls, refused) in MARKDOWN {
            check(
                "markdown",
                md,
                from_markdown_noted(md),
                (text, urls, refused),
            );
        }
        for (html, text, urls, refused) in HTML {
            check("html", html, from_html_noted(html), (text, urls, refused));
        }
    }

    fn confluence(body: &str) -> Imported {
        let ctx = ConfluenceCtx {
            site_base: "https://x.atlassian.net/wiki".into(),
            ..ConfluenceCtx::default()
        };
        from_confluence_storage(body, &ctx)
    }

    fn lossy(imp: &Imported) -> Vec<&str> {
        imp.notes
            .iter()
            .filter(|n| n.kind == NoteKind::Lossy)
            .map(|n| n.name.as_str())
            .collect()
    }

    #[test]
    fn confluence_refusals_degrade_and_use_published_codes() {
        let cases = [
            (
                "<ac:image><ri:url ri:value=\"data:image/png;base64,AAAA\"/></ac:image>",
                "Image (link removed)",
                "image.unsafe",
            ),
            (
                "<ac:image ac:alt=\"Plot\"><ri:url ri:value=\"javascript:x\"/></ac:image>",
                "Plot",
                "image.unsafe",
            ),
            (
                "<p><a href=\"javascript:x\" data-card-appearance=\"block\">javascript:x</a></p>",
                "Link (removed)",
                "card.unsafe",
            ),
            (
                "<p><a href=\"ftp://files.example/x\" data-card-appearance=\"embed\">Spec</a></p>",
                "Spec",
                "embed.unsafe",
            ),
            (
                "<iframe src=\"ftp://files.example/x\"></iframe>",
                "Link to files.example (removed)",
                "embed.unsafe",
            ),
            (
                "<p><a href=\"https://user:pass@host.example/p\">x</a></p>",
                "x",
                "link.unsafe",
            ),
        ];
        for (body, text, code) in cases {
            let imp = confluence(body);
            assert_eq!(to_text(&imp.doc).trim(), text, "{body}");
            assert!(links(&imp.doc).is_empty(), "{body}: {:?}", links(&imp.doc));
            assert!(lossy(&imp).contains(&code), "{body}: {:?}", imp.notes);
            assert!(omz_docmodel::NOTE_CODES.contains(&code));
        }
    }

    const SECRET: &str = "https://user:pass@host.example/p?sig=SECRET";

    /// Every place a refused URL can stand, in each format. A directive longer than the markdown dialect's span limit
    /// is no directive at all (it stays the text as typed), so the 2 MB payload goes through the image and link forms.
    fn hostile_inputs(url: &str) -> Vec<(&'static str, String)> {
        let q = url.replace('"', "&quot;");
        let mut out = vec![("markdown image", format!("![](<{url}>)"))];
        if url.len() < 4096 {
            out.push(("markdown card", format!("::card{{url=\"{url}\"}}")));
            out.push(("markdown embed", format!("::embed{{url=\"{url}\"}}")));
        }
        out.extend([
            ("markdown link", format!("[kept text](<{url}>)")),
            ("html image", format!("<img src=\"{q}\">")),
            (
                "html card",
                format!("<a data-type=\"linkCard\" href=\"{q}\"></a>"),
            ),
            (
                "html embed",
                format!("<a data-type=\"embed\" href=\"{q}\"></a>"),
            ),
            ("html link", format!("<p><a href=\"{q}\">kept text</a></p>")),
            (
                "confluence image",
                format!("<ac:image><ri:url ri:value=\"{q}\"/></ac:image>"),
            ),
            (
                "confluence card",
                format!("<p><a href=\"{q}\" data-card-appearance=\"block\"></a></p>"),
            ),
            ("confluence embed", format!("<iframe src=\"{q}\"></iframe>")),
        ]);
        out
    }

    fn read(kind: &str, input: &str) -> (Doc, Vec<String>) {
        match kind.split(' ').next() {
            Some("markdown") => {
                let (doc, notes) = from_markdown_noted(input);
                (doc, notes.refused_urls)
            }
            Some("html") => {
                let (doc, notes) = from_html_noted(input);
                (doc, notes.refused_urls)
            }
            _ => {
                let imp = confluence(input);
                (
                    imp.doc.clone(),
                    imp.notes.iter().map(|n| n.detail.clone()).collect(),
                )
            }
        }
    }

    #[test]
    fn hostile_refused_urls_never_reach_text_markdown_html_or_notes() {
        let payload = format!("data:image/png;base64,{}", "QUFB".repeat(500_000));
        let spaced = format!("{SECRET} x");
        for url in [payload.as_str(), SECRET, spaced.as_str()] {
            for (kind, input) in hostile_inputs(url) {
                let (doc, notes) = read(kind, &input);
                let outputs = [
                    to_text(&doc),
                    to_markdown(&doc),
                    to_html(&doc, &HtmlOpts::default()),
                ];
                for out in outputs.iter().chain(&notes) {
                    for leak in ["QUFBQUFB", "user:pass", "SECRET", "host.example/p", "sig="] {
                        assert!(
                            !out.contains(leak),
                            "{kind}: {leak} leaked into {}",
                            &out[..out.len().min(300)]
                        );
                    }
                }
                assert!(
                    notes.iter().all(|n| n.chars().count() <= 200),
                    "{kind}: {notes:?}"
                );
                assert!(!notes.is_empty(), "{kind}: the refusal is counted");
            }
        }
    }
}
