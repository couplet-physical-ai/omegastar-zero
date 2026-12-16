// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! What Confluence renders on the server, parsed before the walk and converted by the same walker (`Cx::in_dom`):
//! dynamic macro output from the page's `export_view` HTML, and HTML held in macro parameters (citations).
use super::RefKind;
use super::cx::{Cx, Fl, Item, atom};
use super::dom::{Dom, Kid};
use super::parse;
use crate::confluence::cx::Document;
use serde_json::{Value, json};
use std::collections::HashMap;

/// Dynamic macros whose output the view shows, the classes of that output's root, and whether a title heading
/// right before the root belongs to it (`contentbylabel` renders its `title` as a sibling `h3`).
const SNAPSHOTS: &[(&str, &[&str], bool)] = &[
    ("recently-updated", &["recently-updated"], false),
    ("blog-posts", &["blog-post-list", "blog-post"], false),
    ("contributors", &["plugin-contributors"], false),
    ("contentbylabel", &["content-by-label"], true),
    ("listlabels", &["list-labels", "labelsAlphaList"], false),
];

/// Macros whose parameter holds HTML that Confluence shows (the formatted reference of a citation).
const HTML_PARAMS: &[(&str, &str)] = &[
    ("doi-cite", "compiledCite"),
    ("single-cite-plain", "compiledCite"),
];

/// View elements and classes that are controls or hidden, never content (`button`, `aui-icon` text).
const CHROME_TAGS: &[&str] = &[
    "button", "form", "input", "select", "textarea", "fieldset", "svg", "script", "style",
];
const CHROME_CLASSES: &[&str] = &[
    "hidden",
    "aui-icon",
    "icon",
    "update-item-icon",
    "more-link-container",
    "waiting-image",
    "macro-blank-experience",
];

#[derive(Default)]
pub(super) struct Rendered {
    pub view: Dom,
    /// Storage macro element → the view elements (siblings, in order) that show its output.
    pub snapshots: HashMap<usize, Vec<usize>>,
    /// Storage macro element → its HTML parameter, parsed (the content hangs under element 0).
    pub html: HashMap<usize, Dom>,
}

impl Rendered {
    pub(super) fn build(storage: &Dom, view: Option<&str>) -> Rendered {
        let mut r = Rendered {
            html: html_params(storage),
            ..Rendered::default()
        };
        if let Some(v) = view.filter(|v| !v.trim().is_empty()) {
            r.view = parse::parse(parse::cap_input(v).0).dom;
            r.snapshots = match_snapshots(storage, &r.view);
        }
        r
    }
}

fn macro_name(d: &Dom, i: usize) -> Option<String> {
    let structured = matches!(d.name(i), "ac:structured-macro" | "ac:macro");
    structured.then(|| {
        d.attr(i, "ac:name")
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase()
    })
}

/// `export_view` keeps no macro name or id: the n-th storage macro of a kind is the n-th outermost view element
/// with one of its classes, and a kind whose counts differ is not matched at all (its macros stay unmapped).
fn match_snapshots(storage: &Dom, view: &Dom) -> HashMap<usize, Vec<usize>> {
    let mut out = HashMap::new();
    for (name, classes, titled) in SNAPSHOTS {
        let macros: Vec<usize> = (0..storage.els.len())
            .filter(|&i| macro_name(storage, i).as_deref() == Some(*name))
            .collect();
        let roots = roots(view, classes);
        if macros.is_empty() || macros.len() != roots.len() {
            continue;
        }
        for (m, (title, root)) in macros.into_iter().zip(roots) {
            let els = match title.filter(|_| *titled && has_title(storage, m)) {
                Some(t) => vec![t, root],
                None => vec![root],
            };
            out.insert(m, els);
        }
    }
    out
}

fn has_title(storage: &Dom, m: usize) -> bool {
    storage.child_els(m).any(|p| {
        storage.name(p) == "ac:parameter"
            && storage
                .attr(p, "ac:name")
                .is_some_and(|n| n.trim().eq_ignore_ascii_case("title"))
            && !storage.text(p).trim().is_empty()
    })
}

pub(super) fn has_class(d: &Dom, i: usize, wanted: &[&str]) -> bool {
    d.attr(i, "class")
        .is_some_and(|c| c.split_ascii_whitespace().any(|k| wanted.contains(&k)))
}

/// Outermost elements with one of `classes`, in document order, each with the heading right before it (if any).
fn roots(view: &Dom, classes: &[&str]) -> Vec<(Option<usize>, usize)> {
    let mut out = Vec::new();
    let mut stack = vec![0usize];
    while let Some(el) = stack.pop() {
        let mut heading = None;
        for kid in view.kids(el) {
            match kid {
                Kid::Text(t) if t.trim().is_empty() => {}
                Kid::Text(_) => heading = None,
                Kid::El(k) if has_class(view, *k, classes) => {
                    out.push((heading.take(), *k));
                }
                Kid::El(k) => {
                    stack.push(*k);
                    heading = is_heading(view.name(*k)).then_some(*k);
                }
            }
        }
    }
    out.sort_by_key(|(_, r)| *r);
    out
}

fn is_heading(name: &str) -> bool {
    matches!(name, "h1" | "h2" | "h3" | "h4" | "h5" | "h6")
}

/// A control or hidden element of the view: dropped with everything inside it.
pub(super) fn chrome(d: &Dom, i: usize) -> bool {
    CHROME_TAGS.contains(&d.name(i)) || has_class(d, i, CHROME_CLASSES)
}

fn html_params(storage: &Dom) -> HashMap<usize, Dom> {
    let mut out = HashMap::new();
    for i in 0..storage.els.len() {
        let Some(name) = macro_name(storage, i) else {
            continue;
        };
        let Some((_, param)) = HTML_PARAMS.iter().find(|(n, _)| *n == name) else {
            continue;
        };
        let value = storage.child_els(i).find(|&p| {
            storage.name(p) == "ac:parameter"
                && storage
                    .attr(p, "ac:name")
                    .is_some_and(|n| n.trim() == *param)
        });
        let Some(text) = value
            .map(|p| storage.text(p))
            .filter(|t| !t.trim().is_empty())
        else {
            continue;
        };
        out.insert(i, parse::parse(parse::cap_input(&text).0).dom);
    }
    out
}

/// A dynamic macro (`SNAPSHOTS`): a static copy of its output in the page view, else unmapped as before.
pub(super) fn snapshot(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let rendered = cx.rendered;
    let Some(els) = rendered.snapshots.get(&el) else {
        let name = super::macros::macro_name(cx, el);
        return super::macros::unknown(cx, el, fl, &name);
    };
    cx.in_dom(&rendered.view, Document::PageView, |cx| {
        els.iter().flat_map(|&v| cx.element(v, fl)).collect()
    })
}

/// `livesearch`: a search form; Docs search is in the sidebar, so the box is dropped.
pub(super) fn search_box(cx: &mut Cx<'_>, _el: usize, _fl: &Fl) -> Vec<Item> {
    cx.lossy(
        "search.box",
        "a search box was dropped (Docs search is in the sidebar)",
    );
    Vec::new()
}

/// View markup the storage walker reads differently: controls and empty-state prompts are dropped, a `div` is a
/// block, and a link to a person's profile is a mention.
pub(super) fn view_element(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Option<Vec<Item>> {
    let d = cx.dom;
    if chrome(d, el) {
        return Some(Vec::new());
    }
    match d.name(el) {
        "a" => person(cx, el, fl),
        "div" if !fl.inline => Some(cx.blocks_of(el, fl).into_iter().map(Item::Block).collect()),
        _ => None,
    }
}

fn person(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Option<Vec<Item>> {
    let d = cx.dom;
    let id = d
        .attr(el, "data-account-id")
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(String::from);
    let id = id.or_else(|| profile_id(d.attr(el, "href")?))?;
    let name = super::flow::collapse(&d.text(el)).trim().to_string();
    let kind = RefKind::User {
        account_id: Some(id),
        userkey: None,
        username: None,
    };
    let ph = cx.add_ref(kind, "mention", "id", Some(name));
    Some(vec![Item::Inline(atom(
        "mention",
        &[("id", json!(ph)), ("label", Value::Null)],
        fl,
    ))])
}

/// The account id of a profile URL (`/wiki/display/~<id>`, `/wiki/people/<id>`).
fn profile_id(href: &str) -> Option<String> {
    let path = href.split(['?', '#']).next()?.trim_end_matches('/');
    let tail = path
        .rsplit_once("/display/~")
        .or_else(|| path.rsplit_once("/people/"))
        .map(|(_, t)| t)?;
    let id = super::links::pct_decode(tail);
    (!id.is_empty() && !id.contains('/')).then_some(id)
}
