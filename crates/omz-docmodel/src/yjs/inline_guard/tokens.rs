// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Real markers of a body (markdown or HTML) per block id, by the crate's own reader: token `k` after occurrence `k`,
//! with the marker (A) and without (B). A real one is skipped, so token `k` reads the same in both; typed ones not.
use super::Marks;
use crate::model::Node;
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

/// Token = `OPEN body SEP k CLOSE`; `OPEN` only starts one, so tokens never overlap (the prefix is unbordered).
const OPEN: char = '\u{10FFF0}';
const SEP: char = '\u{10FFF1}';
const CLOSE: char = '\u{10FFF2}';
/// Body digits (U+10FFFD is the markdown scanner's own marker, so it is left out).
const DIGITS: [char; 10] = [
    '\u{10FFF3}',
    '\u{10FFF4}',
    '\u{10FFF5}',
    '\u{10FFF6}',
    '\u{10FFF7}',
    '\u{10FFF8}',
    '\u{10FFF9}',
    '\u{10FFFA}',
    '\u{10FFFB}',
    '\u{10FFFC}',
];
/// Longest body tried: a body of 8 digits outnumbers the windows any input the reader takes can hold.
const MAX_BODY: u32 = 8;
/// Where token `k` reads: the block id it sits in, how many characters precede it since the previous token, and
/// its unit offset in that textblock when the textblock carries the id itself.
#[derive(Clone, PartialEq)]
struct Spot {
    id: String,
    before: usize,
    offset: Option<usize>,
}
type Spots = HashMap<usize, Spot>;

/// The real occurrences of `marker` in `md` (read by `parse`) per block id (`""`: outside any block), their unit
/// offsets, and every block id it writes. `failed` when no token could be placed or one was faked.
pub(super) fn count(md: &str, marker: &str, parse: fn(&str) -> Node) -> Marks {
    let plain = parse(md);
    let mut marks = Marks::default();
    ids(&plain, &mut marks);
    let n = md.matches(marker).count();
    if n == 0 {
        return marks;
    }
    let Some(prefix) = prefix(md, &plain) else {
        marks.failed = true;
        return marks;
    };
    let without = parse(&tagged(md, (marker, &prefix), Marker::Drop));
    let a = spots(
        &parse(&tagged(md, (marker, &prefix), Marker::Keep)),
        &prefix,
        n,
    );
    let b = spots(&without, &prefix, n);
    let (Some(a), Some(b)) = (a, b) else {
        marks.failed = true;
        return marks;
    };
    for (k, spot) in a {
        let Some(real) = b
            .get(&k)
            .filter(|r| r.id == spot.id && r.before == spot.before)
        else {
            continue;
        };
        *marks.per_id.entry(spot.id).or_default() += 1;
        if let Some(offset) = real.offset {
            marks.at.entry(real.id.clone()).or_default().push(offset);
        }
    }
    marks.at.values_mut().for_each(|v| v.sort_unstable());
    marks.len = lengths(&without, &prefix);
    marks
}

/// Units of each id'd textblock's content without the tokens (to tell whether a hint fits the written block).
fn lengths(root: &Node, prefix: &str) -> HashMap<String, usize> {
    let mut out = HashMap::new();
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        if let Some(id) = n.block_id().filter(|_| n.content.iter().any(Node::is_text)) {
            out.insert(id.to_string(), untokened(&flat(n), prefix));
        }
        stack.extend(&n.content);
    }
    out
}

fn untokened(text: &str, prefix: &str) -> usize {
    let mut spots = Spots::new();
    let total = text.chars().count();
    match scan(text, prefix, ("", usize::MAX), &mut spots) {
        Some(tokens) => total - tokens,
        None => usize::MAX,
    }
}

/// The first token prefix (shortest body, then lowest) that neither `md` nor the text it reads as contains, so page
/// text (private-use characters, entities) can never fake or hide a token; `None` only past `MAX_BODY`.
fn prefix(md: &str, plain: &Node) -> Option<String> {
    let text = all_text(plain);
    (1..=MAX_BODY)
        .find_map(|m| {
            let taken: HashSet<String> = bodies(md, m).chain(bodies(&text, m)).collect();
            (0..10u64.pow(m))
                .map(|i| body(i, m))
                .find(|b| !taken.contains(b))
        })
        .map(|b| format!("{OPEN}{b}{SEP}"))
}

fn body(mut i: u64, m: u32) -> String {
    let mut out: Vec<char> = Vec::new();
    for _ in 0..m {
        out.extend(DIGITS.get(usize::try_from(i % 10).unwrap_or(0)));
        i /= 10;
    }
    out.into_iter().rev().collect()
}

/// The bodies of length `m` written in `s` as `OPEN body SEP`.
fn bodies(s: &str, m: u32) -> impl Iterator<Item = String> + '_ {
    let m = usize::try_from(m).unwrap_or(usize::MAX);
    s.match_indices(OPEN).filter_map(move |(at, _)| {
        let rest = s.get(at + OPEN.len_utf8()..).unwrap_or_default();
        let b: String = rest.chars().take(m).collect();
        let ok = b.chars().count() == m && b.chars().all(|c| DIGITS.contains(&c));
        (ok && rest.get(b.len()..).unwrap_or_default().starts_with(SEP)).then_some(b)
    })
}

fn all_text(root: &Node) -> String {
    let mut out = String::new();
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        out.extend(n.text.as_deref());
        out.push('\n');
        stack.extend(&n.content);
    }
    out
}

flag! {
    /// Whether the marker stays in the tagged text.
    enum Marker { Keep, Drop }
}

/// `md` with token `k` after occurrence `k` of the marker (and the marker itself only when `keep`).
fn tagged(md: &str, (marker, prefix): (&str, &str), keep: Marker) -> String {
    let mut out = String::with_capacity(md.len() + md.len() / 2);
    for (k, part) in md.split(marker).enumerate() {
        if k > 0 {
            if keep == Marker::Keep {
                out.push_str(marker);
            }
            write!(out, "{prefix}{}{CLOSE}", k - 1).unwrap_or_default();
        }
        out.push_str(part);
    }
    out
}

fn ids(root: &Node, marks: &mut Marks) {
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        marks.ids.extend(n.block_id().map(String::from));
        stack.extend(&n.content);
    }
}

/// Every token in the text of `root`'s textblocks with its spot; `None` when one is malformed, repeated or out of
/// range (faked), so nothing is counted from it.
fn spots(root: &Node, prefix: &str, n: usize) -> Option<Spots> {
    let mut out = Spots::new();
    let mut stack: Vec<(&Node, &str)> = vec![(root, "")];
    while let Some((node, outer)) = stack.pop() {
        let id = node.block_id().unwrap_or(outer);
        if node.content.iter().any(Node::is_text) {
            let mut found = Spots::new();
            scan(&flat(node), prefix, (id, n), &mut found)?;
            let own = node.block_id().is_some();
            for (k, mut spot) in found {
                spot.offset = spot.offset.filter(|_| own);
                out.insert(k, spot).map_or(Some(()), |_| None)?;
            }
        }
        stack.extend(node.content.iter().map(|c| (c, id)));
    }
    Some(out)
}

/// A node's inline content as one string (an atom as U+FFFC), where tokens are found.
fn flat(n: &Node) -> String {
    n.content
        .iter()
        .map(|c| {
            if c.is_text() {
                c.text.as_deref().unwrap_or("")
            } else {
                "\u{FFFC}"
            }
        })
        .collect()
}

/// Records each token of one textblock's `text`; returns how many characters the tokens take.
fn scan(text: &str, prefix: &str, (id, n): (&str, usize), out: &mut Spots) -> Option<usize> {
    let (mut from, mut units, mut taken) = (0, 0, 0);
    while let Some(hit) = text.get(from..).and_then(|rest| rest.find(prefix)) {
        let at = from + hit;
        let rest = text.get(at + prefix.len()..).unwrap_or_default();
        let end = rest.find(CLOSE)?;
        let k = rest
            .get(..end)
            .unwrap_or_default()
            .parse::<usize>()
            .ok()
            .filter(|k| *k < n)?;
        let before = text.get(from..at).unwrap_or_default().chars().count();
        units += before;
        let spot = Spot {
            id: id.to_string(),
            before,
            offset: Some(units),
        };
        if out.insert(k, spot).is_some() {
            return None;
        }
        from = at + prefix.len() + end + CLOSE.len_utf8();
        taken += text.get(at..from).unwrap_or_default().chars().count();
    }
    Some(taken)
}
