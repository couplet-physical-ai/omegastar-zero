// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Property: arbitrary JSON in every attr of every node and mark of the every-node fixture, repaired, renders only
//! the `style` values and `class` tokens the HTML writer builds from its own tables.
use super::rows::fixture;
use omz_docmodel::{HtmlOpts, Node, doc_schema, repair, to_html, validate};
use proptest::prelude::*;
use regex::Regex;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::sync::OnceLock;

/// Every style value the writer can produce (`src/html/write/{blocks,code,embed,image,table,views}.rs`).
const STYLES: &[&str] = &[
    r"text-align:(left|center|right|justify)",
    r"flex:\d+(\.\d+)? 1 0%",
    r"--os-ln:\d+",
    r"(min-)?width:\d+px",
    r"height:\d+px",
    r"padding-bottom:\d+\.\d{3}%",
    r"aspect-ratio:\d+ / \d+",
    r"padding-left:\d+px",
    r"display:none",
];

fn re(p: &str) -> Regex {
    Regex::new(p).unwrap_or_else(|e| panic!("{p}: {e}"))
}

fn style_ok(v: &str) -> bool {
    static ALL: OnceLock<Regex> = OnceLock::new();
    ALL.get_or_init(|| re(&format!("^({})$", STYLES.join("|"))))
        .is_match(v)
}

/// Class tokens in the writer's string literals (`os-*`, `is-*`, `has-*`, the two editor names), read from its source.
fn literal_tokens() -> &'static BTreeSet<String> {
    static SET: OnceLock<BTreeSet<String>> = OnceLock::new();
    SET.get_or_init(|| {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/src/html/write");
        let files = fs::read_dir(dir).unwrap_or_else(|e| panic!("{dir}: {e}"));
        let src: String = files.filter_map(Result::ok).filter_map(|f| fs::read_to_string(f.path()).ok()).collect();
        let token = re(r"\b(os-[a-z0-9-]*[a-z0-9]|is-[a-z]+|has-[a-z]+|tableWrapper|ProseMirror-trailingBreak)\b");
        let literal = re(r#""((?:[^"\\]|\\.)*)""#);
        let lits = literal.captures_iter(&src).filter_map(|c| c.get(1).map(|m| m.as_str().to_string()));
        lits.flat_map(|l| token.find_iter(&l).map(|m| m.as_str().to_string()).collect::<Vec<_>>()).collect()
    })
}

fn class_ok(token: &str) -> bool {
    static FIXED: OnceLock<Regex> = OnceLock::new();
    let fixed =
        FIXED.get_or_init(|| re(r"^(os-doc--(narrow|wide|full)|language-[A-Za-z0-9_+#.-]{1,32})$"));
    let node = token
        .strip_prefix("node-")
        .is_some_and(|k| doc_schema().node(k).is_some());
    node || fixed.is_match(token) || literal_tokens().contains(token)
}

/// Every `style` value and `class` token in `html` that the writer cannot produce.
pub(crate) fn strays(html: &str) -> Vec<String> {
    static ATTR: OnceLock<Regex> = OnceLock::new();
    let attr = ATTR.get_or_init(|| re(r#"\s(style|class)="([^"]*)""#));
    let mut out = Vec::new();
    for c in attr.captures_iter(html) {
        let (name, value) = (&c[1], &c[2]);
        if name == "style" && !style_ok(value) {
            out.push(format!("style=\"{value}\""));
        }
        out.extend(
            value
                .split(' ')
                .filter(|t| name == "class" && !class_ok(t))
                .map(|t| format!("class {t}")),
        );
    }
    out
}

/// Hostile and odd values: CSS, markup, lookup keys, numbers of every size, wrong types.
fn hostile() -> impl Strategy<Value = Value> {
    let words = [
        "left;position:fixed",
        "url(javascript:alert(1))",
        "\" onload=\"alert(1)",
        "red;}x{",
        "calc(100% - 1px)",
        "__proto__",
        "constructor",
        "expression(alert(1))",
        "50%",
        "rust",
        "center",
        "info",
        "a\u{0}b",
        "",
    ];
    let scalar = prop_oneof![
        prop::sample::select(words.to_vec()).prop_map(Value::from),
        "[ -~]{0,24}".prop_map(Value::from),
        any::<i64>().prop_map(Value::from),
        (-1e6f64..1e6).prop_map(Value::from),
        prop::sample::select(vec![
            json!(0),
            json!(1),
            json!(-1),
            json!(1e300),
            json!(u64::MAX),
            json!(2.5)
        ]),
        any::<bool>().prop_map(Value::from),
        Just(Value::Null),
    ];
    scalar.prop_recursive(2, 8, 4, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..4).prop_map(Value::Array),
            inner.prop_map(|v| json!({"x": v}))
        ]
    })
}

/// The attr slots of the fixture in depth-first order: (node or mark name, attr name) per node and mark.
fn slots(v: &Value, out: &mut Vec<String>) {
    let s = doc_schema();
    let names =
        |attrs: &[omz_docmodel::AttrSpec]| attrs.iter().map(|a| a.name.clone()).collect::<Vec<_>>();
    out.extend(
        s.node(v["type"].as_str().unwrap_or(""))
            .map_or_default(|(_, n)| names(&n.attrs)),
    );
    for m in v["marks"].as_array().into_iter().flatten() {
        out.extend(
            s.mark(m["type"].as_str().unwrap_or(""))
                .map_or_default(|(_, spec)| names(&spec.attrs)),
        );
    }
    v["content"]
        .as_array()
        .into_iter()
        .flatten()
        .for_each(|c| slots(c, out));
}

/// Sets the planted values (in `slots` order; `None` keeps the fixture's) on the nodes and marks of `v`.
fn plant(v: &mut Value, values: &mut impl Iterator<Item = (String, Option<Value>)>) {
    let s = doc_schema();
    let n = s
        .node(v["type"].as_str().unwrap_or(""))
        .map_or(0, |(_, n)| n.attrs.len());
    set(v, values.take(n).collect());
    for m in v["marks"].as_array_mut().into_iter().flatten() {
        let n = s
            .mark(m["type"].as_str().unwrap_or(""))
            .map_or(0, |(_, spec)| spec.attrs.len());
        set(m, values.take(n).collect());
    }
    v["content"]
        .as_array_mut()
        .into_iter()
        .flatten()
        .for_each(|c| plant(c, values));
}

fn set(v: &mut Value, values: Vec<(String, Option<Value>)>) {
    for (name, value) in values.into_iter().filter_map(|(k, v)| v.map(|v| (k, v))) {
        v["attrs"][name] = value;
    }
}

fn cases() -> u32 {
    env::var("DOCMODEL_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(256)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), failure_persistence: None, ..ProptestConfig::default() })]

    #[test]
    fn hostile_attrs_never_reach_style_or_class(
        picks in prop::collection::vec(prop::option::weighted(0.6, hostile()), {
            let mut s = Vec::new();
            slots(fixture(), &mut s);
            s.len()
        })
    ) {
        let mut names = Vec::new();
        slots(fixture(), &mut names);
        let mut doc = fixture().clone();
        plant(&mut doc, &mut names.into_iter().zip(picks));
        let repaired = repair(serde_json::from_value::<Node>(doc).unwrap_or_default());
        prop_assert!(validate(repaired.to_json()).is_ok_and(|v| v == repaired), "repair left an invalid doc");
        for opts in [HtmlOpts::default(), HtmlOpts { anchors: true, standalone: true, ..HtmlOpts::default() }] {
            let html = to_html(&repaired, &opts);
            let bad = strays(&html);
            prop_assert!(bad.is_empty(), "{bad:?}");
            prop_assert!(!html.contains('\u{0}'), "U+0000 in the HTML");
        }
    }
}

#[test]
fn the_writer_vocabulary_is_closed() {
    assert!(
        literal_tokens().contains("os-code") && literal_tokens().contains("is-wrap"),
        "{:?}",
        literal_tokens()
    );
    assert!(
        !class_ok("evil")
            && !class_ok("language-a\"b")
            && class_ok("node-paragraph")
            && !class_ok("node-x")
    );
    assert!(
        !style_ok("text-align:left;position:fixed") && !style_ok("width:1px;background:url(x)")
    );
    let probe = r#"<p style="text-align:center"><b class="os-panel x"></b><i style="position:fixed"></i></p>"#;
    assert_eq!(strays(probe), ["class x", "style=\"position:fixed\""]);
}
