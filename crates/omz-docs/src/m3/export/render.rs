//! One page as an export file: markdown with a `# title` line, or docmodel's standalone HTML page.
//! The `print` kind adds print rules. A page cut at the read budget ends with a visible marker, never passing as whole.

use std::sync::Arc;

use omz_docmodel::{Doc, HtmlOpts, MarkdownOpts, Width, to_html, to_markdown_with};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::diff::stored_doc;

const CUT_TEXT: &str = "The rest of the page is in Docs; open the page to read it.";
const CUT_LEAD: &str = "This export stops at the page limits.";
const MAX_SLUG_CHARS: usize = 60;

const EXPORT_CSS: &str = concat!(
    "<style>.os-export-title{max-width:760px;margin:40px auto 0;padding:0 24px;font-size:2.2em;line-height:1.2;",
    "font-weight:600}.export-cut{margin-top:2em;padding-top:1em;color:#5f5f5f}</style>",
);

const PRINT_CSS: &str = concat!(
    "<style>@page{margin:18mm 16mm}@media print{body{font-size:11pt}.os-export-title{margin-top:0;padding:0}",
    "h1,h2,h3,h4,h5,h6{break-after:avoid;page-break-after:avoid;break-inside:avoid}",
    "table,pre,.os-code,figure,img,blockquote,.os-panel{break-inside:avoid;page-break-inside:avoid}",
    "thead{display:table-header-group}tr{break-inside:avoid}a{text-decoration:none}}</style>",
);

/// How each page is written: `zip` is the page and its visible descendants as markdown files in a `.zip`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Format {
    #[default]
    Markdown,
    Html,
    /// Standalone print-ready HTML; the client prints it to PDF
    Print,
    Zip,
}

/// What one page file is written as.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Page {
    Markdown,
    Html,
    Print,
}

impl Page {
    pub fn ext(self) -> &'static str {
        match self {
            Self::Markdown => "md",
            Self::Html => "html",
            Self::Print => "print.html",
        }
    }

    pub fn content_type(self) -> &'static str {
        match self {
            Self::Markdown => "text/markdown; charset=utf-8",
            Self::Html | Self::Print => "text/html; charset=utf-8",
        }
    }
}

/// A page's stored, derived content as read for an export.
#[derive(Debug)]
pub struct Source {
    pub id: Uuid,
    pub title: String,
    pub width: Width,
    pub doc: Doc,
    pub cut: bool,
}

impl Source {
    pub fn new(id: Uuid, title: String, width: &str, content: Value, damage: &Value) -> Self {
        Self {
            id,
            title,
            width: width_of(width),
            doc: stored_doc(content),
            cut: damage.get("cut").is_some_and(Value::is_string),
        }
    }
}

fn width_of(width: &str) -> Width {
    match width {
        "wide" => Width::Wide,
        "full" => Width::Full,
        _ => Width::Narrow,
    }
}

/// The file text of one page; `titles` holds the titles of the linked pages the reader can view.
pub fn page(kind: Page, src: &Source, titles: Arc<Map<String, Value>>) -> String {
    let title = move |id: &str| titles.get(id).and_then(Value::as_str).map(str::to_owned);
    match kind {
        Page::Markdown => {
            let body = to_markdown_with(
                &src.doc,
                &MarkdownOpts {
                    block_ids: false,
                    page_title: Some(&title),
                },
            );
            let mut out = format!("# {}\n\n{}\n", one_line(&src.title), body.trim_end());
            if src.cut {
                out.push_str("\n> **");
                out.push_str(CUT_LEAD);
                out.push_str("** ");
                out.push_str(CUT_TEXT);
                out.push('\n');
            }
            out
        }
        Page::Html | Page::Print => {
            let opts = HtmlOpts {
                standalone: true,
                title: Some(one_line(&src.title)),
                width: src.width,
                page_title: Some(Arc::new(title)),
                ..HtmlOpts::default()
            };
            let mut out = to_html(&src.doc, &opts);
            let css = if kind == Page::Print {
                format!("{EXPORT_CSS}{PRINT_CSS}")
            } else {
                EXPORT_CSS.to_owned()
            };
            insert(&mut out, Splice::BeforeFirst("</head>"), &css);
            let heading = format!(
                "<h1 class=\"os-export-title\">{}</h1>",
                escape(&one_line(&src.title))
            );
            insert(&mut out, Splice::AfterFirst("<body>"), &heading);
            if src.cut {
                let marker =
                    format!("<p class=\"export-cut\"><strong>{CUT_LEAD}</strong> {CUT_TEXT}</p>");
                insert(&mut out, Splice::BeforeLast("</body>"), &marker);
            }
            out
        }
    }
}

/// Where a splice goes in docmodel's markup (its `<head>` holds only escaped text).
#[derive(Debug, Clone, Copy)]
enum Splice<'a> {
    BeforeFirst(&'a str),
    BeforeLast(&'a str),
    AfterFirst(&'a str),
}

fn insert(out: &mut String, at: Splice<'_>, what: &str) {
    let found = match at {
        Splice::BeforeFirst(mark) => out.find(mark),
        Splice::BeforeLast(mark) => out.rfind(mark),
        Splice::AfterFirst(mark) => out.find(mark).map(|i| i + mark.len()),
    };
    if let Some(i) = found {
        out.insert_str(i, what);
    }
}

fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn one_line(text: &str) -> String {
    let flat: String = text
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let flat = flat.trim();
    if flat.is_empty() {
        "Untitled".to_owned()
    } else {
        flat.to_owned()
    }
}

/// A file name stem: lower-case letters and digits of any script, `-` between words, at most 60 characters.
pub fn slug(title: &str) -> String {
    let mut out = String::new();
    let mut chars = 0;
    for ch in title.chars().flat_map(char::to_lowercase) {
        if chars >= MAX_SLUG_CHARS {
            break;
        }
        if ch.is_alphanumeric() {
            out.push(ch);
            chars += 1;
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
            chars += 1;
        }
    }
    let out = out.trim_end_matches('-');
    if out.is_empty() {
        "page".to_owned()
    } else {
        out.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::{Map, Value, json};
    use uuid::Uuid;

    use super::{Page, Source, escape, one_line, page, slug};

    fn source(damage: &Value) -> Source {
        let content = json!({"type":"doc","content":[{"type":"paragraph","attrs":{"blockId":"para-one"},
            "content":[{"type":"text","text":"Body <b>"}]}]});
        Source::new(
            Uuid::nil(),
            "Plan <x>\n".to_owned(),
            "wide",
            content,
            damage,
        )
    }

    #[test]
    fn markdown_has_a_title_and_no_block_ids() {
        let text = page(
            Page::Markdown,
            &source(&json!({"blocks":[]})),
            Arc::new(Map::new()),
        );
        assert!(text.starts_with("# Plan <x>\n\nBody"), "{text}");
        assert!(!text.contains("b:para-one"), "{text}");
        assert!(!text.contains("stops at the page limits"));
        assert!(text.ends_with('\n'));
        let cut = page(
            Page::Markdown,
            &source(&json!({"cut":"elements"})),
            Arc::new(Map::new()),
        );
        assert!(cut.ends_with("> **This export stops at the page limits.** The rest of the page is in Docs; open the page to read it.\n"), "{cut}");
    }

    #[test]
    fn html_is_standalone_with_an_escaped_heading_and_print_rules_only_for_print() {
        let html = page(
            Page::Html,
            &source(&json!({"blocks":[]})),
            Arc::new(Map::new()),
        );
        assert!(
            html.contains("<h1 class=\"os-export-title\">Plan &lt;x&gt;</h1>"),
            "{html}"
        );
        assert!(html.contains("os-export-title{"), "{html}");
        assert!(!html.contains("@page"), "{html}");
        assert!(!html.contains("export-cut\"><strong>"));
        assert!(html.contains("os-doc--wide"), "{html}");
        let print = page(
            Page::Print,
            &source(&json!({"cut":"elements"})),
            Arc::new(Map::new()),
        );
        assert!(print.contains("@page{"), "{print}");
        let marker = print.find("<p class=\"export-cut\"><strong>").unwrap();
        assert!(marker < print.rfind("</body>").unwrap());
        assert!(print.find("<h1 class").unwrap() > print.find("<body>").unwrap());
        assert!(print.find("@page").unwrap() < print.find("</head>").unwrap());
    }

    #[test]
    fn slugs_escapes_and_titles() {
        assert_eq!(slug("Hello, World! 2026"), "hello-world-2026");
        assert_eq!(slug("  Ünïcode — Straße "), "ünïcode-straße");
        assert_eq!(slug("!!!"), "page");
        assert_eq!(slug(&"a".repeat(80)).chars().count(), 60);
        assert_eq!(slug(&format!("{} b", "a".repeat(59))), "a".repeat(59));
        assert_eq!(
            escape("<a href=\"x\">'&'</a>"),
            "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;"
        );
        assert_eq!(one_line(" \n\t "), "Untitled");
        assert_eq!(one_line("a\nb"), "a b");
        assert_eq!(Page::Print.ext(), "print.html");
        assert_eq!(
            Page::Markdown.content_type(),
            "text/markdown; charset=utf-8"
        );
        assert_eq!(Page::Html.content_type(), "text/html; charset=utf-8");
    }

    #[test]
    fn html_keeps_the_width_title_and_linked_page_titles() {
        let linked = Uuid::from_u128(9).to_string();
        let content = json!({"type":"doc","content":[{"type":"paragraph","attrs":{"blockId":"para-one"},
            "content":[{"type":"pageLink","attrs":{"pageId":linked}}]}]});
        let titles: Map<String, Value> = [(linked, json!("Pump runbook"))].into_iter().collect();
        let titles = Arc::new(titles);
        for (width, class) in [
            ("wide", "wide"),
            ("full", "full"),
            ("narrow", "narrow"),
            ("odd", "narrow"),
        ] {
            let src = Source::new(
                Uuid::nil(),
                "T & co".to_owned(),
                width,
                content.clone(),
                &json!({}),
            );
            let html = page(Page::Html, &src, Arc::clone(&titles));
            assert!(
                html.contains(&format!("<div class=\"os-doc os-doc--{class}")),
                "{width}: {html}"
            );
            assert!(html.contains("<title>T &amp; co</title>"), "{html}");
            assert!(html.contains("Pump runbook"), "{html}");
            assert!(page(Page::Markdown, &src, Arc::clone(&titles)).contains("Pump runbook"));
        }
    }
}
