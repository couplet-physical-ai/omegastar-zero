// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! An edited textblock keeps its stored inline nodes outside the one window where the agent's read differs from
//! the page read back (canon), when the canon holds the stored text and atoms in order (marks may differ).
use crate::model::{Mark, Node};
use std::str;

/// One character with its marks, or one inline atom.
#[derive(Clone, Copy)]
enum Unit<'a> {
    Char(char, &'a [Mark]),
    Atom(&'a Node),
}

/// The units of one inline node, from either end.
#[derive(Clone)]
enum Units<'a> {
    Text(str::Chars<'a>, &'a [Mark]),
    Atom(Option<&'a Node>),
}

impl<'a> Iterator for Units<'a> {
    type Item = Unit<'a>;

    fn next(&mut self) -> Option<Unit<'a>> {
        match self {
            Units::Text(c, m) => c.next().map(|ch| Unit::Char(ch, m)),
            Units::Atom(a) => a.take().map(Unit::Atom),
        }
    }
}

impl DoubleEndedIterator for Units<'_> {
    fn next_back(&mut self) -> Option<Self::Item> {
        match self {
            Units::Text(c, m) => c.next_back().map(|ch| Unit::Char(ch, m)),
            Units::Atom(a) => a.take().map(Unit::Atom),
        }
    }
}

fn text(n: &Node) -> Option<&str> {
    n.text.as_deref().filter(|_| n.is_text())
}

fn node_units(n: &Node) -> Units<'_> {
    match text(n) {
        Some(t) => Units::Text(t.chars(), &n.marks),
        None => Units::Atom(Some(n)),
    }
}

fn units(content: &[Node]) -> impl DoubleEndedIterator<Item = Unit<'_>> + Clone {
    content.iter().flat_map(node_units)
}

/// Same character or atom type: what a lossy format keeps (it may move marks and change atom attrs).
fn alike(a: &Unit<'_>, b: &Unit<'_>) -> bool {
    match (a, b) {
        (Unit::Char(x, _), Unit::Char(y, _)) => x == y,
        (Unit::Atom(x), Unit::Atom(y)) => x.kind == y.kind,
        _ => false,
    }
}

/// Exactly equal, marks and attrs included (two reads through one format).
#[expect(
    clippy::many_single_char_names,
    reason = "single letters follow the arithmetic notation of the algorithm"
)]
fn same(a: &Unit<'_>, b: &Unit<'_>) -> bool {
    match (a, b) {
        (Unit::Char(x, m), Unit::Char(y, n)) => x == y && m == n,
        (Unit::Atom(x), Unit::Atom(y)) => x == y,
        _ => false,
    }
}

/// `stored` with the agent's change (`canon` → `new`) applied; `new` itself when `canon` does not hold the stored
/// text and atoms in order (the format changed more than marks and attrs, so positions do not map).
pub(super) fn merge(stored: &[Node], canon: &[Node], new: &[Node]) -> Vec<Node> {
    let (lc, ln) = (units(canon).count(), units(new).count());
    let prefix = units(canon)
        .zip(units(new))
        .take_while(|(x, y)| same(x, y))
        .count();
    if prefix == lc && prefix == ln {
        return stored.to_vec();
    }
    let alike_all =
        units(stored).count() == lc && units(stored).zip(units(canon)).all(|(x, y)| alike(&x, &y));
    if !alike_all {
        return new.to_vec();
    }
    let room = lc.min(ln) - prefix;
    let suffix = units(canon)
        .rev()
        .zip(units(new).rev())
        .take(room)
        .take_while(|(x, y)| same(x, y))
        .count();
    let mut out = slice(stored, 0, prefix);
    join(&mut out, slice(new, prefix, ln - suffix));
    join(&mut out, slice(stored, lc - suffix, lc));
    out
}

/// The nodes of `content` between units `from` and `to`: whole nodes as they are, text cut at the ends.
fn slice(content: &[Node], from: usize, to: usize) -> Vec<Node> {
    let mut out = Vec::new();
    let mut at = 0;
    for n in content {
        let len = node_units(n).count();
        let (a, b) = (from.max(at), to.min(at + len));
        if a < b && a == at && b == at + len {
            out.push(n.clone());
        } else if a < b {
            let mut cut = n.clone();
            cut.text = text(n).map(|t| t.chars().skip(a - at).take(b - a).collect());
            out.push(cut);
        }
        at += len;
    }
    out
}

/// Appends `more`, joining the text nodes that meet with equal marks (one Yjs run either way).
fn join(out: &mut Vec<Node>, more: Vec<Node>) {
    let mut more = more.into_iter();
    let first = more.next();
    match (out.last_mut(), first) {
        (Some(l), Some(f)) if l.is_text() && f.is_text() && l.marks == f.marks => {
            let tail = f.text.unwrap_or_default();
            l.text.get_or_insert_with(String::new).push_str(&tail);
        }
        (_, Some(f)) => out.push(f),
        _ => {}
    }
    out.extend(more);
}
