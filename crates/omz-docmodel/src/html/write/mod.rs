// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Document → static HTML in the structure of the editor's `DocStatic` (see `DIFFERENCES.md`). Every text and
//! attribute value is escaped; URLs from the document are re-checked against the schema's schemes.
mod blocks;
mod code;
mod css;
mod embed;
pub(super) mod image;
mod inline;
mod marker;
mod media;
mod table;
mod views;

use super::HtmlOpts;
use super::tags::kebab;
use crate::attrs;
use crate::attrs::Relative;
use crate::attrs::url_allowed;
use crate::model::{Doc, Node};
use crate::schema::schema;
use serde_json::Value;

const ATTACHMENT_URL: &str = "/api/v1/docs/attachments/{id}/content";

pub(super) fn render(doc: &Doc, opts: &HtmlOpts) -> String {
    let mut w = W {
        out: String::with_capacity(4096),
        opts,
        doc,
        toc: views::Toc::default(),
    };
    if opts.standalone {
        css::head(&mut w.out, opts.title.as_deref());
    }
    w.raw("<div class=\"os-doc os-doc--");
    w.raw(opts.width.as_str());
    w.raw("\" data-static=\"true\"><div><div class=\"os-doc-body\">");
    for b in doc.blocks() {
        w.block(b);
    }
    w.raw("</div></div></div>");
    if opts.standalone {
        w.raw("</body></html>\n");
    }
    w.out
}

struct W<'a> {
    out: String,
    opts: &'a HtmlOpts,
    doc: &'a Doc,
    toc: views::Toc,
}

impl W<'_> {
    fn block(&mut self, n: &Node) {
        match blocks::renderer(&n.kind) {
            Some(render) => render(self, n),
            None if marker::is_block(&n.kind) => marker::block(self, n),
            None => n.content.iter().for_each(|c| self.block(c)),
        }
    }

    fn children(&mut self, n: &Node) {
        n.content.iter().for_each(|c| self.block(c));
    }

    fn raw(&mut self, s: &str) {
        self.out.push_str(s);
    }

    fn text(&mut self, s: &str) {
        escape(&mut self.out, s);
    }

    fn attr(&mut self, name: &str, value: &str) {
        self.out.push(' ');
        self.out.push_str(name);
        self.out.push_str("=\"");
        escape(&mut self.out, value);
        self.out.push('"');
    }

    fn attr_opt(&mut self, name: &str, value: Option<&str>) {
        if let Some(v) = value {
            self.attr(name, v);
        }
    }

    /// `data-block-id` (+ `id="b-…"` with `anchors`; headings write their own `h-` id).
    fn block_id(&mut self, n: &Node) {
        let Some(id) = n.block_id() else { return };
        self.attr("data-block-id", id);
        if self.opts.anchors && n.kind != "heading" {
            self.attr("id", &format!("b-{id}"));
        }
    }

    /// Every non-default attr except `blockId` and `skip` (shown exactly by the markup) as a kebab-case `data-*`.
    fn data_attrs(&mut self, n: &Node, skip: &[&str]) {
        let Some((_, spec)) = schema().node(&n.kind) else {
            return;
        };
        for a in &spec.attrs {
            let v = n.attrs.get(&a.name).filter(|v| !v.is_null());
            let shown =
                a.name != "blockId" && !a.strip_on_write && !skip.contains(&a.name.as_str());
            let Some(v) = v.filter(|_| shown) else {
                continue;
            };
            if *v != a.default {
                self.attr(&format!("data-{}", kebab(&a.name)), &value_text(v));
            }
        }
    }

    /// Opens a node view: `<outer class="node-<type> os-node"><tag class="…"` (the caller adds attributes and `>`).
    fn view(&mut self, outer: &str, n: &Node, tag: &str, class: &str) {
        self.raw("<");
        self.raw(outer);
        self.raw(" class=\"node-");
        self.text(&n.kind);
        self.raw(" os-node\"><");
        self.raw(tag);
        self.attr("class", class);
    }

    fn end_view(&mut self, outer: &str, tag: &str) {
        for t in [tag, outer] {
            self.raw("</");
            self.raw(t);
            self.raw(">");
        }
    }

    /// `href` plus `target`/`rel` (as the editor's link mark) when the document's URL passes `kind.attr`'s rule.
    fn link(&mut self, url: &str, kind: &str, attr: &str) -> bool {
        if !doc_url_ok(kind, attr, url) {
            return false;
        }
        self.attr("href", url);
        self.raw(" target=\"_blank\" rel=\"noopener noreferrer nofollow\"");
        true
    }

    /// `href` for an internal URL built from options (pages, attachments, entities): also a same-site path.
    fn href_local(&mut self, url: &str) {
        if local_url_ok(url) {
            self.attr("href", url);
        }
    }

    fn base(&self) -> &str {
        self.opts
            .base_url
            .as_deref()
            .unwrap_or("")
            .trim_end_matches('/')
    }

    /// A document's same-origin path (`/d/…`) on `base_url` when one is set; fragments and absolute URLs as stored.
    fn on_base(&self, href: &str) -> String {
        let full = format!("{}{href}", self.base());
        let rebase = href.starts_with('/') && !self.base().is_empty() && local_url_ok(&full);
        if rebase { full } else { href.to_string() }
    }

    /// `{base}/d/{pageId}` (+ `#b-{target}`).
    fn page_url(&self, page: &str, target: Option<&str>) -> String {
        let target = target.map_or_default(|t| format!("#b-{t}"));
        format!("{}/d/{page}{target}", self.base())
    }

    fn attachment_url(&self, id: &str) -> String {
        self.opts
            .attachment_url
            .as_deref()
            .unwrap_or(ATTACHMENT_URL)
            .replace("{id}", id)
    }

    fn page_title(&self, page_id: &str) -> Option<String> {
        self.opts.page_title.as_ref().and_then(|f| f(page_id))
    }
}

/// A URL from the document re-checked by the rule of attr `attr` of node or mark `kind`.
fn doc_url_ok(kind: &str, attr: &str, url: &str) -> bool {
    attrs::url_ok_for(kind, attr, url)
}

/// An http(s)/omegastar URL or a same-site path or fragment, built from options (pages, files, entities).
fn local_url_ok(url: &str) -> bool {
    url_allowed(
        url,
        &["http", "https", "omegastar"].map(String::from),
        Relative::Allowed,
    )
}

/// A same-site path (`/d/…`, not `//`), from options rather than the document.
fn site_relative(url: &str) -> bool {
    url.starts_with('/') && url_allowed(url, &[], Relative::Allowed)
}

fn value_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(value_text).collect::<Vec<_>>().join(","),
        other @ (Value::Null | Value::Bool(_) | Value::Number(_) | Value::Object(_)) => {
            other.to_string()
        }
    }
}

/// A positive integer attr (`2.0` counts, like the editor's `posInt`): the only numbers that reach a style.
fn int(n: &Node, key: &str) -> Option<u64> {
    let v = n.attrs.get(key)?;
    let whole = |f: &f64| f.fract() == 0.0 && (1.0..=MAX_SAFE).contains(f);
    v.as_u64()
        .or_else(|| v.as_f64().filter(whole).map(attrs::float_to_u64))
        .filter(|v| *v > 0)
}

/// `Number.MAX_SAFE_INTEGER`, the largest size the schema accepts.
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// Escapes `& < > " '` for text and double-quoted attribute values.
pub(super) fn escape(out: &mut String, s: &str) {
    let mut last = 0;
    for (i, b) in s.bytes().enumerate() {
        let rep = match b {
            b'&' => "&amp;",
            b'<' => "&lt;",
            b'>' => "&gt;",
            b'"' => "&quot;",
            b'\'' => "&#39;",
            _ => continue,
        };
        out.push_str(s.get(last..i).unwrap_or_default());
        out.push_str(rep);
        last = i + 1;
    }
    out.push_str(s.get(last..).unwrap_or_default());
}
