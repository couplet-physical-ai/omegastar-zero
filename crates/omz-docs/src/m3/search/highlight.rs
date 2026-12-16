//! Highlight ranges from `ts_headline` output (private-use sentinels become character offsets) and the query
//! rewrites the highlighter and the typo match need.

use std::iter::Peekable;
use std::str::Chars;

use super::{In, Snippet};

/// `ts_headline`'s `StartSel` and `StopSel`: private-use characters, stripped from the text before it is marked.
pub(super) const START: char = '\u{E000}';
pub(super) const STOP: char = '\u{E001}';

/// Shortest query the title typo match runs for (shorter ones match nearly every title).
pub(super) const FUZZY_MIN_CHARS: usize = 3;

/// The text without sentinels and the `[start, end)` character ranges they enclosed.
pub(super) fn unmark(marked: &str) -> (String, Vec<[u32; 2]>) {
    let mut text = String::with_capacity(marked.len());
    let (mut ranges, mut at, mut open) = (Vec::new(), 0u32, None);
    for ch in marked.chars() {
        match ch {
            START => open = Some(at),
            STOP => ranges.extend(
                open.take()
                    .filter(|start| *start < at)
                    .map(|start| [start, at]),
            ),
            _ => {
                text.push(ch);
                at = at.saturating_add(1);
            }
        }
    }
    (text, ranges)
}

/// Ranges into `title`; none when the marked text is not exactly the title.
pub(super) fn title_ranges(marked: &str, title: &str) -> Vec<[u32; 2]> {
    let (text, ranges) = unmark(marked);
    if text == title { ranges } else { Vec::new() }
}

/// A snippet only when something in it is highlighted.
pub(super) fn snippet(marked: &str) -> Option<Snippet> {
    let (text, highlights) = unmark(marked);
    (!highlights.is_empty()).then_some(Snippet { text, highlights })
}

/// `q` without negated terms (`-word`, `-"a phrase"`), so the highlighter marks only wanted words.
pub(super) fn positive(q: &str) -> String {
    let mut out = String::with_capacity(q.len());
    let mut chars = q.chars().peekable();
    let (mut quoted, mut at_start) = (false, true);
    while let Some(ch) = chars.next() {
        if !quoted && at_start && ch == '-' && chars.peek().is_some_and(|c| !c.is_whitespace()) {
            skip_term(&mut chars);
            continue;
        }
        quoted ^= ch == '"';
        at_start = ch.is_whitespace();
        out.push(ch);
    }
    out
}

fn skip_term(chars: &mut Peekable<Chars<'_>>) {
    if chars.next_if_eq(&'"').is_some() {
        chars.by_ref().find(|c| *c == '"');
        return;
    }
    while chars.next_if(|c| !c.is_whitespace()).is_some() {}
}

/// The typo text: plain queries (no phrase, no negation) of 3+ characters outside `in=body`.
pub(super) fn fuzzy(q: &str, scope: In) -> Option<String> {
    let plain = !q.contains('"') && !q.split_whitespace().any(|word| word.starts_with('-'));
    let long = q.chars().count() >= FUZZY_MIN_CHARS;
    (plain && long && scope != In::Body).then(|| q.to_owned())
}

#[cfg(test)]
mod tests {
    use super::{In, Snippet, fuzzy, positive, snippet, title_ranges, unmark};

    #[test]
    fn sentinels_become_character_ranges() {
        assert_eq!(
            unmark("a\u{E000}bé\u{E001}c\u{E000}d\u{E001}"),
            ("abécd".to_owned(), vec![[1, 3], [4, 5]])
        );
        assert_eq!(
            unmark("\u{E000}\u{E001}x\u{E001}"),
            ("x".to_owned(), vec![])
        );
        assert_eq!(title_ranges("\u{E000}Plan\u{E001}s", "Plans"), vec![[0, 4]]);
        assert_eq!(
            title_ranges("\u{E000}Plan\u{E001}", "Plans"),
            Vec::<[u32; 2]>::new()
        );
        assert_eq!(snippet("no match"), None);
        assert_eq!(
            snippet("a \u{E000}b\u{E001}"),
            Some(Snippet {
                text: "a b".to_owned(),
                highlights: vec![[2, 3]]
            })
        );
    }

    #[test]
    fn negated_terms_are_not_highlighted() {
        assert_eq!(positive("plan -draft road"), "plan  road");
        assert_eq!(positive("plan -\"old draft\" road"), "plan  road");
        assert_eq!(positive("\"a -b\" c"), "\"a -b\" c");
        assert_eq!(positive("well-known - x"), "well-known - x");
        assert_eq!(positive("-"), "-");
        assert_eq!(positive("\"a b\" -c d"), "\"a b\"  d");
    }

    #[test]
    fn only_plain_queries_of_three_characters_match_typos() {
        assert_eq!(fuzzy("pla", In::All).as_deref(), Some("pla"));
        assert_eq!(fuzzy("plan", In::Title).as_deref(), Some("plan"));
        assert_eq!(fuzzy("pl", In::All), None);
        assert_eq!(fuzzy("plan", In::Body), None);
        assert_eq!(fuzzy("\"plan\"", In::All), None);
        assert_eq!(fuzzy("plan -x", In::All), None);
        assert_eq!(fuzzy("pré", In::All).as_deref(), Some("pré"));
    }
}
