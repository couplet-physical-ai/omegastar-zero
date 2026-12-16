// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! URL helpers: scheme detection (the editor's scheme regex; the full rule is `attrs::url_allowed`), hosts, embed
//! providers.

use serde::Serialize;

/// What a format read (markdown, HTML) refused instead of failing: counted, never silent.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct ReadNotes {
    /// Each URL a reader refused (link, image, embed, link card), as checked, in reading order.
    pub refused_urls: Vec<String>,
}

/// A URL as every format reader (markdown, HTML, Confluence) checks it: without surrounding ASCII whitespace and
/// U+00A0 (the paste trim); the rest is stored as written, never percent-encoded, and the URL rule alone decides.
pub(crate) fn as_written(raw: &str) -> &str {
    raw.trim_matches(|c: char| c.is_ascii_whitespace() || c == '\u{a0}')
}

/// [`as_written`] (pasted HTML and Confluence callers; one trim for every reader).
pub(crate) fn as_written_pasted(raw: &str) -> &str {
    as_written(raw)
}

/// Placeholder and note texts are capped at this many characters.
const PLACEHOLDER_MAX: usize = 200;

/// What a refused URL may show of itself: `scheme://host` for a web URL, else `scheme:`; never its userinfo,
/// port, path, query, fragment or payload (`data:`, `blob:`, `javascript:`).
pub(crate) fn target(url: &str) -> String {
    let Some(sc) = scheme(url) else {
        return String::from("(no scheme)");
    };
    match safe_host(url, &sc) {
        Some(h) => format!("{sc}://{h}"),
        None => format!("{sc}:"),
    }
}

/// The host of an http(s), ftp or omegastar URL without userinfo and port, when it is a plain host name.
fn safe_host(url: &str, sc: &str) -> Option<String> {
    if !matches!(sc, "http" | "https" | "ftp" | "omegastar") {
        return None;
    }
    let rest = url.get(sc.len() + 1..)?.strip_prefix("//")?;
    let authority = rest.split(['/', '?', '#', '\\']).next()?;
    let host = authority.rsplit('@').next()?;
    let host = host
        .rsplit_once(':')
        .map_or(host, |(h, _)| h)
        .to_lowercase();
    let plain = host
        .chars()
        .all(|c| c.is_alphanumeric() || c == '.' || c == '-');
    (plain && !host.is_empty() && host.chars().count() <= 100).then_some(host)
}

/// The text a refused image leaves without alt text: `Image from host.example (link removed)`.
pub(crate) fn removed_image(url: &str) -> String {
    let host = scheme(url).and_then(|sc| safe_host(url, &sc));
    cap(host.map_or_else(
        || "Image (link removed)".into(),
        |h| format!("Image from {h} (link removed)"),
    ))
}

/// The text a refused card or embed leaves without a title: `Link to host.example (removed)`.
pub(crate) fn removed_link(url: &str) -> String {
    let host = scheme(url).and_then(|sc| safe_host(url, &sc));
    cap(host.map_or_else(
        || "Link (removed)".into(),
        |h| format!("Link to {h} (removed)"),
    ))
}

/// `s` cut to [`PLACEHOLDER_MAX`] characters.
pub(crate) fn cap(s: String) -> String {
    if s.chars().count() <= PLACEHOLDER_MAX {
        s
    } else {
        s.chars().take(PLACEHOLDER_MAX).collect()
    }
}

/// A visible title that may stand for a refused URL: not empty, and not the URL (or any URL) itself.
pub(crate) fn safe_title(title: &str, url: &str) -> Option<String> {
    let t = title.trim();
    let url_like = t.contains(url) || scheme(t).is_some() || t.contains("://");
    (!t.is_empty() && !url_like).then(|| cap(t.to_string()))
}

/// Embed providers and how a URL proves it belongs to one: (provider, host, path prefix).
const EMBED_HOSTS: &[(&str, &str, &str)] = &[
    ("youtube", "youtube.com", ""),
    ("youtube", "youtu.be", ""),
    ("youtube", "youtube-nocookie.com", ""),
    ("loom", "loom.com", ""),
    ("gdocs", "docs.google.com", "/document/"),
    ("gsheets", "docs.google.com", "/spreadsheets/"),
    ("gslides", "docs.google.com", "/presentation/"),
    ("gdrive", "drive.google.com", ""),
    ("figma", "figma.com", ""),
    ("canvas", "omz.example.com", "/c/"),
    ("canvas", "omz.example.com", "/app/canvas"),
];

/// The lowercased scheme when the URL starts with `[a-z][a-z0-9+.-]*:` (JS `/^([a-z][a-z0-9+.-]*):/i`).
pub(crate) fn scheme(url: &str) -> Option<String> {
    let end = url.find(':')?;
    let s = url.get(..end).unwrap_or_default();
    let valid = s.starts_with(|c: char| c.is_ascii_alphabetic())
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    valid.then(|| s.to_ascii_lowercase())
}

/// The lowercased host of an absolute `scheme://host/...` URL (no userinfo allowed).
pub(crate) fn host(url: &str) -> Option<String> {
    let rest = url.split_once("://")?.1;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let h = match authority.rsplit_once(':') {
        Some((h, port)) if port.chars().all(|c| c.is_ascii_digit()) => h,
        _ => authority,
    };
    Some(h.to_ascii_lowercase())
}

/// The host without `www.` as views show it (the editor's `hostOf`); the URL itself when it has no host.
pub(crate) fn site(url: &str) -> String {
    match host(url) {
        Some(h) => h
            .strip_prefix("www.")
            .map_or_else(|| h.clone(), String::from),
        None => url.to_string(),
    }
}

/// The path of an absolute URL (`/` when empty).
fn path(url: &str) -> &str {
    let rest = url.split_once("://").map_or("", |(_, r)| r);
    let start = rest.find('/').unwrap_or(rest.len());
    let p = rest.get(start..).unwrap_or_default();
    let end = p.find(['?', '#']).unwrap_or(p.len());
    if p.is_empty() {
        "/"
    } else {
        p.get(..end).unwrap_or_default()
    }
}

/// The embed provider for an https URL on an allow-listed host, or `None`.
pub(crate) fn embed_provider(url: &str) -> Option<&'static str> {
    if scheme(url).as_deref() != Some("https") {
        return None;
    }
    let h = host(url)?;
    let p = path(url);
    EMBED_HOSTS
        .iter()
        .find(|(_, host, prefix)| {
            (h == *host || h.ends_with(&format!(".{host}"))) && p.starts_with(prefix)
        })
        .map(|(provider, _, _)| *provider)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schemes_and_providers() {
        assert_eq!(scheme("JavaScript:x").as_deref(), Some("javascript"));
        assert_eq!(scheme("/a:b"), None);
        assert_eq!(scheme("a#b:c"), None);
        assert_eq!(
            embed_provider("https://www.youtube.com/watch?v=1"),
            Some("youtube")
        );
        assert_eq!(
            embed_provider("https://docs.google.com/spreadsheets/d/1"),
            Some("gsheets")
        );
        assert_eq!(embed_provider("http://www.youtube.com/watch?v=1"), None);
        assert_eq!(embed_provider("https://evil-youtube.com/x"), None);
        assert_eq!(embed_provider("https://youtube.com.evil.io/x"), None);
        assert_eq!(embed_provider("https://user@youtube.com/x"), None);
    }
}
