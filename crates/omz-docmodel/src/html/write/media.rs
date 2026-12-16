// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Block media: file and link card (the editor's `views/media.tsx`; images in `image.rs`, embeds in `embed.rs`).
//! URLs come from the document (re-checked) or from options (attachments).
use super::W;
use crate::model::Node;
use crate::urls::site;
use serde_json::Value;

/// The name shown for a nameless file; a file really named so keeps `data-name`.
const UNTITLED: &str = "Untitled file";

/// `div.os-file > span.os-file-icon + span.os-file-text > (span.os-file-name + span.os-file-meta)`, plus the
/// download link when the file is an attachment.
pub(super) fn file(w: &mut W<'_>, n: &Node) {
    let name = n.attr_str("name").unwrap_or("");
    w.view("div", n, "div", "os-file");
    w.block_id(n);
    w.data_attrs(n, if name == UNTITLED { &[] } else { &["name"] });
    w.raw("><span class=\"os-file-icon\" aria-hidden=\"true\"></span><span class=\"os-file-text\"><span class=\"os-file-name\">");
    w.text(if name.is_empty() { UNTITLED } else { name });
    w.raw("</span>");
    let meta = file_meta(n);
    if !meta.is_empty() {
        w.raw("<span class=\"os-file-meta\">");
        w.text(&meta);
        w.raw("</span>");
    }
    w.raw("</span>");
    if let Some(url) = n.attr_str("attachmentId").map(|id| w.attachment_url(id)) {
        download(w, &url, name);
    }
    w.end_view("div", "div");
}

/// `a.os-file-action[href][download]`, empty as in the editor once its icon is dropped; none for a refused URL.
fn download(w: &mut W<'_>, url: &str, name: &str) {
    if !super::local_url_ok(url) {
        return;
    }
    w.raw("<a class=\"os-file-action\"");
    w.attr("href", url);
    w.attr("download", name);
    w.attr("aria-label", &format!("Download {name}"));
    w.raw("></a>");
}

/// `PDF · 121 KB`: the mime subtype and the size, as the editor shows them.
fn file_meta(n: &Node) -> String {
    let ext = n
        .attr_str("mime")
        .and_then(|m| m.rsplit('/').next())
        .map(str::to_uppercase);
    let size = n
        .attrs
        .get("size")
        .and_then(Value::as_f64)
        .map(format_bytes);
    [ext, size]
        .into_iter()
        .flatten()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" · ")
}

/// The editor's `formatBytes` (JS rounding: halves round up).
fn format_bytes(n: f64) -> String {
    if !n.is_finite() {
        return String::new();
    }
    if n < 1024.0 {
        return format!("{n} B");
    }
    let units = ["KB", "MB", "GB", "TB"];
    let mut v = n / 1024.0;
    let mut i = 0;
    while v >= 1024.0 && i < units.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    let unit = units.get(i).copied().unwrap_or("TB");
    if v < 10.0 {
        format!("{:.1} {unit}", (v * 10.0 + 0.5).floor() / 10.0)
    } else {
        format!("{} {unit}", (v + 0.5).floor())
    }
}

/// `div.os-linkcard[data-variant=text] > a[href] > span.os-linkcard-text > span.os-linkcard-site >
/// span.os-linkcard-domain > b` + `span.os-linkcard-title` (the server does not unfurl).
pub(super) fn link_card(w: &mut W<'_>, n: &Node) {
    let url = n.attr_str("url");
    w.view("div", n, "div", "os-linkcard");
    w.raw(" data-variant=\"text\"");
    w.block_id(n);
    w.data_attrs(n, &["url"]);
    w.raw("><a");
    if let Some(url) = url {
        w.link(url, "linkCard", "url");
    }
    w.raw("><span class=\"os-linkcard-text\"><span class=\"os-linkcard-site\"><span class=\"os-linkcard-domain\"><b>");
    w.text(&url.map_or_default(site));
    w.raw("</b></span></span><span class=\"os-linkcard-title\">");
    w.text(url.filter(|u| !u.is_empty()).unwrap_or("Link"));
    w.raw("</span></span></a>");
    w.end_view("div", "div");
}
