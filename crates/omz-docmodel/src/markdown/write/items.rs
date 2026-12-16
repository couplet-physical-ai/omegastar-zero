// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! List, task and decision items: the marker line carries the item's comment, then its first paragraph's text.
use super::inline::{self, Ctx};
use super::{Writer, atoms, family, indented, inert, needs_guard};
use crate::markdown::write::Markers;
use crate::markdown::write::inline::Fence;
use crate::model::Node;
use serde_json::Value;

impl Writer<'_> {
    pub(super) fn list(&self, n: &Node, alt: Markers) -> Vec<String> {
        let start = n.attrs.get("start").and_then(Value::as_u64).unwrap_or(1);
        let mut out = Vec::new();
        for (i, item) in (0u64..).zip(&n.content) {
            let marker = match n.kind.as_str() {
                "orderedList" => {
                    format!(
                        "{}{}",
                        start.saturating_add(i),
                        if alt == Markers::Alt { ')' } else { '.' }
                    )
                }
                _ => (if alt == Markers::Alt { "*" } else { "-" }).to_string(),
            };
            out.extend(self.item(item, &marker));
        }
        out
    }

    fn item(&self, item: &Node, marker: &str) -> Vec<String> {
        let (head, task) = head(item, marker);
        let (first, rest) = match item.content.split_first() {
            Some((p, rest)) if p.kind == "paragraph" => (Some(p), rest),
            _ => (None, &item.content[..]),
        };
        let ids: Vec<&str> = if self.ids {
            [Some(item), first]
                .into_iter()
                .flatten()
                .filter_map(Node::block_id)
                .collect()
        } else {
            Vec::new()
        };
        let comment = atoms::comment(&ids, &first.map_or_default(atoms::hidden_pairs));
        let lines = first.map_or_default(|p| {
            inline::lines(
                &p.content,
                Ctx::Para,
                self.page_title,
                Fence::from(self.fenced),
            )
        });
        let raw = !task && first.is_some_and(|p| inert::raw_unsafe(&p.content, self.page_title));
        let (comment, mut lines) = if raw {
            split(comment, lines)
        } else {
            (guard(comment, &lines), lines)
        };
        if lines.is_empty() && comment.is_none() && !rest.is_empty() {
            lines.push("&nbsp;".into());
        }
        self.item_lines(head, comment, lines, rest, marker.len() + 1)
    }

    pub(super) fn decision(&self, d: &Node) -> Vec<String> {
        let head = if d.attr_str("state") == Some("undecided") {
            "- [ ]"
        } else {
            "- [x]"
        };
        let ids: Vec<&str> = if self.ids {
            d.block_id().into_iter().collect()
        } else {
            Vec::new()
        };
        let lines = inline::lines(
            &d.content,
            Ctx::Para,
            self.page_title,
            Fence::from(self.fenced),
        );
        let comment = guard(atoms::comment(&ids, &[]), &lines);
        self.item_lines(head.to_string(), comment, lines, &[], 2)
    }

    /// `head [comment] first-line`, the paragraph's other lines and the item's other blocks, indented by `width`.
    #[expect(
        clippy::too_many_arguments,
        reason = "each argument is an independent input; a struct would only rename them"
    )]
    fn item_lines(
        &self,
        head: String,
        comment: Option<String>,
        lines: Vec<String>,
        rest: &[Node],
        width: usize,
    ) -> Vec<String> {
        let indent = " ".repeat(width);
        let mut first = head;
        let mut lines = lines.into_iter();
        for part in comment.into_iter().chain(lines.next()) {
            first.push(' ');
            first.push_str(&part);
        }
        let mut out = vec![first];
        out.extend(indented(&indent, lines.collect()));
        let mut prev: Option<&Node> = None;
        let mut alt = false;
        for b in rest {
            alt = prev.is_some_and(|p| family(p).is_some() && family(p) == family(b)) && !alt;
            if prev.is_some() || !interrupts(b) {
                out.push(String::new());
            }
            out.extend(indented(&indent, self.block(b, Markers::from(alt))));
            prev = Some(b);
        }
        out
    }
}

/// The marker with a task box when the item has one (its comment then follows the box, so it is inline HTML).
fn head(item: &Node, marker: &str) -> (String, bool) {
    match item.attrs.get("checked") {
        Some(Value::Bool(true)) => (format!("{marker} [x]"), true),
        Some(Value::Bool(false)) => (format!("{marker} [ ]"), true),
        _ => (marker.to_string(), false),
    }
}

/// A comment in front of item text that would otherwise read as a link reference definition or an HTML block.
fn guard(comment: Option<String>, lines: &[String]) -> Option<String> {
    comment.or_else(|| needs_guard(lines).then(|| atoms::NOOP.to_string()))
}

/// After `- <!-- … -->` `CommonMark` reads the rest of the line as raw HTML: text that could hold a tag starts on the
/// next line instead (the reader drops that line break), behind the guard when it must not open a line.
fn split(comment: Option<String>, mut lines: Vec<String>) -> (Option<String>, Vec<String>) {
    if needs_guard(&lines)
        && let Some(l) = lines.first_mut()
    {
        l.insert_str(0, inert::GUARD);
    }
    match comment {
        Some(c) if !lines.is_empty() => {
            lines.insert(0, c);
            (None, lines)
        }
        c => (c, lines),
    }
}

/// A list that may follow a list item's paragraph without a blank line (an empty first item would read as a
/// setext underline or paragraph text).
fn interrupts(b: &Node) -> bool {
    let first_empty = b
        .content
        .first()
        .and_then(|i| i.content.first())
        .is_none_or(|p| p.content.is_empty());
    let kind_ok = match b.kind.as_str() {
        "bulletList" | "taskList" => true,
        "orderedList" => b.attrs.get("start").and_then(Value::as_u64).unwrap_or(1) == 1,
        _ => false,
    };
    kind_ok && !first_empty
}
