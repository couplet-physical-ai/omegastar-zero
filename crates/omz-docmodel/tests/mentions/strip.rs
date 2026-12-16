// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! STRIP (overseer ruling): no mention stores or shows an address. `normalize_mentions` is the one write and derive
//! rule and renderers drop `email` from old content.
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use super::ANA;
use omz_docmodel::{
    Doc, FRAGMENT, HtmlOpts, MarkdownOpts, Node, People, mention_addresses, normalize_mentions,
    refs, render_html, render_markdown, render_text, to_html, to_markdown, to_text, validate,
    write_y,
};
use serde_json::{Value, json};
use std::sync::OnceLock;
use yrs::{Doc as YDoc, Transact};

const BEA: &str = "0190a8f2-7c1d-7a3b-9c2e-0123456789cd";

/// `People` from `(address, id)` pairs and the addresses any person row holds.
pub fn people(ids: &[(&str, &str)], known: &[&str]) -> People {
    People {
        ids: ids
            .iter()
            .map(|(a, i)| (a.to_string(), i.to_string()))
            .collect(),
        known: known.iter().map(ToString::to_string).collect(),
    }
}

fn walk<'a>(n: &'a Node, out: &mut Vec<&'a Node>) {
    out.push(n);
    n.content.iter().for_each(|c| walk(c, out));
}

fn nodes(d: &Doc) -> Vec<&Node> {
    let mut out = Vec::new();
    walk(d.root(), &mut out);
    out
}

/// True when no node in `d` holds an `email` value (null is the stored default).
pub(crate) fn no_email_attr(d: &Doc) -> bool {
    nodes(d)
        .iter()
        .all(|n| n.attrs.get("email").is_none_or(Value::is_null))
}

/// An address (`x@y.z`) anywhere in `s`: what no mention may put into any output.
fn shows_address(s: &str) -> bool {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(r"[\w.+-]+@[\w-]+\.[\w.-]+").unwrap_or_else(|e| panic!("{e}"))
    });
    re.is_match(s)
}

fn doc(kids: Vec<Value>) -> Doc {
    let p = json!({"type": "paragraph", "attrs": {"blockId": "stripp0001"}, "content": kids});
    validate(json!({"type": "doc", "content": [p]})).unwrap_or_else(|e| panic!("{e}"))
}

fn m(id: Option<&str>, email: Option<&str>, label: Option<&str>) -> Value {
    json!({"type": "mention", "attrs": {"id": id, "email": email, "label": label}})
}

/// Old content: every mention shape carrying an address, labelled and not.
fn old_content() -> Doc {
    doc(vec![
        m(Some(ANA), Some("ana@x.io"), Some("Ana")),
        m(Some(ANA), Some("ana@x.io"), None),
        m(None, Some("bea@x.io"), Some("Bea")),
        m(None, Some("zed@x.io"), None),
    ])
}

fn every_output(d: &Doc) -> Vec<(&'static str, String)> {
    let y = YDoc::new();
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    write_y(&mut y.transact_mut(), &frag, d);
    let txn = y.transact();
    vec![
        ("html", to_html(d, &HtmlOpts::default())),
        ("markdown", to_markdown(d)),
        ("text", to_text(d)),
        (
            "render_html",
            render_html(&txn, &frag, &HtmlOpts::default()),
        ),
        (
            "render_markdown",
            render_markdown(&txn, &frag, &MarkdownOpts::default()),
        ),
        ("render_text", render_text(&txn, &frag)),
    ]
}

/// The checker the rows below rely on finds an address in every form a renderer could leak one.
#[test]
fn the_address_check_catches_a_leaked_address() {
    for leak in [
        "data-email=\"ana@x.io\"",
        "{email=ana@x.io}",
        "@zed@x.io",
        "<b>ana@x.io</b>",
        "@Ana@x.io",
    ] {
        assert!(shows_address(leak), "{leak}");
    }
    for clean in [
        "@Ana",
        ">@unknown user<",
        ":mention[Bea]{id=0190a8f2}",
        "a @ b",
        "@Ana@someone@Bea",
    ] {
        assert!(!shows_address(clean), "{clean}");
    }
}

/// Old content still holding emails renders no address in HTML, markdown or text, from a doc or from a room.
#[test]
fn old_content_with_emails_renders_no_address_anywhere() {
    for (how, out) in every_output(&old_content()) {
        assert!(
            !shows_address(&out) && !out.contains("zed") && !out.contains("email"),
            "{how}: {out}"
        );
    }
    assert_eq!(to_text(&old_content()), "@Ana@someone@Bea@unknown user");
}

/// A write keeps ids, stamps the one holder of an id-less address, stores no email and shows no address.
#[test]
fn a_write_stores_no_email_and_keeps_or_stamps_ids() {
    let stored = normalize_mentions(
        &old_content(),
        &people(&[("bea@x.io", BEA), ("ana@x.io", BEA)], &[]),
    );
    let stored = stored.unwrap_or_else(|| panic!("emails go"));
    assert!(no_email_attr(&stored), "{}", stored.to_json());
    let ids: Vec<Option<&str>> = stored.blocks()[0]
        .content
        .iter()
        .map(|n| n.attr_str("id"))
        .collect();
    assert_eq!(
        ids,
        [Some(ANA), Some(ANA), Some(BEA), None],
        "an id is never restamped"
    );
    let labels: Vec<Option<&str>> = stored.blocks()[0]
        .content
        .iter()
        .map(|n| n.attr_str("label"))
        .collect();
    assert_eq!(
        labels,
        [Some("Ana"), None, Some("Bea"), None],
        "an unresolved address keeps its label only"
    );
    assert!(
        validate(stored.to_json()).is_ok()
            && normalize_mentions(&stored, &People::default()).is_none()
    );
    for (how, out) in every_output(&stored) {
        assert!(!shows_address(&out), "{how}: {out}");
    }
    assert_eq!(refs(&stored).mention_emails, Vec::<String>::new());
}

/// A label that spells the dropped address (or is its local part as written) goes with it; a name stays.
#[test]
fn a_label_spelling_the_address_goes_with_it() {
    let cases = [
        ("ana@x.io", None),
        ("Ana <ana@x.io>", None),
        ("ana", None),
        ("@ana", None),
        ("Ana", Some("Ana")),
    ];
    for (label, want) in cases {
        let d = normalize_mentions(
            &doc(vec![m(None, Some("ana@x.io"), Some(label))]),
            &People::default(),
        );
        let d = d.unwrap_or_else(|| panic!("{label}: email goes"));
        assert_eq!(d.blocks()[0].content[0].attr_str("label"), want, "{label}");
    }
}

/// docs-qa F3: an address spelled in a label goes whatever the email field, at any token boundary (spaces, commas,
/// semicolons, `<>`, `()`, quotes); the id stays. Labels without an address stay.
#[test]
fn a_label_holding_an_address_goes_with_or_without_an_email() {
    let gone = [
        "a@x.io",
        "mail a@x.io",
        "a@x.io,b@y.io",
        "x;a@x.io",
        "Ana <a@x.io>",
        "Ana (a@x.io)",
        "\"a@x.io\"",
    ];
    for (label, id) in gone.iter().flat_map(|l| [(*l, None), (*l, Some(ANA))]) {
        let d = normalize_mentions(&doc(vec![m(id, None, Some(label))]), &People::default());
        let n = d.as_ref().map(|d| d.blocks()[0].content[0].clone());
        assert_eq!(
            n.as_ref().map(|n| (n.attr_str("id"), n.attr_str("label"))),
            Some((id, None)),
            "{label} {id:?}"
        );
    }
    for label in ["Ana", "@Ana", "Ana @ home", "R. Ruiz"] {
        let d = normalize_mentions(
            &doc(vec![m(Some(ANA), None, Some(label))]),
            &People::default(),
        );
        assert!(d.is_none(), "{label} stays");
    }
}

fn link(text: &str, href: &str, bold: bool) -> Value {
    let mut marks = vec![json!({"type": "link", "attrs": {"href": href}})];
    if bold {
        marks.insert(0, json!({"type": "bold"}));
    }
    json!({"type": "text", "text": text, "marks": marks})
}

fn txt(t: &str) -> Value {
    json!({"type": "text", "text": t})
}

/// ACC-F3: a `mailto:` to a person's address (the active holder or a known person in any other state) loses its link
/// and stays plain text, never a mention (a link tells nobody); any other address (a shared mailbox) stays a link.
#[test]
fn mailto_links_to_people_become_plain_text_and_others_stay_links() {
    let d = doc(vec![
        link("Ana ", "mailto:Ana@X.io", false),
        link("Ruiz", "mailto:ana@x.io", true),
        txt(", "),
        link("Old Bob", "mailto:bob@x.io", false),
        txt(", "),
        link("team", "mailto:team@x.io?subject=hi", false),
    ]);
    let ps = people(&[("ana@x.io", ANA)], &["ana@x.io", "bob@x.io"]);
    let out = normalize_mentions(&d, &ps).unwrap_or_else(|| panic!("changed"));
    let kids = &out.blocks()[0].content;
    let marks = |i: usize| {
        kids[i]
            .marks
            .iter()
            .map(|m| m.kind.as_str())
            .collect::<Vec<_>>()
    };
    assert!(
        kids.iter().all(|n| n.kind == "text"),
        "no mention: {}",
        out.to_json()
    );
    assert_eq!(to_text(&out), "Ana Ruiz, Old Bob, team");
    assert_eq!(
        [marks(0), marks(1), marks(3), marks(5)],
        [vec![], vec!["bold"], vec![], vec!["link"]]
    );
    assert!(
        !out.to_json().to_string().contains("ana@") && refs(&out).mentions.is_empty(),
        "{}",
        out.to_json()
    );
    assert!(validate(out.to_json()).is_ok() && normalize_mentions(&out, &ps).is_none());
}

/// The lookup list: id-less addresses and mailto targets, trimmed, lower case, once; never an id's address.
#[test]
fn mention_addresses_lists_what_a_write_looks_up_once() {
    let d = doc(vec![
        m(Some(ANA), Some("ana@x.io"), None),
        m(None, Some(" Bea@X.io "), None),
        m(None, Some("bea@x.io"), None),
        link("Cal", "mailto:CAL@x.io?cc=dan@x.io", false),
        link("nobody", "mailto:", false),
    ]);
    assert_eq!(mention_addresses(&d), ["bea@x.io", "cal@x.io"]);
}

/// An unresolved mention with nothing left (no id, label or email) stays a mention through markdown, HTML and Yjs.
#[test]
fn an_empty_unresolved_mention_survives_every_format() {
    let d = normalize_mentions(
        &doc(vec![m(None, Some("zed@x.io"), None)]),
        &People::default(),
    );
    let d = d.unwrap_or_else(|| panic!("the email goes"));
    let md = to_markdown(&d);
    assert!(md.contains(":mention[]"), "{md}");
    let html = to_html(&d, &HtmlOpts::default());
    for (how, back) in [
        ("markdown", omz_docmodel::from_markdown(&md)),
        ("html", omz_docmodel::from_html(&html)),
    ] {
        let kept = nodes(&back).iter().any(|n| n.kind == "mention");
        assert!(
            kept && to_text(&back) == "@unknown user",
            "{how}: {}",
            back.to_json()
        );
    }
}
