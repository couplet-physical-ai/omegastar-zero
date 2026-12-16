// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Contextual, minimal escaping of text: only characters that would change meaning get a backslash.
use super::super::{emoji, syntax};

/// Where a text run sits.
#[derive(Clone, Copy, Debug, Default)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "independent flags read from the schema or the writer state, not a state machine"
)]
pub(super) struct Place {
    /// First thing on a source line: block syntax (`#`, `-`, `1.`, `>`, ...) must be neutralized.
    pub block_start: bool,
    /// Leading whitespace would be stripped: write the first one as a character reference.
    pub ws_start: bool,
    /// Trailing whitespace would be stripped.
    pub ws_end: bool,
    /// Last thing in a heading: a trailing ` #` run would be read as a closing sequence.
    pub heading_end: bool,
    /// Inside link text (`[` and `]` must be escaped).
    pub link: bool,
}

/// Textblock-wide state: whether `$` is escaped.
#[derive(Debug, Default)]
pub(super) struct Esc {
    pub dollar: bool,
}

const BOUNDARY: char = '!';

pub(super) fn text(s: &str, at: Place, esc: &mut Esc) -> String {
    if plain(s, at) {
        return s.to_string();
    }
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len() + 8);
    let lead = if at.ws_start {
        chars
            .iter()
            .take_while(|c| matches!(c, ' ' | '\t'))
            .count()
            .min(1)
    } else {
        0
    };
    let trail_at = if at.ws_end && chars.last().is_some_and(|c| matches!(c, ' ' | '\t')) {
        chars.len() - 1
    } else {
        usize::MAX
    };
    let line_start = if at.block_start && lead == 0 {
        block_start(&chars)
    } else {
        None
    };
    let heading_hash = if at.heading_end {
        trailing_hashes(&chars)
    } else {
        None
    };
    let mut i = 0;
    while let Some(&c) = chars.get(i) {
        if i < lead || i == trail_at {
            out.push_str(if c == '\t' { "&#9;" } else { "&#32;" });
        } else if matches!(c, '*' | '_' | '~') {
            i = run(&chars, i, Force::from(Some(i) == line_start), &mut out);
            continue;
        } else {
            let forced = Some(i) == line_start || Some(i) == heading_hash;
            if forced || needs(&chars, i, at, esc) {
                out.push('\\');
            }
            out.push(c);
        }
        i += 1;
    }
    out
}

/// Letters, digits, inner spaces, `.` and `,` never need escaping (a line may not start with a digit; `www.`
/// would autolink).
fn plain(s: &str, at: Place) -> bool {
    let b = s.as_bytes();
    let safe = b
        .iter()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b' ' | b'.' | b','));
    let lead = (at.ws_start && b.first() == Some(&b' '))
        || (at.block_start && !b.first().is_some_and(u8::is_ascii_alphabetic));
    let www = b.windows(4).any(|w| w.eq_ignore_ascii_case(b"www."));
    !(!safe || lead || www || at.ws_end && b.last() == Some(&b' '))
}

fn needs(chars: &[char], i: usize, at: Place, esc: &Esc) -> bool {
    let Some(&c) = chars.get(i) else {
        return false;
    };
    let next = chars.get(i + 1).copied();
    match c {
        '\\' => next.is_none_or(|n| n.is_ascii_punctuation() || n.is_whitespace()),
        '`' | '[' => true,
        ']' => at.link,
        '<' => next.is_some_and(tag_start),
        '&' => entity_like(chars.get(i + 1..).unwrap_or_default()),
        '$' => esc.dollar,
        '{' => i == 0,
        ':' => colon(chars, i, Position::from(at.block_start)) || scheme_colon(chars, i),
        '.' => www_dot(chars, i),
        _ => false,
    }
}

/// A character after `<` that makes it a tag, a comment, a declaration or an autolink to `CommonMark` and browsers.
pub(super) fn tag_start(n: char) -> bool {
    n.is_ascii_alphabetic() || matches!(n, '/' | '!' | '?')
}

/// `s` holds a `<` that could open a tag, comment or autolink.
pub(super) fn tag_like(s: &str) -> bool {
    s.split('<')
        .skip(1)
        .any(|rest| rest.chars().next().is_some_and(tag_start))
}

/// The `.` of `www.` after a non-alphanumeric: GFM autolinks it (escaping the dot stops that).
pub(super) fn www_dot(chars: &[char], i: usize) -> bool {
    let Some(start) = i.checked_sub(3) else {
        return false;
    };
    let www = chars
        .get(start..i)
        .is_some_and(|w| w.iter().all(|c| c.eq_ignore_ascii_case(&'w')));
    let before = start.checked_sub(1).and_then(|p| chars.get(p));
    www && chars.get(i) == Some(&'.') && before.is_none_or(|c| !c.is_ascii_alphanumeric())
}

/// The `:` of `scheme://`: GFM autolinks `http://`, `https://` and `ftp://` (every scheme is escaped, to be sure).
pub(super) fn scheme_colon(chars: &[char], i: usize) -> bool {
    let slashes = chars.get(i + 1..i + 3).is_some_and(|s| s == ['/', '/']);
    let scheme = i
        .checked_sub(1)
        .and_then(|p| chars.get(p))
        .is_some_and(char::is_ascii_alphabetic);
    slashes && chars.get(i) == Some(&':') && scheme
}

/// `s` holds a bare-URL form GFM would autolink.
pub(super) fn autolink_like(s: &str) -> bool {
    let chars: Vec<char> = s.chars().collect();
    (0..chars.len()).any(|i| www_dot(&chars, i) || scheme_colon(&chars, i))
}

flag! {
    /// Whether a delimiter run is escaped whatever its neighbours.
    enum Force { Always, IfDelimiting }
}

/// A `*`/`_`/`~` run: escaped as a whole when it could open or close emphasis (or starts a fence/rule).
fn run(chars: &[char], i: usize, force: Force, out: &mut String) -> usize {
    let Some(&c) = chars.get(i) else {
        return chars.len();
    };
    let end = chars
        .get(i..)
        .unwrap_or_default()
        .iter()
        .position(|&x| x != c)
        .map_or(chars.len(), |p| i + p);
    let prev = i
        .checked_sub(1)
        .and_then(|p| chars.get(p))
        .copied()
        .unwrap_or(BOUNDARY);
    let next = chars.get(end).copied().unwrap_or(BOUNDARY);
    let len = end - i;
    let delim =
        force == Force::Always || (!(c == '~' && len > 2) && may_delimit(c, len, prev, next));
    for _ in i..end {
        if delim {
            out.push('\\');
        }
        out.push(c);
    }
    end
}

/// Non-ASCII characters that are neither alphanumeric nor whitespace may or may not be punctuation to
/// pulldown-cmark (symbols are, combining marks and private-use characters are not), so both are tried.
fn unsure(c: char) -> bool {
    !c.is_ascii() && !c.is_alphanumeric() && !c.is_whitespace()
}

flag! {
    /// How an uncertain character is classified.
    enum Unsure { Punctuation, Plain }
}

fn punct_with(c: char, guess: Unsure) -> bool {
    c.is_ascii_punctuation() || (unsure(c) && guess == Unsure::Punctuation)
}

/// Each side's uncertain character classified on its own: a symbol next to a format character (U+200B) differs.
const GUESSES: [(bool, bool); 4] = [(false, false), (false, true), (true, false), (true, true)];

/// pulldown-cmark's `delim_run_can_open` with uncertain characters classified as `(before, after)`.
fn opens(c: char, len: usize, prev: char, next: char, (gp, gn): (bool, bool)) -> bool {
    if next.is_whitespace() {
        return false;
    }
    if (c == '*' && !punct_with(next, Unsure::from(gn))) || (c == '~' && len > 1) {
        return true;
    }
    prev.is_whitespace() || punct_with(prev, Unsure::from(gp))
}

/// pulldown-cmark's `delim_run_can_close`.
fn closes(c: char, len: usize, prev: char, next: char, (gp, gn): (bool, bool)) -> bool {
    if prev.is_whitespace() {
        return false;
    }
    if (c == '*' || (c == '~' && len > 1)) && !punct_with(prev, Unsure::from(gp)) {
        return true;
    }
    next.is_whitespace() || punct_with(next, Unsure::from(gn))
}

/// The run can open under any classification (for escaping: when in doubt, escape).
fn may_delimit(c: char, len: usize, prev: char, next: char) -> bool {
    GUESSES
        .iter()
        .any(|&g| opens(c, len, prev, next, g) || closes(c, len, prev, next, g))
}

/// The run surely opens (for writing a delimiter: it must work whatever the classification).
pub(super) fn can_open(c: char, len: usize, prev: char, next: char) -> bool {
    GUESSES.iter().all(|&g| opens(c, len, prev, next, g))
}

/// The run surely closes.
pub(super) fn can_close(c: char, len: usize, prev: char, next: char) -> bool {
    GUESSES.iter().all(|&g| closes(c, len, prev, next, g))
}

/// `&name;`, `&#123;` or `&#x1F;`: would be decoded as a character reference.
pub(super) fn entity_like(rest: &[char]) -> bool {
    let body: String = rest.iter().take(34).take_while(|c| **c != ';').collect();
    let closed = rest.get(body.chars().count()) == Some(&';');
    let ok = match body.strip_prefix('#') {
        Some(num) => num.strip_prefix(['x', 'X']).map_or_else(
            || !num.is_empty() && num.chars().all(|c| c.is_ascii_digit()),
            |hex| !hex.is_empty() && hex.chars().all(|c| c.is_ascii_hexdigit()),
        ),
        None => {
            body.starts_with(|c: char| c.is_ascii_alphabetic())
                && body.chars().all(|c| c.is_ascii_alphanumeric())
        }
    };
    closed && ok
}

flag! {
    /// Where a character sits.
    enum Position { BlockStart, Within }
}

/// A `:` that would start a directive, a `::` line or a known `:shortcode:`.
fn colon(chars: &[char], i: usize, line: Position) -> bool {
    let rest: String = chars
        .get(i + 1..)
        .unwrap_or_default()
        .iter()
        .take(48)
        .collect();
    if rest.starts_with(':') {
        return i == 0 && line == Position::BlockStart;
    }
    let name_len = rest
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
        .count();
    let named = syntax::INLINES
        .iter()
        .any(|(n, _)| *n == rest.get(..name_len).unwrap_or_default());
    let opens = rest
        .get(name_len..)
        .unwrap_or_default()
        .starts_with(['[', '{']);
    (named && opens) || emoji::shortcode_at(&rest).is_some()
}

/// The part after `out` starts with `next`: a `:name` at the end of `out` that it would complete into a shortcode
/// (`:x` + `:…`) or a directive (`:date` + `[…]`) gets its colon escaped.
pub(super) fn unglue(out: &mut String, next: char) {
    if !matches!(next, ':' | '[' | '{') {
        return;
    }
    let tail = out.floor_char_boundary(out.len().saturating_sub(65));
    let Some(p) = out
        .get(tail..)
        .unwrap_or_default()
        .rfind(':')
        .map(|p| p + tail)
    else {
        return;
    };
    let name = out.get(p + 1..).unwrap_or_default();
    if name.is_empty() {
        return;
    }
    let escaped = out
        .get(..p)
        .unwrap_or_default()
        .bytes()
        .rev()
        .take_while(|&b| b == b'\\')
        .count()
        % 2
        == 1;
    let hit = match next {
        ':' => emoji::shortcode_at(&format!("{name}:")).is_some_and(|(n, _)| n == name),
        '[' | '{' => syntax::INLINES.iter().any(|(n, _)| *n == name),
        _ => false,
    };
    if hit && !escaped {
        out.insert(p, '\\');
    }
}

/// The index to escape when a line starting with `chars` would read as block syntax.
fn block_start(chars: &[char]) -> Option<usize> {
    let first = *chars.first()?;
    let after = |n: usize| chars.get(n).is_none_or(|c| matches!(c, ' ' | '\t'));
    let digits = chars
        .iter()
        .take(10)
        .take_while(|c| c.is_ascii_digit())
        .count();
    let hashes = chars.iter().take(7).take_while(|c| **c == '#').count();
    let ordered = (1..=9).contains(&digits)
        && matches!(chars.get(digits), Some('.' | ')'))
        && after(digits + 1);
    if ordered {
        return Some(digits);
    }
    let hit = match first {
        '#' => (1..=6).contains(&hashes) && after(hashes),
        '>' => true,
        '-' | '+' => after(1),
        '~' => chars.iter().take(3).all(|c| *c == '~'),
        _ => false,
    };
    (hit || rule_line(chars) || table_line(chars)).then_some(0)
}

/// `---`, `***`, `___`, `===` (and spaced variants): a thematic break or setext underline.
fn rule_line(chars: &[char]) -> bool {
    let Some(&c) = chars.first() else {
        return false;
    };
    let marks = chars.iter().filter(|x| **x == c).count();
    let only = chars.iter().all(|x| *x == c || matches!(x, ' ' | '\t'));
    matches!(c, '-' | '*' | '_' | '=')
        && only
        && (marks >= 3 || c == '=' || (c == '-' && marks >= 1))
}

/// A line that could be a GFM delimiter row (`| --- | :-: |`).
fn table_line(chars: &[char]) -> bool {
    chars.contains(&'|')
        && chars.contains(&'-')
        && chars
            .iter()
            .all(|c| matches!(c, '|' | '-' | ':' | ' ' | '\t'))
}

/// A heading's closing-sequence lookalike: a run of `#` at the end, preceded by a space or alone.
fn trailing_hashes(chars: &[char]) -> Option<usize> {
    let n = chars.iter().rev().take_while(|c| **c == '#').count();
    let start = chars.len().checked_sub(n)?;
    let spaced = start == 0
        || chars
            .get(start - 1)
            .is_some_and(|c| matches!(c, ' ' | '\t'));
    (n > 0 && spaced).then_some(start)
}
