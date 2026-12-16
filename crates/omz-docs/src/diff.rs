//! Comparing two documents: top-level blocks matched by block id (`omz_docmodel::diff`), plus a word diff of each
//! changed block's text, and the stored-JSON reading both sides go through.

use omz_docmodel::{ChangeKind, Doc, Node, repair, to_text, validate};
use serde::Serialize;
use serde_json::{Map, Value};
use utoipa::ToSchema;

/// Larger texts are not diffed word by word (the table is quadratic): each side becomes one run.
pub const MAX_TOKENS: usize = 2000;

/// One top-level block that differs.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct BlockChange {
    /// added | removed | changed | moved
    pub kind: String,
    pub block_id: String,
    /// The block in the older side (`ProseMirror` node)
    #[schema(value_type = Option<Object>)]
    pub before: Option<Value>,
    /// The block in the newer side (`ProseMirror` node)
    #[schema(value_type = Option<Object>)]
    pub after: Option<Value>,
    /// Changed blocks only: word runs `["=" | "+" | "-", text]`
    #[schema(value_type = Option<Vec<Vec<String>>>)]
    pub text: Option<Vec<(String, String)>>,
}

/// A stored `content_json` as a document: validated, else repaired, else empty (a stored value is never refused).
pub fn stored_doc(json: Value) -> Doc {
    match validate(json.clone()) {
        Ok(doc) => doc,
        Err(_) => serde_json::from_value::<Node>(json).map_or_else(|_| Doc::empty(), repair),
    }
}

/// The blocks that differ from `before` to `after`, in reading order of `after`.
pub fn changes(before: &Doc, after: &Doc) -> Vec<BlockChange> {
    omz_docmodel::diff(before, after)
        .into_iter()
        .map(change)
        .collect()
}

fn change(found: omz_docmodel::BlockChange) -> BlockChange {
    let text = (found.change == ChangeKind::Changed).then(|| {
        words(
            &text_of(found.before.as_ref()),
            &text_of(found.after.as_ref()),
        )
    });
    BlockChange {
        kind: kind_name(found.change).to_owned(),
        block_id: found.block_id.unwrap_or_default(),
        before: found.before.map(node_json),
        after: found.after.map(node_json),
        text,
    }
}

fn kind_name(kind: ChangeKind) -> &'static str {
    match kind {
        ChangeKind::Added => "added",
        ChangeKind::Removed => "removed",
        ChangeKind::Changed => "changed",
        ChangeKind::Moved => "moved",
    }
}

fn node_json(node: Node) -> Value {
    serde_json::to_value(node).unwrap_or(Value::Null)
}

fn text_of(block: Option<&Node>) -> String {
    block.map_or_else(String::new, |block| {
        to_text(&repair(Node::element(
            "doc",
            Map::new(),
            vec![block.clone()],
        )))
    })
}

type Run<'a> = (&'static str, &'a str);

/// The runs turning `a` into `b`: `=` kept, `-` removed, `+` added.
/// Runs of one kind are merged, and the runs of each side join back into its text.
pub fn words(a: &str, b: &str) -> Vec<(String, String)> {
    let (x, y) = (tokens(a), tokens(b));
    if x.len() > MAX_TOKENS || y.len() > MAX_TOKENS {
        return [("-", a), ("+", b)]
            .into_iter()
            .filter(|(_, text)| !text.is_empty())
            .map(|(kind, text)| (kind.to_owned(), text.to_owned()))
            .collect();
    }
    merge(script(&x, &y))
}

/// Words and the whitespace between them.
fn tokens(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = s;
    while let Some(first) = rest.chars().next() {
        let space = first.is_whitespace();
        let end = rest
            .char_indices()
            .find(|(_, ch)| ch.is_whitespace() != space)
            .map_or(rest.len(), |(at, _)| at);
        let (token, tail) = rest.split_at(end);
        out.push(token);
        rest = tail;
    }
    out
}

// The common prefix and suffix stay outside the quadratic table.
fn script<'a>(x: &[&'a str], y: &[&'a str]) -> Vec<Run<'a>> {
    let pre = x.iter().zip(y).take_while(|(a, b)| a == b).count();
    let (head, xr) = x.split_at(pre);
    let yr = y.get(pre..).unwrap_or_default();
    let suf = xr
        .iter()
        .rev()
        .zip(yr.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let (xm, tail) = xr.split_at(xr.len() - suf);
    let ym = yr.get(..yr.len() - suf).unwrap_or_default();
    let mut out: Vec<Run<'a>> = head.iter().map(|token| ("=", *token)).collect();
    out.extend(middle(xm, ym));
    out.extend(tail.iter().map(|token| ("=", *token)));
    out
}

// lcs[i][j] = length of the longest common subsequence of x[i..] and y[j..].
fn middle<'a>(x: &[&'a str], y: &[&'a str]) -> Vec<Run<'a>> {
    let mut lcs = vec![vec![0_u16; y.len() + 1]; x.len() + 1];
    for (i, a) in x.iter().enumerate().rev() {
        for (j, b) in y.iter().enumerate().rev() {
            let value = if a == b {
                at(&lcs, i + 1, j + 1).saturating_add(1)
            } else {
                at(&lcs, i + 1, j).max(at(&lcs, i, j + 1))
            };
            if let Some(cell) = lcs.get_mut(i).and_then(|row| row.get_mut(j)) {
                *cell = value;
            }
        }
    }
    walk(x, y, &lcs)
}

fn at(lcs: &[Vec<u16>], i: usize, j: usize) -> u16 {
    lcs.get(i).and_then(|row| row.get(j)).copied().unwrap_or(0)
}

fn walk<'a>(x: &[&'a str], y: &[&'a str], lcs: &[Vec<u16>]) -> Vec<Run<'a>> {
    let (mut i, mut j) = (0, 0);
    let mut out = Vec::with_capacity(x.len() + y.len());
    while let (Some(a), Some(b)) = (x.get(i), y.get(j)) {
        if a == b {
            out.push(("=", *a));
            (i, j) = (i + 1, j + 1);
        } else if at(lcs, i + 1, j) >= at(lcs, i, j + 1) {
            out.push(("-", *a));
            i += 1;
        } else {
            out.push(("+", *b));
            j += 1;
        }
    }
    out.extend(x.iter().skip(i).map(|token| ("-", *token)));
    out.extend(y.iter().skip(j).map(|token| ("+", *token)));
    out
}

fn merge(runs: Vec<Run<'_>>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for (kind, text) in runs {
        match out.last_mut() {
            Some(last) if last.0 == kind => last.1.push_str(text),
            Some(_) | None => out.push((kind.to_owned(), text.to_owned())),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{MAX_TOKENS, changes, script, stored_doc, tokens, words};

    fn runs(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter()
            .map(|(kind, text)| ((*kind).to_owned(), (*text).to_owned()))
            .collect()
    }

    #[test]
    fn word_runs_join_back_into_each_side() {
        assert_eq!(tokens("a  bc d"), ["a", "  ", "bc", " ", "d"]);
        assert_eq!(tokens(""), Vec::<&str>::new());
        assert_eq!(
            words("the quick fox", "the slow fox"),
            runs(&[("=", "the "), ("-", "quick"), ("+", "slow"), ("=", " fox")])
        );
        assert_eq!(words("a b", "a b"), runs(&[("=", "a b")]));
        assert_eq!(words("", "new"), runs(&[("+", "new")]));
        assert_eq!(words("old", ""), runs(&[("-", "old")]));
        assert_eq!(
            words("a b c d", "a c b d"),
            runs(&[
                ("=", "a "),
                ("-", "b "),
                ("=", "c"),
                ("+", " b"),
                ("=", " d")
            ])
        );
        assert_eq!(
            words("x y", "y x"),
            runs(&[("-", "x "), ("=", "y"), ("+", " x")])
        );
        assert_eq!(
            words("é b", "é c"),
            runs(&[("=", "é "), ("-", "b"), ("+", "c")])
        );
    }

    #[test]
    fn long_texts_are_one_run_per_side() {
        let long = "w ".repeat(MAX_TOKENS);
        let edge = "w ".repeat(MAX_TOKENS / 2);
        assert_eq!(words(&long, "x"), runs(&[("-", &long), ("+", "x")]));
        assert_eq!(words("x", &long), runs(&[("-", "x"), ("+", &long)]));
        assert_eq!(words(&long, ""), runs(&[("-", &long)]));
        assert_eq!(words(&long, "w"), runs(&[("-", &long), ("+", "w")]));
        assert_eq!(words("w", &long), runs(&[("-", "w"), ("+", &long)]));
        assert_eq!(words(&edge, &edge), runs(&[("=", &edge)]));
    }

    fn para(id: &str, text: &str) -> serde_json::Value {
        json!({"type": "paragraph", "attrs": {"blockId": id}, "content": [{"type": "text", "text": text}]})
    }

    #[test]
    fn blocks_are_matched_by_id_and_changed_text_gets_word_runs() {
        let before = stored_doc(
            json!({"type": "doc", "content": [para("block-a", "one two"), para("block-b", "gone")]}),
        );
        let after = stored_doc(
            json!({"type": "doc", "content": [para("block-a", "one three"), para("block-c", "new")]}),
        );
        let found = changes(&before, &after);
        let kinds: Vec<(&str, &str)> = found
            .iter()
            .map(|change| (change.kind.as_str(), change.block_id.as_str()))
            .collect();
        assert_eq!(
            kinds,
            [
                ("changed", "block-a"),
                ("added", "block-c"),
                ("removed", "block-b")
            ]
        );
        let changed = found.first().unwrap();
        assert_eq!(
            changed.text,
            Some(runs(&[("=", "one "), ("-", "two"), ("+", "three")]))
        );
        assert_eq!(
            changed.after.as_ref().unwrap()["attrs"]["blockId"],
            "block-a"
        );
        let removed = &found[2];
        assert_eq!((removed.text.clone(), removed.after.clone()), (None, None));
        let moved = changes(
            &stored_doc(
                json!({"type": "doc", "content": [para("block-a", "1"), para("block-b", "2"), para("block-c", "3")]}),
            ),
            &stored_doc(
                json!({"type": "doc", "content": [para("block-c", "3"), para("block-a", "1"), para("block-b", "2")]}),
            ),
        );
        assert!(
            moved
                .iter()
                .all(|change| change.kind == "moved" && change.text.is_none()),
            "{moved:?}"
        );
        assert_eq!(moved.len(), 1);
    }

    #[test]
    fn stored_json_is_read_leniently() {
        let repaired = stored_doc(
            json!({"type": "doc", "content": [{"type": "paragraph", "content": [
            {"type": "text", "text": "kept"}]}]}),
        );
        assert_eq!(super::to_text(&repaired).trim(), "kept");
        let junk = stored_doc(json!("not a doc"));
        assert_eq!(junk.blocks().len(), 1);
    }

    fn longest_common(x: &[&str], y: &[&str]) -> usize {
        let mut table = vec![vec![0; y.len() + 1]; x.len() + 1];
        for (i, a) in x.iter().enumerate() {
            for (j, b) in y.iter().enumerate() {
                table[i + 1][j + 1] = if a == b {
                    table[i][j] + 1
                } else {
                    table[i][j + 1].max(table[i + 1][j])
                };
            }
        }
        table[x.len()][y.len()]
    }

    fn sequences() -> Vec<Vec<&'static str>> {
        let mut all = vec![Vec::new()];
        let mut last = vec![Vec::new()];
        for _ in 0..4 {
            last = last
                .iter()
                .flat_map(|seq: &Vec<&str>| {
                    ["a", "b", "c"].map(|token| {
                        let mut next = seq.clone();
                        next.push(token);
                        next
                    })
                })
                .collect();
            all.extend(last.clone());
        }
        all
    }

    #[test]
    fn scripts_are_minimal_and_rebuild_both_sides() {
        let all = sequences();
        for x in &all {
            for y in &all {
                let runs = script(x, y);
                let side = |keep: &str| -> Vec<&str> {
                    runs.iter()
                        .filter(|(kind, _)| *kind == "=" || *kind == keep)
                        .map(|(_, token)| *token)
                        .collect()
                };
                assert_eq!(&side("-"), x, "{x:?} {y:?}");
                assert_eq!(&side("+"), y, "{x:?} {y:?}");
                let kept = runs.iter().filter(|(kind, _)| *kind == "=").count();
                assert_eq!(kept, longest_common(x, y), "{x:?} {y:?} {runs:?}");
            }
        }
        assert_eq!(
            script(&["a", "b"], &["b", "a"]),
            [("-", "a"), ("=", "b"), ("+", "a")]
        );
    }
}
