//! The directive grammar: `:::name{attrs}` fences, `::leaf[label]{attrs}`, `:inline[label]{attrs}`, block-id comments.
use super::emoji;
use crate::mentions::is_person_id;

/// `key=value` pairs in source order (values unescaped).
pub(super) type Attrs = Vec<(String, String)>;

/// A parsed directive: the schema node it builds, its `[label]` and its `{attrs}`.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Dir {
    pub kind: &'static str,
    pub label: Option<String>,
    pub attrs: Attrs,
}

/// A block-id comment: `<!-- b:ID b:ID2 key=value -->`.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Carrier {
    pub ids: Vec<String>,
    pub attrs: Attrs,
}

/// Container directive names → schema node.
pub(super) const CONTAINERS: &[(&str, &str)] = &[
    ("panel", "panel"),
    ("expand", "expand"),
    ("columns", "columns"),
    ("column", "column"),
    ("decisions", "decisionList"),
    ("table", "table"),
    ("th", "tableHeader"),
    ("td", "tableCell"),
];

/// Leaf directive names → schema node (`::tr` starts a table row).
pub(super) const LEAVES: &[(&str, &str)] = &[
    ("toc", "toc"),
    ("children", "childPages"),
    ("include", "include"),
    ("embed", "embed"),
    ("card", "linkCard"),
    ("file", "file"),
    ("image", "image"),
    ("tr", "tableRow"),
];

/// Inline directive names → schema node.
pub(super) const INLINES: &[(&str, &str)] = &[
    ("mention", "mention"),
    ("page", "pageLink"),
    ("date", "date"),
    ("status", "status"),
    ("emoji", "emoji"),
    ("entity", "entityLink"),
    ("math", "math"),
];

/// Attribute keys a block-id comment may carry.
pub(super) const CARRIER_KEYS: &[&str] = &[
    "align",
    "indent",
    "title",
    "wrap",
    "lineNumbers",
    "numbered",
    "layout",
    "type",
];

/// The most characters a label, a quoted value or an attribute list may span (keeps scanning linear).
pub(super) const MAX_SPAN: usize = 4096;

fn lookup(table: &[(&str, &'static str)], name: &str) -> Option<&'static str> {
    table.iter().find(|(n, _)| *n == name).map(|(_, k)| *k)
}

/// The directive name for schema node `kind` in `table` (the reverse of `lookup`).
pub(super) fn name_of(table: &[(&'static str, &str)], kind: &str) -> Option<&'static str> {
    table.iter().find(|(_, k)| *k == kind).map(|(n, _)| *n)
}

/// A container fence line: `Some(Some(dir))` opens, `Some(None)` closes (`:::`), `None` is not a fence.
#[expect(
    clippy::option_option,
    reason = "three states: no match, a match without a value, a match with one"
)]
pub(super) fn fence(line: &str) -> Option<Option<Dir>> {
    let colons = line.bytes().take_while(|&b| b == b':').count();
    if colons < 3 {
        return None;
    }
    let rest = line.get(colons..).unwrap_or_default();
    if rest.trim().is_empty() {
        return Some(None);
    }
    let (dir, used) = named(rest, CONTAINERS, Label::Refused)?;
    rest.get(used..)
        .unwrap_or_default()
        .trim()
        .is_empty()
        .then_some(Some(dir))
}

/// A leaf directive line: `::name[label]{attrs}` alone on its line.
pub(super) fn leaf(line: &str) -> Option<Dir> {
    let rest = line.strip_prefix("::")?;
    if rest.starts_with(':') {
        return None;
    }
    let (dir, used) = named(rest, LEAVES, Label::Allowed)?;
    rest.get(used..)
        .unwrap_or_default()
        .trim()
        .is_empty()
        .then_some(dir)
}

flag! {
    /// Whether known `:shortcode:`s count as inline directives.
    pub(super) enum Shortcodes { Known, Off }
}

/// A person mention link at the start of `s`, `@[Label](person:<uuid>)` or the rich-text export's
/// `[@Label](person:<uuid>)`; returns the `mention` it builds and its length. Other kinds stay text.
pub(super) fn mention_link(s: &str) -> Option<(Dir, usize)> {
    let rest = s.strip_prefix("@[").or_else(|| s.strip_prefix("[@"))?;
    let mut label = String::new();
    let mut escaped = false;
    let mut close = None;
    for (i, c) in rest.char_indices() {
        match (escaped, c) {
            (_, '\n' | '\r') => return None,
            (false, '\\') => escaped = true,
            (false, ']') => {
                close = Some(i);
                break;
            }
            (true | false, c) => {
                escaped = false;
                label.push(c);
            }
        }
    }
    let close = close?;
    let target = rest.get(close + 1..)?.strip_prefix("(person:")?;
    let id_len = target
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
        .count();
    let id = target.get(..id_len)?.to_ascii_lowercase();
    target.get(id_len..)?.strip_prefix(')')?;
    if label.trim().is_empty() || !is_person_id(&id) {
        return None;
    }
    let used = 2 + close + 1 + "(person:".len() + id_len + 1;
    Some((
        Dir {
            kind: "mention",
            label: Some(label),
            attrs: vec![("id".to_string(), id)],
        },
        used,
    ))
}

/// An inline directive (or, when `shortcodes`, a known `:shortcode:`) at the start of `s`; returns its length.
pub(super) fn inline(s: &str, shortcodes: Shortcodes) -> Option<(Dir, usize)> {
    let rest = s.strip_prefix(':')?;
    if let Some(found) = shortcode(rest).filter(|_| shortcodes == Shortcodes::Known) {
        return Some(found);
    }
    let (dir, used) = named(rest, INLINES, Label::Allowed)?;
    let bare = dir.label.is_none()
        && dir.attrs.is_empty()
        && !rest.get(..used).unwrap_or_default().ends_with('}');
    (!bare).then_some((dir, used + 1))
}

fn shortcode(rest: &str) -> Option<(Dir, usize)> {
    let (name, ch) = emoji::shortcode_at(rest)?;
    let attrs = vec![("name".to_string(), name.to_string())];
    Some((
        Dir {
            kind: "emoji",
            label: Some(ch.to_string()),
            attrs,
        },
        name.len() + 2,
    ))
}

flag! {
    /// Whether a directive may carry a `[label]`.
    enum Label { Allowed, Refused }
}

/// `name[label]{attrs}` with `name` in `table`; the label is only accepted when `labelled`.
fn named(s: &str, table: &[(&str, &'static str)], labelled: Label) -> Option<(Dir, usize)> {
    let len = s
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
        .count();
    let kind = lookup(table, s.get(..len)?)?;
    let mut dir = Dir {
        kind,
        ..Dir::default()
    };
    let mut pos = len;
    if labelled == Label::Allowed && s.get(pos..).unwrap_or_default().starts_with('[') {
        let (label, used) = label(s.get(pos..).unwrap_or_default())?;
        dir.label = Some(label);
        pos += used;
    }
    if s.get(pos..).unwrap_or_default().starts_with('{') {
        let mut lx = Lexer { s, pos: pos + 1 };
        dir.attrs = lx.attrs("}")?;
        pos = lx.pos;
    }
    Some((dir, pos))
}

/// `[label]` with balanced brackets and backslash escapes; returns the unescaped label and the bytes used.
pub(super) fn label(s: &str) -> Option<(String, usize)> {
    let mut out = String::new();
    let mut depth = 0usize;
    let mut chars = s.char_indices().skip(1).take(MAX_SPAN);
    while let Some((i, c)) = chars.next() {
        match c {
            '\\' => out.extend(chars.next().map(|(_, n)| unescape(n))),
            '[' => {
                depth += 1;
                out.push(c);
            }
            ']' if depth == 0 => return Some((out, i + 1)),
            ']' => {
                depth -= 1;
                out.push(c);
            }
            '\n' => return None,
            _ => out.push(c),
        }
    }
    None
}

/// A block-id comment at the start of `s`; returns it and its length. Other comments are not carriers.
pub(super) fn carrier(s: &str) -> Option<(Carrier, usize)> {
    let body = s.strip_prefix("<!--")?;
    let mut lx = Lexer { s: body, pos: 0 };
    let mut c = Carrier::default();
    for (k, v) in lx.attrs("-->")? {
        if let Some(id) = k.strip_prefix("b:") {
            c.ids.push(id.to_string());
        } else if CARRIER_KEYS.contains(&k.as_str()) && !v.is_empty() {
            c.attrs.push((k, v));
        } else {
            return None;
        }
    }
    let empty = c.ids.is_empty() && c.attrs.is_empty();
    (!empty).then_some((c, lx.pos + 4))
}

struct Lexer<'a> {
    s: &'a str,
    pos: usize,
}

flag! {
    /// What a bare word is: a key also stops at `=`.
    enum Word { Key, Value }
}

impl Lexer<'_> {
    /// `key=value` tokens up to `end`; `None` when `end` never comes or a line ends first.
    fn attrs(&mut self, end: &str) -> Option<Attrs> {
        let mut out = Attrs::new();
        let limit = self.pos + MAX_SPAN;
        loop {
            self.skip_space();
            if self.pos > limit {
                return None;
            }
            let rest = self.s.get(self.pos..)?;
            if rest.starts_with(end) {
                self.pos += end.len();
                return Some(out);
            }
            if rest.is_empty() || rest.starts_with('\n') {
                return None;
            }
            out.extend(self.pair(end)?);
        }
    }

    #[expect(
        clippy::option_option,
        reason = "three states: no match, a match without a value, a match with one"
    )]
    fn pair(&mut self, end: &str) -> Option<Option<(String, String)>> {
        let key = self.token(end, Word::Key);
        if self.s.get(self.pos..).unwrap_or_default().starts_with('=') {
            self.pos += 1;
            let value = if self.s.get(self.pos..).unwrap_or_default().starts_with('"') {
                self.quoted()?
            } else {
                self.token(end, Word::Value)
            };
            return Some(Some((key, value)));
        }
        if key.is_empty() {
            self.pos += self
                .s
                .get(self.pos..)
                .unwrap_or_default()
                .chars()
                .next()
                .map_or(1, char::len_utf8);
            return Some(None);
        }
        Some(Some((key, "true".to_string())))
    }

    /// A bare word; keys also stop at `=`.
    fn token(&mut self, end: &str, key: Word) -> String {
        let rest = self.s.get(self.pos..).unwrap_or_default();
        let len = rest
            .char_indices()
            .take(MAX_SPAN)
            .find(|&(i, c)| {
                c.is_whitespace()
                    || (key == Word::Key && c == '=')
                    || c == '"'
                    || rest.get(i..).unwrap_or_default().starts_with(end)
            })
            .map_or(rest.len(), |(i, _)| i);
        self.pos += len;
        rest.get(..len).unwrap_or_default().to_string()
    }

    fn quoted(&mut self) -> Option<String> {
        let mut out = String::new();
        let mut chars = self
            .s
            .get(self.pos..)
            .unwrap_or_default()
            .char_indices()
            .skip(1)
            .take(MAX_SPAN);
        while let Some((i, c)) = chars.next() {
            match c {
                '\\' => out.extend(chars.next().map(|(_, n)| unescape(n))),
                '"' => {
                    self.pos += i + 1;
                    return Some(out);
                }
                '\n' => return None,
                _ => out.push(c),
            }
        }
        None
    }

    fn skip_space(&mut self) {
        let rest = self.s.get(self.pos..).unwrap_or_default();
        self.pos += rest.len() - rest.trim_start_matches([' ', '\t']).len();
    }
}

/// `\n` and `\r` stand for line breaks; any other escaped character is itself.
fn unescape(c: char) -> char {
    match c {
        'n' => '\n',
        'r' => '\r',
        _ => c,
    }
}

/// Appends `c` with a backslash when it is in `special`; line breaks become `\n` / `\r`.
fn push_escaped(out: &mut String, c: char, special: &str) {
    match c {
        '\n' => out.push_str("\\n"),
        '\r' => out.push_str("\\r"),
        _ if special.contains(c) => {
            out.push('\\');
            out.push(c);
        }
        _ => out.push(c),
    }
}

/// `key=value` for output: bare when safe, else double-quoted; `` ` `` and `$` are escaped so they never pair
/// with markdown outside the directive.
pub(super) fn attr(key: &str, value: &str) -> String {
    let bare = !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_.:/@+#%,?&=~-".contains(c));
    if bare {
        return format!("{key}={value}");
    }
    let mut out = format!("{key}=\"");
    value
        .chars()
        .for_each(|c| push_escaped(&mut out, c, "\"\\>`$[]"));
    out.push('"');
    out
}

/// `[label]` for output with `\`, `[` and `]` escaped.
pub(super) fn label_out(label: &str) -> String {
    let mut out = String::with_capacity(label.len() + 2);
    out.push('[');
    label
        .chars()
        .for_each(|c| push_escaped(&mut out, c, "\\[]`$"));
    out.push(']');
    out
}
