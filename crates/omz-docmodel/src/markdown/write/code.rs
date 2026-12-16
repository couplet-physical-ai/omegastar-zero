// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Code-like blocks (code, math, diagram) as fences or `$$` lines, and plain images as `![alt](src "caption")`.
use super::escape;
use super::inert;
use super::marks;
use crate::model::Node;

pub(super) fn code(n: &Node) -> Vec<String> {
    let text: String = n.content.iter().filter_map(|t| t.text.as_deref()).collect();
    match n.kind.as_str() {
        "diagram" => fenced("mermaid", &text),
        "mathBlock" if dollar_safe(&text) => vec!["$$".into(), text, "$$".into()],
        "mathBlock" => fenced("math", &text),
        _ => fenced(
            n.attr_str("language").filter(|l| info_ok(l)).unwrap_or(""),
            &text,
        ),
    }
}

/// A language the schema pattern allows (anything else could end the info string or the fence).
fn info_ok(lang: &str) -> bool {
    lang.chars()
        .all(|c| c.is_ascii_alphanumeric() || "_+#.-".contains(c))
}

/// One line of LaTeX that a `$$` paragraph keeps verbatim (and that reads as plain text without math support).
fn dollar_safe(t: &str) -> bool {
    let starts_block = t.starts_with(|c: char| "#>-+*=_~`|<:[".contains(c) || c.is_ascii_digit());
    let one_line = !t.is_empty() && t.trim() == t && !t.contains(['$', '\n', '\r']);
    one_line && !starts_block && balanced(t) && inert::plain_math(t)
}

/// pulldown-cmark reads `$$…$$` as math only around balanced braces (escaped braces: use a fence to be sure).
fn balanced(t: &str) -> bool {
    let mut depth = 0usize;
    for c in t.chars() {
        depth = match c {
            '{' => depth + 1,
            '}' => match depth.checked_sub(1) {
                Some(d) => d,
                None => return false,
            },
            _ => depth,
        };
    }
    depth == 0 && !t.contains("\\{") && !t.contains("\\}") && t.matches('{').count() <= 25
}

fn fenced(info: &str, text: &str) -> Vec<String> {
    let mut longest = 0;
    let mut cur = 0;
    for c in text.chars() {
        cur = if c == '`' { cur + 1 } else { 0 };
        longest = longest.max(cur);
    }
    let fence = "`".repeat((longest + 1).max(3));
    let mut out = vec![format!("{fence}{info}")];
    if !text.is_empty() {
        out.extend(text.split('\n').map(String::from));
    }
    out.push(fence);
    out
}

pub(super) fn image_md(alt: &str, src: &str, caption: Option<&str>) -> String {
    let mut esc = escape::Esc { dollar: true };
    let alt = escape::text(
        alt,
        escape::Place {
            link: true,
            ..escape::Place::default()
        },
        &mut esc,
    );
    let src = marks::dest(src);
    let title = caption.map(|c| format!(" \"{}\"", title(c)));
    format!("![{alt}]({src}{})", title.unwrap_or_default())
}

/// A link title: `"`, `\`, a tag-like `<` and an entity-like `&` escaped (titles decode both escapes and entities).
fn title(c: &str) -> String {
    let chars: Vec<char> = c.chars().collect();
    let mut out = String::with_capacity(c.len() + 2);
    for (i, ch) in chars.iter().enumerate() {
        let rest = chars.get(i + 1..).unwrap_or_default();
        let special = match ch {
            '"' | '\\' => true,
            '<' => rest.first().copied().is_some_and(escape::tag_start),
            '&' => escape::entity_like(rest),
            _ => false,
        };
        if special {
            out.push('\\');
        }
        out.push(*ch);
    }
    out
}
