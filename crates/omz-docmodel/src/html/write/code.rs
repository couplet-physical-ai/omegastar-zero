// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Code blocks as the editor's `CodeBlockView`: head (title, language label, the emptied actions span), body
//! (`pre > code > div`) and one line-number span per line.
use super::{W, inline};
use crate::attrs;
use crate::model::Node;
use serde_json::Value;

pub(super) fn code_block(w: &mut W<'_>, n: &Node) {
    let flag = |k: &str| n.attrs.get(k).and_then(Value::as_bool).unwrap_or(false);
    let (wrap, lines) = (flag("wrap"), flag("lineNumbers"));
    let class = match (wrap, lines) {
        (false, false) => "os-code",
        (true, false) => "os-code is-wrap",
        (false, true) => "os-code has-lines",
        (true, true) => "os-code is-wrap has-lines",
    };
    let (language, text) = (checked_language(n), n.plain_text());
    w.view("div", n, "div", class);
    if lines {
        w.attr(
            "style",
            &format!(
                "--os-ln:{}",
                text.split('\n').count().to_string().len().max(2)
            ),
        );
    }
    w.attr_opt("data-language", language);
    w.block_id(n);
    let title = n.attr_str("title").filter(|t| !t.is_empty());
    w.data_attrs(
        n,
        if title.is_some() {
            CODE_SKIP_TITLED
        } else {
            CODE_SKIP
        },
    );
    code_head(w, title, &language_label(language));
    w.raw("<div class=\"os-code-body\"><pre><code");
    if let Some(lang) = language {
        w.attr("class", &format!("language-{lang}"));
    }
    w.raw("><div>");
    code_text(w, &text);
    w.raw("</div></code></pre>");
    if lines {
        line_numbers(w, &text, Wrap::from(wrap));
    }
    w.raw("</div>");
    w.end_view("div", "div");
}

/// The language only when it passes the schema pattern again: it becomes one `language-…` class token, never a
/// selector, URL or path.
fn checked_language(n: &Node) -> Option<&str> {
    let ok = |v: &&Value| attrs::attr_ok("codeBlock", "language", v);
    n.attrs.get("language").filter(ok).and_then(Value::as_str)
}

/// An empty `title` is not shown (the label stands in), so only it rides as `data-title`.
const CODE_SKIP: &[&str] = &["language", "wrap", "lineNumbers"];
const CODE_SKIP_TITLED: &[&str] = &["language", "wrap", "lineNumbers", "title"];

/// Language ids whose label is not the id capitalised (the editor's `languageLabel`).
const LANGUAGES: &[(&str, &str)] = &[
    ("cpp", "C++"),
    ("csharp", "C#"),
    ("cmake", "CMake"),
    ("graphql", "GraphQL"),
    ("javascript", "JavaScript"),
    ("latex", "LaTeX"),
    ("matlab", "MATLAB"),
    ("objectivec", "Objective-C"),
    ("ocaml", "OCaml"),
    ("powershell", "PowerShell"),
    ("protobuf", "Protocol Buffers"),
    ("shell", "Shell session"),
    ("typescript", "TypeScript"),
    ("x86asm", "x86 Assembly"),
];
const UPPER: &[&str] = &[
    "css", "html", "ini", "json", "php", "scss", "sql", "toml", "vhdl", "xml", "yaml",
];

fn language_label(id: Option<&str>) -> String {
    let Some(id) = id.filter(|i| !i.is_empty()) else {
        return "Plain text".into();
    };
    if let Some((_, label)) = LANGUAGES.iter().find(|(k, _)| *k == id) {
        return (*label).into();
    }
    if UPPER.contains(&id) {
        return id.to_uppercase();
    }
    let mut chars = id.chars();
    chars
        .next()
        .map_or_default(|c| c.to_uppercase().chain(chars).collect())
}

/// `div.os-code-head > span.os-code-title (+ span.os-code-lang) + span.os-code-actions` (its buttons are chrome).
fn code_head(w: &mut W<'_>, title: Option<&str>, label: &str) {
    w.raw("><div class=\"os-code-head\"><span class=\"os-code-title\">");
    w.text(title.unwrap_or(label));
    w.raw("</span>");
    if title.is_some() {
        w.raw("<span class=\"os-code-lang\">");
        w.text(label);
        w.raw("</span>");
    }
    w.raw("<span class=\"os-code-actions\"></span></div>");
}

flag! {
    /// Whether a code block wraps its lines.
    enum Wrap { On, Off }
}

/// One span per line: a space, or the line itself when wrapping (so a wrapped line's number spans its height).
fn line_numbers(w: &mut W<'_>, text: &str, wrap: Wrap) {
    w.raw("<div class=\"os-code-lines\" aria-hidden=\"true\">");
    for line in text.split('\n') {
        w.raw("<span>");
        w.text(if wrap == Wrap::On && !line.is_empty() {
            line
        } else {
            " "
        });
        w.raw("</span>");
    }
    w.raw("</div>");
}

/// Code-like text plus `ProseMirror`'s trailing break when it is empty or ends in a newline.
pub(super) fn code_text(w: &mut W<'_>, text: &str) {
    w.text(text);
    if text.is_empty() || text.ends_with('\n') {
        w.raw(inline::TRAILING_BREAK);
    }
}
