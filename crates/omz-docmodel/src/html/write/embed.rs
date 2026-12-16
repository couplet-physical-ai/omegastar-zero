//! Embeds, click-to-load and never an iframe (the editor's `EmbedView` before a click). Players keep the frame-size
//! poster and the foot; documents, sheets and designs are a compact row. Label and ratio come from the provider.
use super::{W, doc_url_ok, int};
use crate::model::Node;
use crate::urls::site;

/// The editor's `embedInfo.ts`: provider, label, frame height / width, player (`video`).
const EMBEDS: &[(&str, &str, f64, bool)] = &[
    ("youtube", "YouTube", 9.0 / 16.0, true),
    ("loom", "Loom", 9.0 / 16.0, true),
    ("gdrive", "Google Drive", 9.0 / 16.0, false),
    ("gdocs", "Google Docs", 1.3, false),
    ("gsheets", "Google Sheets", 0.75, false),
    ("gslides", "Google Slides", 9.0 / 16.0 + 0.03, false),
    ("figma", "Figma", 9.0 / 16.0, false),
    ("canvas", "Omega Star canvas", 9.0 / 16.0, false),
];

struct Info {
    label: &'static str,
    ratio: f64,
    video: bool,
}

fn info(provider: Option<&str>) -> Option<Info> {
    let (_, label, ratio, video) = EMBEDS.iter().find(|(p, _, _, _)| Some(*p) == provider)?;
    Some(Info {
        label,
        ratio: *ratio,
        video: *video,
    })
}

/// `div.os-embed[data-provider] > div.os-embed-frame > (row | poster)`, plus the foot for players.
pub fn embed(w: &mut W<'_>, n: &Node) {
    let provider = n.attr_str("provider");
    let info = info(provider);
    let url = n.attr_str("url");
    let row = info.as_ref().zip(url).filter(|(i, _)| !i.video);
    w.view(
        "div",
        n,
        "div",
        if row.is_some() {
            "os-embed is-row"
        } else {
            "os-embed"
        },
    );
    w.attr_opt("data-provider", provider);
    w.block_id(n);
    w.data_attrs(n, &["provider", "url"]);
    w.raw("><div class=\"os-embed-frame\"");
    if let Some((info, url)) = row {
        w.raw(">");
        return row_body(w, info.label, url);
    }
    w.attr("style", &frame_style(n, info.as_ref()));
    w.raw(">");
    poster(w, info.as_ref().map(|i| i.label), url);
    w.raw("</div>");
    if let Some(url) = url {
        foot(w, info.map_or("Embed", |i| i.label), url);
    }
    w.end_view("div", "div");
}

/// A stored height wins, else the provider's ratio as `padding-bottom`.
fn frame_style(n: &Node, info: Option<&Info>) -> String {
    match int(n, "height") {
        Some(h) => format!("height:{h}px"),
        None => format!(
            "padding-bottom:{:.3}%",
            info.map_or(9.0 / 16.0, |i| i.ratio) * 100.0
        ),
    }
}

/// `div.os-embed-row > span.os-embed-row-glyph + span.os-embed-poster-text(b label, span host) +
/// a.os-embed-row-open[href] "Open" + button.os-embed-play "Load"`; closes the frame and the view.
fn row_body(w: &mut W<'_>, label: &str, url: &str) {
    w.raw("<div class=\"os-embed-row\"><span class=\"os-embed-row-glyph\" aria-hidden=\"true\"></span>");
    w.raw("<span class=\"os-embed-poster-text\"><b>");
    w.text(label);
    w.raw("</b><span>");
    w.text(&site(url));
    w.raw("</span></span><a class=\"os-embed-row-open\"");
    if doc_url_ok("embed", "url", url) {
        w.attr("href", url);
    }
    w.raw(">Open</a><button type=\"button\" class=\"os-embed-play\"");
    w.attr("aria-label", &format!("Load {label}"));
    w.raw(">Load</button></div></div>");
    w.end_view("div", "div");
}

/// `div.os-embed-poster > button.os-embed-play[aria-label=Load <label>] > glyph + text (label, host)`.
fn poster(w: &mut W<'_>, label: Option<&str>, url: Option<&str>) {
    let Some(label) = label else {
        return w.raw(
            "<div class=\"os-embed-poster\"><span class=\"os-embed-poster-text\">This embed is not supported</span></div>",
        );
    };
    w.raw("<div class=\"os-embed-poster\"><button type=\"button\" class=\"os-embed-play\"");
    w.attr("aria-label", &format!("Load {label}"));
    w.raw("><span class=\"os-embed-play-glyph\" aria-hidden=\"true\"></span><span class=\"os-embed-poster-text\"><b>");
    w.text(label);
    w.raw("</b><span>");
    w.text(&url.map(site).unwrap_or_default());
    w.raw("</span></span></button></div>");
}

fn foot(w: &mut W<'_>, label: &str, url: &str) {
    w.raw("<div class=\"os-embed-foot\"><span class=\"os-embed-label\">");
    w.text(label);
    w.raw("</span><a");
    if doc_url_ok("embed", "url", url) {
        w.attr("href", url);
    }
    w.raw(">Open </a></div>");
}
