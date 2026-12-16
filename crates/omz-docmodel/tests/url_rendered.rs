// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! url-cases.json `rendered_href`: a peer's stored href renders (`to_html`, `render_html`, `to_markdown`) as exactly that
//! href or, when null, as text only; read back by html5ever and pulldown-cmark, with no other anchor attributes.
#![expect(
    clippy::option_option,
    reason = "test generators model absent, null and set attributes"
)]
use html5ever::TokenizerResult;
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::{
    BufferQueue, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use omz_docmodel::{FRAGMENT, HtmlOpts, read_y, render_html, to_html, to_markdown};
use pulldown_cmark::{Event, Options, Parser, Tag};
use serde::Deserialize;
use std::cell::RefCell;
use yrs::types::xml::XmlFragment;
use yrs::types::{Attrs, text::Text};
use yrs::{Any, Doc as YDoc, Transact, XmlElementPrelim, XmlTextPrelim};

#[cfg(test)]
const CASES: &str = include_str!("../../../contract/docs/schema/url-cases.json");

#[cfg(test)]
#[derive(Deserialize)]
struct Case {
    value: String,
    note: String,
    /// Absent: not a link-rule row; `null`: renders as text only.
    #[serde(default, deserialize_with = "present")]
    rendered_href: Option<Option<String>>,
}

#[cfg(test)]
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[cfg(test)]
fn rows() -> Vec<(Case, Option<String>)> {
    let all: Vec<Case> =
        serde_json::from_str(CASES).unwrap_or_else(|e| panic!("url-cases.json: {e}"));
    let rows: Vec<(Case, Option<String>)> = all
        .into_iter()
        .filter_map(|mut c| c.rendered_href.take().map(|r| (c, r)))
        .collect();
    assert_eq!(
        rows.len(),
        108,
        "url-cases.json: rendered_href rows changed; check the new ones here"
    );
    rows
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// A peer's page: one paragraph whose text "x" carries a link with `href` exactly as given.
    fn peer_page(href: &str) -> (YDoc, yrs::XmlFragmentRef) {
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        {
            let mut txn = y.transact_mut();
            let p = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            let t = p.push_back(&mut txn, XmlTextPrelim::new(""));
            let mark = Any::from(HashMap::from([("href".to_string(), Any::from(href))]));
            let fmt: Attrs = Attrs::from([("link".into(), mark)]);
            t.insert_with_attributes(&mut txn, 0, "x", fmt);
        }
        (y, frag)
    }

    #[derive(Default)]
    struct Anchors(RefCell<Vec<Vec<(String, String)>>>);

    impl TokenSink for Anchors {
        type Handle = ();

        fn process_token(&self, token: Token, _line: u64) -> TokenSinkResult<()> {
            if let Token::TagToken(tag) = token
                && tag.kind == TagKind::StartTag
                && &*tag.name == "a"
            {
                let attrs = tag
                    .attrs
                    .iter()
                    .map(|a| (a.name.local.to_string(), a.value.to_string()))
                    .collect();
                self.0.borrow_mut().push(attrs);
            }
            TokenSinkResult::Continue
        }
    }

    /// Every `<a>` start tag's attributes, as an HTML parser reads them (entities decoded).
    fn anchors(html: &str) -> Vec<Vec<(String, String)>> {
        let tok = Tokenizer::new(Anchors::default(), TokenizerOpts::default());
        let input = BufferQueue::default();
        input.push_back(StrTendril::from_slice(html));
        match tok.feed(&input) {
            TokenizerResult::Done
            | TokenizerResult::Script(())
            | TokenizerResult::EncodingIndicator(_) => {}
        }
        tok.end();
        tok.sink.0.into_inner()
    }

    fn hrefs_of(c: &Case, html: &str) -> Vec<String> {
        let mut out = Vec::new();
        for a in anchors(html) {
            let names: Vec<&str> = a.iter().map(|(n, _)| n.as_str()).collect();
            assert!(
                names.iter().all(|n| ["href", "rel", "target"].contains(n)),
                "{}: anchor attrs {names:?}",
                c.note
            );
            out.extend(a.into_iter().filter(|(n, _)| n == "href").map(|(_, v)| v));
        }
        out
    }

    fn markdown_dests(md: &str) -> Vec<String> {
        let opts = Options::ENABLE_TABLES
            | Options::ENABLE_TASKLISTS
            | Options::ENABLE_STRIKETHROUGH
            | Options::ENABLE_GFM;
        Parser::new_ext(md, opts)
            .filter_map(|e| match e {
                Event::Start(Tag::Link { dest_url, .. }) => Some(dest_url.to_string()),
                Event::Start(_)
                | Event::End(_)
                | Event::Text(_)
                | Event::Code(_)
                | Event::InlineMath(_)
                | Event::DisplayMath(_)
                | Event::Html(_)
                | Event::InlineHtml(_)
                | Event::FootnoteReference(_)
                | Event::SoftBreak
                | Event::HardBreak
                | Event::Rule
                | Event::TaskListMarker(_) => None,
            })
            .collect()
    }

    #[test]
    fn every_rendered_href_row_renders_exactly() {
        for (c, want) in rows() {
            let (y, frag) = peer_page(&c.value);
            let doc = read_y(&y.transact(), &frag);
            let want: Vec<String> = want.into_iter().collect();
            let html = to_html(&doc, &HtmlOpts::default());
            assert_eq!(
                hrefs_of(&c, &html),
                want,
                "to_html: {} ({:?})",
                c.note,
                c.value
            );
            let live = render_html(&y.transact(), &frag, &HtmlOpts::default());
            assert_eq!(
                hrefs_of(&c, &live),
                want,
                "render_html: {} ({:?})",
                c.note,
                c.value
            );
            assert_eq!(doc.root().plain_text(), "x", "{}: the words stay", c.note);
            let md = to_markdown(&doc);
            assert_eq!(
                markdown_dests(&md),
                want,
                "to_markdown → CommonMark: {} ({:?})\n{md}",
                c.note,
                c.value
            );
        }
    }
}
