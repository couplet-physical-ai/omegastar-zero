// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The four mention shapes read the same from JSON, markdown, HTML, Yjs and a Confluence import (label only is an
//! unresolved mention); an address is inert input: no renderer shows it and the import never keeps one (STRIP).
#![expect(
    clippy::unnecessary_wraps,
    reason = "generators share one signature for the strategy table"
)]
use super::{ANA, room_of};
use omz_docmodel::{
    ConfluenceCtx, Doc, HtmlOpts, MarkdownOpts, Node, Resolution, from_confluence_storage,
    from_html, from_markdown, read_full, refs, render_html, render_markdown, render_text,
    resolve_refs, to_html, to_markdown, to_text, validate, write_y,
};
use serde_json::{Map, Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use yrs::{Doc as YDoc, Transact};

const AT: &str = "ana@x.io";

/// `(name, id, email)`: id and address, id only (the normal form), address only, neither.
const SHAPES: [(&str, Option<&str>, Option<&str>); 4] = [
    ("id and email", Some(ANA), Some(AT)),
    ("id only", Some(ANA), None),
    ("email only", None, Some(AT)),
    ("neither", None, None),
];

/// What a read keeps: `Some((refs.mentions, refs.mention_emails))` while the mention is kept, `None` when it is not.
type Kept = Option<(Vec<String>, Vec<String>)>;

fn expected(id: Option<&str>, email: Option<&str>) -> Kept {
    match (id, email) {
        (Some(id), _) => Some((vec![id.to_string()], Vec::new())),
        (None, Some(e)) => Some((Vec::new(), vec![e.to_string()])),
        (None, None) => Some((Vec::new(), Vec::new())),
    }
}

/// A resolved import never keeps an address (`resolve_refs` drops every `stripOnWrite` attr).
fn expected_in(format: &str, id: Option<&str>, email: Option<&str>) -> Kept {
    expected(id, email.filter(|_| format != "confluence"))
}

fn find_mention(n: &Node) -> Option<&Node> {
    if n.kind == "mention" {
        return Some(n);
    }
    n.content.iter().find_map(find_mention)
}

/// The doc's one mention as refs; with none, its label stays as text and nothing is a ref.
fn kept(d: &Doc, how: &str) -> Kept {
    let r = refs(d);
    if find_mention(d.root()).is_some() {
        return Some((r.mentions, r.mention_emails));
    }
    assert!(
        r.mentions.is_empty() && r.mention_emails.is_empty(),
        "{how}: {r:?}"
    );
    assert!(
        to_text(d).contains("Ana"),
        "{how}: the label stays as text: {:?}",
        to_text(d)
    );
    None
}

fn attrs_json(id: Option<&str>, email: Option<&str>) -> Value {
    json!({"id": id, "email": email, "label": "Ana"})
}

fn from_json(id: Option<&str>, email: Option<&str>) -> Kept {
    let m = json!({"type": "mention", "attrs": attrs_json(id, email)});
    let p = json!({"type": "paragraph", "attrs": {"blockId": "mentionp03"}, "content": [{"type": "text", "text": "hi "}, m]});
    let d = validate(json!({"type": "doc", "content": [p]}))
        .unwrap_or_else(|e| panic!("every shape is valid: {e}"));
    kept(&d, "json")
}

fn from_md(id: Option<&str>, email: Option<&str>) -> Kept {
    let parts: Vec<String> = [("id", id), ("email", email)]
        .iter()
        .filter_map(|(k, v)| v.map(|v| format!("{k}={v}")))
        .collect();
    let attrs = if parts.is_empty() {
        String::new()
    } else {
        format!("{{{}}}", parts.join(" "))
    };
    kept(
        &from_markdown(&format!("hi :mention[Ana]{attrs} there\n")),
        "markdown",
    )
}

fn from_span(id: Option<&str>, email: Option<&str>) -> Kept {
    let data: String = [("id", id), ("email", email)]
        .iter()
        .filter_map(|(k, v)| v.map(|v| format!(" data-{k}=\"{v}\"")))
        .collect();
    kept(
        &from_html(&format!(
            "<p>hi <span class=\"os-mention\"{data}>@Ana</span> there</p>"
        )),
        "html",
    )
}

/// The Yjs read: a kept mention is no damage; one without either reads as `@Ana`, lossy (as stored).
fn from_room(id: Option<&str>, email: Option<&str>) -> Kept {
    let attrs: Vec<(&str, &str)> = [("id", id), ("email", email), ("label", Some("Ana"))]
        .into_iter()
        .filter_map(|(k, v)| v.map(|v| (k, v)))
        .collect();
    let (y, frag) = room_of(&attrs);
    let read = read_full(&y.transact(), &frag);
    let out = kept(&read.doc, "yjs");
    if out.is_some() {
        assert!(read.damage.is_empty(), "{:?}", read.damage);
    } else {
        assert_eq!(to_text(&read.doc), "hi @Ana there");
        assert!(
            read.damage.lossy.contains_key("mentionp02"),
            "{:?}",
            read.damage
        );
    }
    out
}

/// A Confluence user mention resolved to the shape; neither is a refused resolution, never a kept placeholder.
fn from_confluence(id: Option<&str>, email: Option<&str>) -> Kept {
    let body = "<p>hi <ac:link><ri:user ri:account-id=\"557058:abc\"/></ac:link> there</p>";
    let imp = from_confluence_storage(body, &ConfluenceCtx::default());
    let set = attrs_json(id, email)
        .as_object()
        .cloned()
        .unwrap_or_default();
    let d = resolve_refs(&imp.doc, &imp.refs, |_| Resolution::Set(set.clone()))
        .unwrap_or_else(|e| panic!("{e}"));
    assert!(super::strip::no_email_attr(&d), "{}", d.to_json());
    kept(&d, "confluence")
}

type Reader = fn(Option<&str>, Option<&str>) -> Kept;

const FORMATS: [(&str, Reader); 5] = [
    ("json", from_json),
    ("markdown", from_md),
    ("html", from_span),
    ("yjs", from_room),
    ("confluence", from_confluence),
];

/// What every format keeps of one shape, by format name.
pub(crate) fn read_every_format(
    id: Option<&str>,
    email: Option<&str>,
) -> Vec<(&'static str, Kept)> {
    FORMATS
        .iter()
        .map(|(format, read)| (*format, read(id, email)))
        .collect()
}

#[test]
fn the_four_mention_shapes_read_the_same_in_every_format() {
    for (shape, id, email) in SHAPES {
        for (format, read) in FORMATS {
            assert_eq!(
                read(id, email),
                expected_in(format, id, email),
                "{shape} from {format}"
            );
        }
    }
}

fn inert_doc(label: Option<&str>) -> Doc {
    let m = json!({"type": "mention", "attrs": {"id": ANA, "email": "bea@x.io", "label": label}});
    let p = json!({"type": "paragraph", "attrs": {"blockId": "mentionp02"}, "content": [{"type": "text", "text": "hi "}, m]});
    validate(json!({"type": "doc", "content": [p]})).unwrap_or_else(|e| panic!("{e}"))
}

/// The mention's `(id, email)` as stored.
fn stored(d: &Doc) -> (Option<String>, Option<String>) {
    let m = find_mention(d.root()).unwrap_or_else(|| panic!("no mention: {}", d.to_json()));
    (
        m.attr_str("id").map(String::from),
        m.attr_str("email").map(String::from),
    )
}

/// No output shows Bea's address: `to_text`, `to_html` and markdown show the label, else "someone".
fn assert_shows(d: &Doc, name: &str, how: &str) {
    let (text, html, md) = (to_text(d), to_html(d, &HtmlOpts::default()), to_markdown(d));
    assert!(
        text.contains(&format!("@{name}")) && !text.contains("bea"),
        "{how} text: {text}"
    );
    assert!(
        html.contains(&format!(">@{name}<")) && !html.contains("bea"),
        "{how} html: {html}"
    );
    assert!(
        !md.contains("email") && !md.contains("bea"),
        "{how} markdown: {md}"
    );
}

/// Ana's id with Bea's address (old content): Ana is the person; reads keep the address as stored (JSON, Yjs), no
/// renderer writes it (markdown, HTML), and it never names, links or shows.
#[test]
fn an_address_beside_an_id_is_inert_in_every_format() {
    for (label, name) in [(None, "someone"), (Some("Ana"), "Ana")] {
        let d = inert_doc(label);
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(omz_docmodel::FRAGMENT);
        write_y(&mut y.transact_mut(), &frag, &d);
        let read = read_full(&y.transact(), &frag);
        assert!(read.damage.is_empty(), "{:?}", read.damage);
        let html = to_html(&d, &HtmlOpts::default());
        let all = [
            ("json", d.clone()),
            ("markdown", from_markdown(&to_markdown(&d))),
            ("html", from_html(&html)),
            ("yjs", read.doc),
        ];
        for (how, again) in all {
            let r = refs(&again);
            assert_eq!(
                (r.mentions, r.mention_emails),
                (vec![ANA.to_string()], vec![]),
                "{how}"
            );
            let kept = matches!(how, "json" | "yjs").then(|| "bea@x.io".to_string());
            assert_eq!(stored(&again), (Some(ANA.into()), kept), "{how}");
            assert_shows(&again, name, how);
        }
        let txn = y.transact();
        assert!(render_text(&txn, &frag).contains(&format!("@{name}")));
        assert!(!render_html(&txn, &frag, &HtmlOpts::default()).contains("bea"));
        assert!(!render_markdown(&txn, &frag, &MarkdownOpts::default()).contains("bea"));
        assert!(!render_text(&txn, &frag).contains("bea"));
    }
}

/// An id-less mention without a label shows "unknown user", never its address or the address's local part.
#[test]
fn an_id_less_mention_never_shows_its_address() {
    let m = json!({"type": "mention", "attrs": {"email": "bea@x.io"}});
    let d = validate(json!({"type": "doc", "content": [{"type": "paragraph", "content": [m]}]}))
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(to_text(&d), "@unknown user");
    let html = to_html(&d, &HtmlOpts::default());
    assert!(
        html.contains(">@unknown user<") && !html.contains("bea"),
        "{html}"
    );
    assert!(!to_markdown(&d).contains("bea"), "{}", to_markdown(&d));
}

fn rust_files(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in fs::read_dir(&d)
            .unwrap_or_else(|e| panic!("{}: {e}", d.display()))
            .flatten()
        {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().is_some_and(|x| x == "rs") {
                out.push(p);
            }
        }
    }
    out
}

/// Every required-attr check goes through `NodeSpec::missing_required` (or `MarkSpec`'s, or `has_required`): only
/// schema.rs reads the `required` and `required_without` flags.
#[test]
fn only_schema_rs_reads_the_required_flags() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let flag =
        regex::Regex::new(r"\.required\b|required_without").unwrap_or_else(|e| panic!("{e}"));
    let files = rust_files(&src);
    let read = |p: &Path| fs::read_to_string(p).unwrap_or_else(|e| panic!("{}: {e}", p.display()));
    let schema = src.join("schema.rs");
    assert!(
        flag.is_match(&read(&schema)),
        "the scan finds the flags where they are read"
    );
    let hits: Vec<String> = files
        .iter()
        .filter(|p| **p != schema)
        .flat_map(|p| {
            read(p)
                .lines()
                .filter(|l| flag.is_match(l))
                .map(|l| format!("{}: {l}", p.display()))
                .collect::<Vec<_>>()
        })
        .collect();
    assert!(
        hits.is_empty(),
        "call NodeSpec::missing_required / has_required instead:\n{}",
        hits.join("\n")
    );
    let calls =
        |p: &Path| read(p).contains("missing_required(") || read(p).contains("has_required()");
    let sites = [
        "validate.rs",
        "repair.rs",
        "yjs/damage.rs",
        "yjs/held.rs",
        "repair/fill.rs",
        "ops/tree.rs",
    ];
    let more = [
        "html/read/own.rs",
        "markdown/read/nodes.rs",
        "confluence/resolve.rs",
    ];
    for site in sites.iter().chain(&more) {
        assert!(calls(&src.join(site)), "{site} asks missing_required");
    }
}

/// No attr is `requiredWithout` another (label-only mentions are valid); `stripOnWrite` sits on `mention.email` only.
#[test]
fn no_attr_is_required_without_another_and_only_mention_email_strips() {
    let s = omz_docmodel::doc_schema();
    let nodes = s
        .nodes
        .iter()
        .flat_map(|n| n.attrs.iter().map(move |a| (n.name.as_str(), a)));
    let marks = s
        .marks
        .iter()
        .flat_map(|m| m.attrs.iter().map(move |a| (m.name.as_str(), a)));
    let pairs: Vec<(&str, &str, &str)> = nodes
        .chain(marks)
        .filter_map(|(o, a)| {
            a.required_without
                .as_deref()
                .map(|w| (o, a.name.as_str(), w))
        })
        .collect();
    assert!(pairs.is_empty(), "{pairs:?}");
    let nodes = s
        .nodes
        .iter()
        .flat_map(|n| n.attrs.iter().map(move |a| (n.name.as_str(), a)));
    let strips: Vec<(&str, &str)> = nodes
        .filter(|(_, a)| a.strip_on_write)
        .map(|(o, a)| (o, a.name.as_str()))
        .collect();
    assert_eq!(strips, [("mention", "email")]);
    let (_, m) = s.node("mention").unwrap_or_else(|| panic!("mention"));
    assert!(
        m.missing_required(&Map::<String, Value>::new()).is_none(),
        "label only is valid"
    );
}
