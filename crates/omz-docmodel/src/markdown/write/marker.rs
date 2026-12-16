//! The markers of a render read (`crate::render`) as HTML comments. A comment opening a line would start an HTML
//! block, so an inline one never opens a line: a carrier goes in front of it, or it joins the line before.
use crate::render::marker::{self, MD_UNKNOWN};

/// The lines of a block marker.
pub(super) fn block(kind: &str) -> Option<Vec<String>> {
    marker::md_block(kind).map(|line| vec![line.to_string()])
}

/// The markdown of an inline marker.
pub(super) fn inline(kind: &str) -> Option<&'static str> {
    marker::is_inline(kind).then_some(MD_UNKNOWN)
}

/// Textblock lines whose first line opens with a comment (only a marker can: text escapes `<!`).
pub(super) fn opens_comment(lines: &[String]) -> bool {
    lines.first().is_some_and(|l| l.starts_with("<!--"))
}

/// Joins each line that opens with a comment to the line before, the hard break written as `<br>` instead of `\`.
pub(super) fn join_breaks(lines: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    for line in lines {
        match out.last_mut() {
            Some(prev) if line.starts_with("<!--") => {
                if prev.ends_with('\\') {
                    prev.pop();
                }
                prev.push_str("<br>");
                prev.push_str(&line);
            }
            _ => out.push(line),
        }
    }
    out
}
