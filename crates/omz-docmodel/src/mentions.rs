// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! A mention names its person by id (a bare uuid) and stores no address (`mention.email` is `stripOnWrite`). Every
//! write and derive runs `normalize_mentions`; read copies show current names (`name_mentions`).
use crate::model::{Doc, Mark, Node};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::hash::BuildHasher;
use std::mem;
use std::sync::OnceLock;

/// schema.json's pattern for `mention.id` (a bare lowercase uuid, as People serves person ids).
pub const PERSON_ID_PATTERN: &str =
    "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/// A bare person uuid outside the importer's placeholder range, the only `id` a mention keeps; anything else is no id.
pub(crate) fn is_person_id(s: &str) -> bool {
    static RE: OnceLock<Option<regex::Regex>> = OnceLock::new();
    let re = RE
        .get_or_init(|| regex::Regex::new(PERSON_ID_PATTERN).ok())
        .as_ref();
    re.is_some_and(|re| re.is_match(s)) && !super::confluence::is_placeholder(s)
}

/// The mention's person id, when it has one.
pub(crate) fn person_id(n: &Node) -> Option<&str> {
    n.attr_str("id").filter(|id| is_person_id(id))
}

/// The person id `n` names when it is a mention with one (never an importer placeholder), for every server reader.
pub fn mention_person_id(n: &Node) -> Option<&str> {
    (n.kind == "mention").then(|| person_id(n)).flatten()
}

/// A person's id as People serves it.
pub type PersonId = uuid::Uuid;

/// The people `doc` mentions by id, each once, in document order: whom the Docs notifiers tell.
pub fn mentions(doc: &Doc) -> Vec<PersonId> {
    let mut out: Vec<PersonId> = Vec::new();
    let mut stack = vec![doc.root()];
    while let Some(n) = stack.pop() {
        if let Some(id) = mention_person_id(n).and_then(|id| PersonId::parse_str(id).ok())
            && !out.contains(&id)
        {
            out.push(id);
        }
        stack.extend(n.content.iter().rev());
    }
    out
}

/// The server's lookup for `mention_addresses` (keys trimmed, lower case). `ids`: the one active visible holder.
/// `known`: addresses a visible (not set-aside) person row holds, active or not; never shown to a caller.
#[derive(Debug, Clone, Default)]
pub struct People {
    pub ids: HashMap<String, String>,
    pub known: HashSet<String>,
}

/// The addresses `normalize_mentions` asks about: id-less mentions' emails and `mailto:` link targets, trimmed and
/// lower case, each once, in document order (import placeholders are never addresses).
pub fn mention_addresses(doc: &Doc) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![doc.root()];
    while let Some(n) = stack.pop() {
        let mention = (n.kind == "mention" && person_id(n).is_none())
            .then(|| n.attr_str("email"))
            .flatten();
        let mailto = n.marks.iter().filter_map(mailto);
        for a in mention
            .map(address)
            .into_iter()
            .chain(mailto)
            .filter(|a| is_address(a))
        {
            if !out.contains(&a) {
                out.push(a);
            }
        }
        stack.extend(n.content.iter().rev());
    }
    out
}

/// The write and derive rule (API.md §8): ids stay, an id-less address `people.ids` maps is stamped, every email (and
/// a label spelling one) goes; a `mailto:` link to a person's address becomes plain text (no mention, nobody told).
pub fn normalize_mentions(doc: &Doc, people: &People) -> Option<Doc> {
    let mut root = doc.root().clone();
    normalize(&mut root, people).then_some(Doc(root))
}

/// Nulls every `stripOnWrite` attr in `n` and below, nothing else (the importer's resolve pass). True when any did.
pub(crate) fn strip_attrs(n: &mut Node) -> bool {
    let mut changed = strip_own(n);
    for c in &mut n.content {
        changed |= strip_attrs(c);
    }
    changed
}

fn normalize(n: &mut Node, people: &People) -> bool {
    let mut changed = n.kind == "mention" && mention(n, people);
    changed |= strip_own(n);
    if n.content
        .iter()
        .any(|c| c.marks.iter().any(|m| mailto(m).is_some()))
    {
        let (content, links) = mailto_runs(mem::take(&mut n.content), people);
        n.content = content;
        changed |= links;
    }
    for c in &mut n.content {
        changed |= normalize(c, people);
    }
    changed
}

/// Nulls every `stripOnWrite` attr holding a value (null is the stored default, as repair fills it).
fn strip_own(n: &mut Node) -> bool {
    let Some((_, spec)) = super::schema::schema().node(&n.kind) else {
        return false;
    };
    let mut changed = false;
    for a in spec.attrs.iter().filter(|a| a.strip_on_write) {
        if let Some(v) = n.attrs.get_mut(&a.name).filter(|v| !v.is_null()) {
            *v = Value::Null;
            changed = true;
        }
    }
    changed
}

/// A placeholder id goes; an id-less address one person holds stamps that id; a label holding the address goes.
fn mention(n: &mut Node, people: &People) -> bool {
    let mut changed = false;
    if n.attr_str("id")
        .is_some_and(super::confluence::is_placeholder)
    {
        n.attrs.insert("id".into(), Value::Null);
        changed = true;
    }
    let addr = n.attr_str("email").map(address);
    if person_id(n).is_none()
        && let Some(id) = addr.as_deref().and_then(|a| holder(people, a))
    {
        n.attrs.insert("id".into(), Value::String(id));
        changed = true;
    }
    if n.attr_str("label")
        .is_some_and(|l| spells(l, addr.as_deref()))
    {
        n.attrs.insert("label".into(), Value::Null);
        changed = true;
    }
    changed
}

/// Unlinks text whose `mailto:` names a person's address (`ids` or `known`): the writer wrote a link, not a mention,
/// so it tells nobody and no address stays; any other address (a shared mailbox) stays a link.
fn mailto_runs(content: Vec<Node>, people: &People) -> (Vec<Node>, bool) {
    let mut changed = false;
    let out = content
        .into_iter()
        .map(|c| {
            let person = c
                .marks
                .iter()
                .find_map(mailto)
                .is_some_and(|a| is_person_address(people, &a));
            changed |= person;
            if person { unlinked(c) } else { c }
        })
        .collect();
    (out, changed)
}

fn is_person_address(people: &People, a: &str) -> bool {
    is_address(a) && (people.ids.contains_key(a) || people.known.contains(a))
}

/// The person id `people` gives a real address, stored lower case.
fn holder(people: &People, addr: &str) -> Option<String> {
    let id = people
        .ids
        .get(addr)
        .filter(|_| is_address(addr))?
        .to_ascii_lowercase();
    is_person_id(&id).then_some(id)
}

fn unlinked(mut c: Node) -> Node {
    c.marks.retain(|m| m.kind != "link");
    c
}

/// The address a `mailto:` link mark targets (before any `?`), trimmed and lower case.
fn mailto(m: &Mark) -> Option<String> {
    let href = m
        .attrs
        .get("href")
        .and_then(Value::as_str)
        .filter(|_| m.kind == "link")?;
    let rest = href
        .get(..7)
        .filter(|p| p.eq_ignore_ascii_case("mailto:"))
        .and_then(|_| href.get(7..))?;
    Some(address(rest.split('?').next().unwrap_or_default()))
}

fn address(s: &str) -> String {
    s.trim().to_lowercase()
}

/// A real address: one `@` with something on each side, never an import placeholder.
fn is_address(a: &str) -> bool {
    let parts: Vec<&str> = a.split('@').collect();
    matches!(parts.as_slice(), [l, d] if !l.is_empty() && !d.is_empty())
        && !super::confluence::is_placeholder(a)
}

/// The label shows an address (any token holding one, with or without an email beside it) or is this mention's
/// address's local part as written (`ana`, not `Ana`).
fn spells(label: &str, addr: Option<&str>) -> bool {
    let local = addr
        .filter(|a| is_address(a))
        .and_then(|a| a.split('@').next());
    let tokens = label.split(|c: char| c.is_whitespace() || ",;<>()[]{}\"'`".contains(c));
    tokens
        .map(|t| t.trim_matches(|c: char| !c.is_alphanumeric()))
        .any(|t| t.contains('@'))
        || local.is_some_and(|p| label.trim().trim_start_matches('@') == p)
}

/// Sets `label` on every mention whose person id `names` maps to a non-empty name (cut to the label's `maxLength`),
/// for a read copy shown with current names; never written back. `Some` when any label changed.
pub fn name_mentions<S: BuildHasher>(doc: &Doc, names: &HashMap<String, String, S>) -> Option<Doc> {
    let max = label_max();
    each_mention(doc, |n| rename(n, names, max))
}

/// A copy of `doc` with `f` applied to every mention; `Some` when `f` changed any.
fn each_mention(doc: &Doc, mut f: impl FnMut(&mut Node) -> bool) -> Option<Doc> {
    let mut root = doc.root().clone();
    let mut changed = false;
    let mut stack = vec![&mut root];
    while let Some(n) = stack.pop() {
        changed |= n.kind == "mention" && f(n);
        stack.extend(n.content.iter_mut());
    }
    changed.then_some(Doc(root))
}

fn rename<S: BuildHasher>(n: &mut Node, names: &HashMap<String, String, S>, max: usize) -> bool {
    let name = person_id(n)
        .and_then(|id| names.get(id))
        .map(|s| fit(&s.replace('\0', ""), max));
    let Some(name) = name.filter(|s| !s.is_empty() && n.attr_str("label") != Some(s.as_str()))
    else {
        return false;
    };
    n.attrs.insert("label".to_string(), Value::String(name));
    true
}

/// `mention.label`'s `maxLength` (UTF-16 units).
fn label_max() -> usize {
    let spec = super::schema::schema()
        .node("mention")
        .and_then(|(_, m)| m.attr("label"));
    spec.and_then(|a| a.max_length).unwrap_or(200)
}

/// `s` cut at a char boundary to at most `max` UTF-16 units.
fn fit(s: &str, max: usize) -> String {
    let mut used = 0;
    s.chars()
        .take_while(|c| {
            used += c.len_utf16();
            used <= max
        })
        .collect()
}
