// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The cut: a page past the page limits renders a marker where the read stopped, in every format, and reports the
//! first element left out as `Damage.cut` (`was_cut()`); a page read whole has no cut and no marker.
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use super::canon::canonical;
use super::plant;
use omz_docmodel::{
    FRAGMENT, HtmlOpts, MAX_TEXT, MarkdownOpts, Node, PageRender, read_full, render_page, repair,
    write_y,
};
use serde_json::{Map, Value, json};
use std::iter;
use yrs::{Doc as YDoc, Transact, XmlFragmentRef};

const MD_CUT: &str = "<!-- os-cut: the page continues beyond the server's read limits -->";
const TEXT_CUT: &str = "[os-cut: the page continues beyond the server's read limits]";
const CUT_DIV: &str =
    "<div class=\"os-cut\">The page continues beyond the server's read limits</div>";
const END: &str = "</div></div></div>";
/// Items of 64 KiB: more than `MAX_TEXT` holds.
const ITEMS: usize = 270;

fn para(id: &str, text: &str) -> Node {
    let attrs = Map::from_iter([("blockId".to_string(), Value::String(id.into()))]);
    Node::element("paragraph", attrs, vec![Node::text(text, Vec::new())])
}

fn text_para(id: String, text: String) -> Value {
    json!({"type": "paragraph", "attrs": {"blockId": id}, "content": [{"type": "text", "text": text}]})
}

/// A `kind` list (block id `list_id`) of `ITEMS` items built by `item(i, text)`, then the blocks `after`.
fn long_list(
    kind: &str,
    list_id: &str,
    item: impl Fn(usize, String) -> Value,
    after: &[Value],
) -> Value {
    let filler = "x".repeat(64 << 10);
    let items: Vec<Value> = (0..ITEMS)
        .map(|i| item(i, format!("item {i} {filler}")))
        .collect();
    let list = json!({"type": kind, "attrs": {"blockId": list_id}, "content": items});
    json!({"type": "doc", "content": iter::once(list).chain(after.iter().cloned()).collect::<Vec<_>>()})
}

/// How many items of list `id` the plain read shows.
fn items_read(y: &YDoc, f: &XmlFragmentRef, id: &str) -> usize {
    read_full(&y.transact(), f)
        .doc
        .find_block(id)
        .map_or(0, |l| l.content.len())
}

/// The render read and `read_full` agree on the damage and on `cut`; returns the render.
fn render(y: &YDoc, f: &XmlFragmentRef, cut: Option<&str>) -> PageRender {
    let page = render_page(&y.transact(), f);
    let read = read_full(&y.transact(), f);
    assert_eq!(
        page.damage, read.damage,
        "the render read reports what read_full does"
    );
    assert_eq!(page.damage.cut.as_deref(), cut);
    assert_eq!(
        (page.was_cut(), read.was_cut()),
        (cut.is_some(), cut.is_some())
    );
    if let Some(id) = cut {
        let reason = page.damage.unreadable.get(id);
        assert!(
            reason.is_some_and(|r| r.contains("page limits")),
            "{:?}",
            page.damage
        );
    }
    page
}

fn tail_of(s: &str) -> &str {
    s.get(s.floor_char_boundary(s.len().saturating_sub(300))..)
        .unwrap_or_default()
}

#[test]
fn a_first_block_past_max_text_reads_as_the_cut_not_as_an_empty_page() {
    let big = "y".repeat(MAX_TEXT + 1);
    let root = Node::element(
        "doc",
        Map::new(),
        vec![para("bigpara001", &big), para("after00001", "after")],
    );
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    write_y(&mut y.transact_mut(), &f, &repair(root));
    let page = render(&y, &f, Some("bigpara001"));
    assert!(
        page.damage.holders.is_empty(),
        "the page itself holds the block: {:?}",
        page.damage.holders
    );
    let body = format!(
        "<div class=\"os-doc os-doc--narrow\"><div><div class=\"os-doc-body\">{CUT_DIV}{END}"
    );
    assert_eq!(
        canonical(&page.html(&HtmlOpts::default())),
        canonical(&body),
        "the marker and nothing else"
    );
    for block_ids in [false, true] {
        assert_eq!(
            page.markdown(&MarkdownOpts {
                block_ids,
                ..MarkdownOpts::default()
            }),
            format!("{MD_CUT}\n")
        );
    }
    assert_eq!(page.text(), TEXT_CUT);
}

#[test]
fn a_cut_inside_a_list_shows_in_the_list_where_the_read_stopped() {
    let item = |i: usize, text: String| {
        json!({"type": "listItem", "attrs": {"blockId": format!("item{i:06}")},
            "content": [text_para(format!("para{i:06}"), text)]})
    };
    let tail = text_para("tailpara01".into(), "tail end".into());
    let (y, f) = plant::page(&long_list("bulletList", "list000001", item, &[tail]));
    let shown = items_read(&y, &f, "list000001");
    assert!(
        shown > 100 && shown < 256,
        "the cut falls inside the list: {shown} items read"
    );
    let page = render(&y, &f, Some(&format!("item{shown:06}")));
    assert_eq!(
        page.damage
            .holders
            .get(&format!("item{shown:06}"))
            .map(String::as_str),
        Some("list000001")
    );
    let html = canonical(&page.html(&HtmlOpts::default()));
    assert_eq!(html.matches("os-cut").count(), 1);
    let last = html
        .rfind(&format!("item {} x", shown - 1))
        .unwrap_or_else(|| panic!("the last item read shows"));
    let rest = html.get(last..).unwrap_or_default();
    let closes = rest.ends_with(&format!("{CUT_DIV}</li></ul>{END}"));
    assert!(
        closes,
        "the marker closes the list in an item of its own: {}",
        tail_of(rest)
    );
    let md = page.markdown(&MarkdownOpts::default());
    assert!(
        md.ends_with(&format!("\n  {MD_CUT}\n")),
        "indented in its list item: {}",
        tail_of(&md)
    );
    let text = page.text();
    assert!(
        text.ends_with(&format!("\n{TEXT_CUT}")),
        "{}",
        tail_of(&text)
    );
    assert!(
        ![&html, &md, &text].iter().any(|s| s.contains("tail end")),
        "nothing past the cut"
    );
}

#[test]
fn a_cut_where_no_block_fits_ends_the_page_with_the_marker() {
    let item = |i: usize, text: String| {
        json!({"type": "decisionItem", "attrs": {"blockId": format!("dec{i:07}")},
            "content": [{"type": "text", "text": text}]})
    };
    let (y, f) = plant::page(&long_list("decisionList", "dlist00001", item, &[]));
    let shown = items_read(&y, &f, "dlist00001");
    assert!(
        shown > 100 && shown < 256,
        "the cut falls inside the list: {shown} items read"
    );
    let page = render(&y, &f, Some(&format!("dec{shown:07}")));
    let html = canonical(&page.html(&HtmlOpts::default()));
    assert!(
        html.ends_with(&format!("</ul>{CUT_DIV}{END}")),
        "after the list: {}",
        tail_of(&html)
    );
    let md = page.markdown(&MarkdownOpts::default());
    assert!(
        md.ends_with(&format!(":::\n\n{MD_CUT}\n")),
        "after the list: {}",
        tail_of(&md)
    );
}

#[test]
fn a_page_without_a_cut_has_no_marker() {
    let doc = json!({"type": "doc", "content": [text_para("onlypara01".into(), "short".into())]});
    let (y, f) = plant::page(&doc);
    let page = render(&y, &f, None);
    let all = [
        page.html(&HtmlOpts::default()),
        page.markdown(&MarkdownOpts::default()),
        page.text(),
    ];
    assert!(all.iter().all(|s| !s.contains("os-cut")), "{all:?}");
}
