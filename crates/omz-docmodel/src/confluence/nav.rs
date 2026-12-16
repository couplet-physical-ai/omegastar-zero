// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Navigation and reuse macros: child pages, page trees, excerpts and includes, Jira, profiles, roadmaps.
use super::cx::{Cx, Fl, Item, Target, atom, cut16, node, para, text};
use super::links::{card_ok, link_mark, page_key, page_kind, pct_decode, safe_link, user_kind};
use super::macros::{body_el, param, param_el, params, unknown, unmapped};
use super::{PageKey, RefKind};
use crate::model::{Mark, Node};
use crate::urls;
use serde_json::{Value, json};
use std::fmt::Write as _;

const CHILDREN_NOTED: &[&str] = &[
    "sort",
    "reverse",
    "style",
    "excerpttype",
    "first",
    "excerpt",
];
const PAGE_ELEMENTS: &[&str] = &["ri:page", "ri:blog-post", "ri:content-entity"];

fn is_true(v: Option<String>) -> bool {
    v.is_some_and(|v| v.trim().eq_ignore_ascii_case("true"))
}

/// The page a parameter names (`@self`, `@parent`, … → None: the current page or a relative one).
fn page_param(cx: &Cx<'_>, el: usize, name: &str) -> Option<PageKey> {
    let p = param_el(cx, el, name)?;
    let r = cx.dom.find(p, &|n| PAGE_ELEMENTS.contains(&n))?;
    let key = page_key(cx, r);
    if key.title.as_deref().is_some_and(|t| t.starts_with('@')) {
        return None;
    }
    (key.title.is_some() || key.content_id.is_some()).then_some(key)
}

fn child_pages(cx: &mut Cx<'_>, depth: u64, page: Option<PageKey>) -> Item {
    let id = page.map_or(Value::Null, |k| {
        json!(cx.add_ref(page_kind(k, None, None), "childPages", "pageId", None))
    });
    Item::Block(node(
        "childPages",
        &[("pageId", id), ("depth", json!(depth))],
        Vec::new(),
    ))
}

/// `children` → `childPages` (depth kept, `all` = 5 levels; sorting and styles dropped with a note).
pub(super) fn children(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    let all = is_true(param(cx, el, "all")).then_some(5);
    let depth = param(cx, el, "depth")
        .and_then(|d| d.trim().parse::<u64>().ok())
        .or(all)
        .unwrap_or(1)
        .clamp(1, 5);
    if params(cx, el)
        .iter()
        .any(|(n, _)| CHILDREN_NOTED.contains(&n.to_ascii_lowercase().as_str()))
    {
        cx.lossy(
            "children.params",
            "child-page sorting and display options were dropped",
        );
    }
    let page = page_param(cx, el, "page");
    vec![child_pages(cx, depth, page)]
}

pub(super) fn pagetree(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    cx.lossy("pagetree", "a page tree became a child-page list");
    let root = page_param(cx, el, "root");
    vec![child_pages(cx, 5, root)]
}

/// `pagetreesearch`: Docs has its own sidebar search, so the box is dropped.
pub(super) fn search_box(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    unmapped(cx, el, "pagetreesearch");
    Vec::new()
}

/// `excerpt` / `multiexcerpt`: the body stays in place; its first block is recorded for includes.
pub(super) fn excerpt(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    if is_true(param(cx, el, "hidden")) {
        cx.lossy("excerpt.hidden", "a hidden excerpt is shown on the page");
    }
    let mut out = vec![Item::Target(Target::Excerpt(param(cx, el, "name")))];
    if let Some(b) = body_el(cx, el) {
        out.extend(cx.items(b, fl));
    }
    out
}

/// `excerpt-include`: `excerpt` = the excerpt name, None for the default excerpt.
pub(super) fn excerpt_include(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let name = param(cx, el, "name");
    include_with(cx, el, fl, &["", "page"], &Include::Excerpt(name))
}

pub(super) fn include(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    include_with(cx, el, fl, &["", "page"], &Include::WholePage)
}

pub(super) fn multi_include(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let name = param(cx, el, "name");
    include_with(cx, el, fl, &["page", ""], &Include::Excerpt(name))
}

/// What an include macro pulls in: the whole page, or an excerpt (None = the target's default one).
enum Include {
    WholePage,
    Excerpt(Option<String>),
}

fn include_with(cx: &mut Cx<'_>, el: usize, fl: &Fl, names: &[&str], what: &Include) -> Vec<Item> {
    let Some(key) = names.iter().find_map(|n| page_param(cx, el, n)) else {
        let name = super::macros::macro_name(cx, el);
        return unknown(cx, el, fl, &name);
    };
    let shown = key.title.clone();
    let mut kind = match what {
        Include::WholePage => page_kind(key, None, None),
        Include::Excerpt(name) => page_kind(key, None, name.clone()),
    };
    if let (RefKind::Page { whole_page, .. }, Include::WholePage) = (&mut kind, what) {
        *whole_page = true;
    }
    let ph = cx.add_ref(kind, "include", "pageId", shown);
    vec![Item::Block(node(
        "include",
        &[("pageId", json!(ph)), ("targetBlockId", Value::Null)],
        Vec::new(),
    ))]
}

/// The Jira site: the Confluence site root (same Atlassian host), http(s) only.
fn jira_base(cx: &Cx<'_>) -> Option<String> {
    let b = cx.ctx.site_base.trim().trim_end_matches('/');
    let b = b.strip_suffix("/wiki").unwrap_or(b);
    matches!(urls::scheme(b).as_deref(), Some("http" | "https")).then(|| b.to_string())
}

fn is_issue_key(k: &str) -> bool {
    let Some((project, num)) = k.rsplit_once('-') else {
        return false;
    };
    let project_ok = project.starts_with(|c: char| c.is_ascii_alphabetic())
        && project
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_');
    project_ok && !num.is_empty() && num.chars().all(|c| c.is_ascii_digit())
}

/// `jira`: one issue → link (inline) or link card (block); a JQL table/count → search link + lossy.
pub(super) fn jira(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let base = jira_base(cx);
    if let Some(key) = param(cx, el, "key").filter(|k| is_issue_key(k.trim())) {
        let url = base.map(|b| format!("{b}/browse/{}", key.trim()));
        return issue_link(fl, url, key.trim());
    }
    let Some(jql) = param(cx, el, "jqlQuery").or_else(|| param(cx, el, "jql")) else {
        return unknown(cx, el, fl, "jira");
    };
    let (name, what) = if is_true(param(cx, el, "count")) {
        ("jira.count", "count")
    } else {
        ("jira.table", "table")
    };
    cx.lossy(
        name,
        &format!("a Jira issue {what} became a link to the search"),
    );
    let url = base.map(|b| format!("{b}/issues/?jql={}", pct_encode(&jql)));
    issue_link(fl, url, &cut16(&jql, 200))
}

fn issue_link(fl: &Fl, url: Option<String>, label: &str) -> Vec<Item> {
    match url.filter(|u| safe_link(u)) {
        Some(u) if !fl.inline && card_ok(&u) => vec![Item::Block(node(
            "linkCard",
            &[("url", json!(u))],
            Vec::new(),
        ))],
        Some(u) => vec![text(label, &fl.with_mark(link_mark(&u)))],
        None => vec![text(label, fl)],
    }
}

fn pct_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(b));
        } else {
            write!(out, "%{b:02X}").unwrap_or_default();
        }
    }
    out
}

/// `profile` → a mention of its user (the profile card itself is not migrated).
pub(super) fn profile(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let user = param_el(cx, el, "user").and_then(|p| cx.dom.find(p, &|n| n == "ri:user"));
    let Some(u) = user else {
        return unknown(cx, el, fl, "profile");
    };
    cx.lossy("profile", "a profile card became a mention");
    let ph = cx.add_ref(user_kind(cx, u), "mention", "id", None);
    let m = atom("mention", &[("id", json!(ph)), ("label", Value::Null)], fl);
    if fl.inline {
        vec![Item::Inline(m)]
    } else {
        vec![Item::Block(para(vec![m]))]
    }
}

/// `attachments`: the page's files show in the Info rail, so the list is not repeated in the body.
pub(super) fn attachments(cx: &mut Cx<'_>, _el: usize, _fl: &Fl) -> Vec<Item> {
    cx.lossy(
        "attachments",
        "the attachments list was dropped (files show in the page's Info rail)",
    );
    Vec::new()
}

/// `roadmap`: decodes the planner JSON into a fallback line and a static list of lanes and bars.
pub(super) fn roadmap(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    cx.lossy(
        "roadmap",
        "a roadmap became a static list of its lanes and bars",
    );
    let src = param(cx, el, "source")
        .map(|s| pct_decode(&s))
        .and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let src = src.unwrap_or(Value::Null);
    let mut head = vec![Node::text(
        "[roadmap macro \u{2014} not migrated]",
        Vec::new(),
    )];
    if let Some(t) = src
        .get("title")
        .and_then(Value::as_str)
        .filter(|t| !t.trim().is_empty())
    {
        head.push(Node::text(" ", Vec::new()));
        head.push(Node::text(
            &format!("title={}", cut16(t, 200)),
            vec![Mark::new("code")],
        ));
    }
    let mut out = vec![Item::Block(para(head))];
    let lanes: Vec<Node> = lanes(&src)
        .into_iter()
        .map(|l| {
            node(
                "listItem",
                &[],
                vec![para(vec![Node::text(&l, Vec::new())])],
            )
        })
        .collect();
    if !lanes.is_empty() {
        out.push(Item::Block(node("bulletList", &[], lanes)));
    }
    out
}

fn lanes(src: &Value) -> Vec<String> {
    let list = src
        .get("lanes")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    list.iter().take(200).filter_map(lane_line).collect()
}

fn lane_line(lane: &Value) -> Option<String> {
    let title = lane
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let bars: Vec<String> = lane
        .get("bars")
        .and_then(Value::as_array)
        .map_or_default(|b| b.iter().take(200).filter_map(bar_text).collect());
    let joined = match (title.is_empty(), bars.is_empty()) {
        (true, true) => return None,
        (_, true) => title.to_string(),
        _ => format!("{title}: {}", bars.join(", ")),
    };
    Some(cut16(&joined, 2000))
}

fn bar_text(bar: &Value) -> Option<String> {
    let title = bar
        .get("title")
        .and_then(Value::as_str)
        .filter(|t| !t.trim().is_empty())?;
    match bar.get("startDate").and_then(Value::as_str) {
        Some(d) => Some(format!("{title} ({d})")),
        None => Some(title.to_string()),
    }
}

/// Confluence content kinds a `native-embed:<kind>` shows inline, by the URL path segment before their id.
const EMBEDDED: &[&str] = &["whiteboard", "database", "embed"];

/// `native-embed:whiteboard` / `:database`: a link to that content (imported as its own page) instead of the
/// embedded board; a URL that names no such content leaves the macro unmapped.
pub(super) fn native_embed(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let url = param(cx, el, "url").unwrap_or_default();
    let Some(key) = embedded_content(cx, &url) else {
        let name = super::macros::macro_name(cx, el);
        return unknown(cx, el, fl, &name);
    };
    cx.lossy(
        "native-embed",
        "an embedded whiteboard or database became a link to it",
    );
    let ph = cx.add_ref(page_kind(key, None, None), "pageLink", "pageId", None);
    vec![Item::Inline(atom(
        "pageLink",
        &[("pageId", json!(ph)), ("targetBlockId", Value::Null)],
        fl,
    ))]
}

/// `/wiki/spaces/<KEY>/<kind>/<id>` on the source site → the content's key (other spaces kept).
fn embedded_content(cx: &Cx<'_>, url: &str) -> Option<PageKey> {
    let abs = super::links::wiki_url(url.trim(), &cx.ctx.site_base)?;
    let path = abs
        .split_once("/wiki/spaces/")?
        .1
        .split(['?', '#'])
        .next()?;
    let segs: Vec<&str> = path.split('/').collect();
    let (space, kind, id) = (segs.first()?, segs.get(1)?, segs.get(2)?);
    if !EMBEDDED.contains(kind) || id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let space = Some(pct_decode(space)).filter(|s| *s != cx.ctx.space_key);
    Some(PageKey {
        content_id: Some((*id).to_string()),
        space_key: space,
        title: None,
        posting_day: None,
    })
}
