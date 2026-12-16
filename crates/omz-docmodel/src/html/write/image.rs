// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Images (the editor's `views/media.tsx` `ImageView`): nothing loads from a third party. An attachment is an
//! `<img>` of the attachment URL, an https `src` one through `image_proxy`, else the pending box links the original.
use super::{W, doc_url_ok, int, site_relative};
use crate::attrs::Relative;
use crate::attrs::url_allowed;
use crate::model::Node;
use crate::urls::site;

/// What the frame shows.
enum Body {
    /// A Docs URL (attachment or proxied image).
    Img(String),
    /// An https image the host has not proxied: host name and an "Open original" link.
    Pending(String),
    Missing,
}

/// `figure.os-image[data-align] > div.os-image-frame[style=width:Npx] > (img | pending | missing)` + caption.
pub(super) fn image(w: &mut W<'_>, n: &Node) {
    let body = body(w, n);
    let caption = n.attr_str("caption").filter(|c| !c.is_empty());
    let mut skip = shown_attrs(n, &body);
    skip.extend(caption.map(|_| "caption"));
    w.view("div", n, "figure", "os-image");
    w.attr("data-align", n.attr_str("align").unwrap_or("center"));
    w.block_id(n);
    w.data_attrs(n, &skip);
    w.raw("><div class=\"os-image-frame\"");
    let bleed = matches!(n.attr_str("align"), Some("wide" | "full"));
    if let Some(px) = int(n, "width")
        .filter(|_| !bleed)
        .or_else(|| int(n, "naturalWidth"))
    {
        w.attr("style", &format!("width:{px}px"));
    }
    w.raw(">");
    match &body {
        Body::Img(src) => img(w, n, src),
        Body::Pending(src) => pending(w, n, src),
        Body::Missing => missing(w, n),
    }
    w.raw("</div>");
    if let Some(caption) = caption {
        w.raw("<figcaption>");
        w.text(caption);
        w.raw("</figcaption>");
    }
    w.end_view("div", "figure");
}

/// The attachment URL; else an https `src` through the proxy when it answers another URL; else pending or missing.
fn body(w: &W<'_>, n: &Node) -> Body {
    if let Some(id) = n.attr_str("attachmentId") {
        let url = w.attachment_url(id);
        return if own_src(&url) {
            Body::Img(url)
        } else {
            Body::Missing
        };
    }
    let Some(src) = n.attr_str("src").filter(|s| https(s)) else {
        return Body::Missing;
    };
    let proxied = w
        .opts
        .image_proxy
        .as_ref()
        .and_then(|p| p(src))
        .filter(|p| p != src && own_src(p));
    match proxied {
        Some(url) => Body::Img(url),
        None if n.attr_str("blobId").is_none() => Body::Pending(src.to_string()),
        None => Body::Missing,
    }
}

/// The editor's `httpsOnly` on a `src` that passes the schema's rule.
fn https(src: &str) -> bool {
    src.get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
        && doc_url_ok("image", "src", src)
}

/// An https URL or a same-site path (the editor's `safeSrc`), from options: never http, data or javascript.
fn own_src(url: &str) -> bool {
    url_allowed(url, &[String::from("https")], Relative::Refused) || site_relative(url)
}

/// Attrs the markup shows exactly, so they do not ride as `data-*`.
fn shown_attrs(n: &Node, body: &Body) -> Vec<&'static str> {
    let mut skip = vec!["align"];
    match body {
        Body::Img(_) => {
            skip.push("alt");
            skip.extend(
                ["naturalWidth", "naturalHeight"]
                    .into_iter()
                    .filter(|k| int(n, k).is_some()),
            );
        }
        Body::Pending(src) => {
            skip.push("src");
            let alt = n.attr_str("alt").unwrap_or("");
            skip.extend((!alt.is_empty() && alt != pending_label(src)).then_some("alt"));
        }
        Body::Missing => {}
    }
    skip
}

/// The pending box's label without an alt text: `Image from <host>`.
pub(crate) fn pending_label(src: &str) -> String {
    format!("Image from {}", site(src))
}

/// `aspect-ratio: W / H` from the stored natural size, only from positive integers.
fn ratio(n: &Node) -> Option<String> {
    Some(format!(
        "aspect-ratio:{} / {}",
        int(n, "naturalWidth")?,
        int(n, "naturalHeight")?
    ))
}

/// `<img>`, always lazy, with `width`/`height` and the ratio when the size is stored (the editor's `ImageBody`).
fn img(w: &mut W<'_>, n: &Node, src: &str) {
    w.raw("<img");
    w.attr("src", src);
    w.attr("alt", n.attr_str("alt").unwrap_or(""));
    for (attr, key) in [("width", "naturalWidth"), ("height", "naturalHeight")] {
        if let Some(v) = int(n, key) {
            w.attr(attr, &v.to_string());
        }
    }
    if let Some(style) = ratio(n) {
        w.attr("style", &style);
    }
    w.raw(" loading=\"lazy\" decoding=\"async\">");
}

/// `div.os-image-missing.is-pending[role=img] > span.os-image-host + a[href=src] "Open original"` (`ImagePending`).
fn pending(w: &mut W<'_>, n: &Node, src: &str) {
    let alt = n
        .attr_str("alt")
        .filter(|a| !a.is_empty())
        .map_or_else(|| pending_label(src), String::from);
    w.raw("<div class=\"os-image-missing is-pending\" role=\"img\"");
    w.attr("aria-label", &alt);
    w.attr_opt("style", ratio(n).as_deref());
    w.raw("><span class=\"os-image-host\">");
    w.text(&site(src));
    w.raw("</span><a");
    w.attr("href", src);
    w.raw(" rel=\"noopener noreferrer nofollow\" target=\"_blank\">Open original</a></div>");
}

fn missing(w: &mut W<'_>, n: &Node) {
    let alt = n
        .attr_str("alt")
        .filter(|a| !a.is_empty())
        .unwrap_or("Image unavailable");
    w.raw("<div class=\"os-image-missing\" role=\"img\"");
    w.attr("aria-label", alt);
    w.attr_opt("style", ratio(n).as_deref());
    w.raw("><span>Image unavailable</span></div>");
}
