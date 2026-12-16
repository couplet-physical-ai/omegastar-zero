//! What an upload is: its served type, its natural pixel size and a safe display filename.
//! Sniffed images win over any declared type, and types a browser could render or run are refused.

use omz_docmodel::sniff::{self, ImageKind};

pub const OCTETS: &str = "application/octet-stream";
const MAX_FILENAME_CHARS: usize = 255;
const MAX_TYPE_CHARS: usize = 127;
const DEFAULT_NAME: &str = "file";

/// The stored type and size of an upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Typed {
    pub mime: String,
    pub width: Option<i32>,
    pub height: Option<i32>,
}

/// Image bytes are their sniffed type whatever was declared; anything else keeps a harmless declared type.
pub fn classify(bytes: &[u8], declared: Option<&str>) -> Typed {
    let kind = sniff::image_kind(bytes);
    if kind == ImageKind::None {
        return Typed {
            mime: declared_type(declared),
            width: None,
            height: None,
        };
    }
    let size = sniff::dimensions(bytes, kind);
    let pixels = |value: u32| i32::try_from(value).ok();
    Typed {
        mime: sniff::mime(kind).to_owned(),
        width: size.and_then(|(width, _)| pixels(width)),
        height: size.and_then(|(_, height)| pixels(height)),
    }
}

/// The declared `type/subtype` (lower-cased, parameters dropped), or octet-stream when absent, malformed or active.
pub fn declared_type(declared: Option<&str>) -> String {
    let essence = declared
        .and_then(|value| value.split(';').next())
        .map(|value| value.trim().to_ascii_lowercase());
    match essence {
        Some(media) if is_media_type(&media) && !is_active(&media) => media,
        Some(_) | None => OCTETS.to_owned(),
    }
}

fn is_media_type(value: &str) -> bool {
    value.len() <= MAX_TYPE_CHARS
        && value
            .split_once('/')
            .is_some_and(|(kind, sub)| is_token(kind) && is_token(sub))
}

fn is_token(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
}

/// Types a browser could draw or run: images (only sniffed bytes may claim one), HTML, XML/SVG and scripts.
fn is_active(value: &str) -> bool {
    let (kind, sub) = value.split_once('/').unwrap_or((value, ""));
    kind == "image"
        || sub.contains("html")
        || sub == "xml"
        || sub.ends_with("+xml")
        || sub.contains("javascript")
        || sub.contains("ecmascript")
}

/// A display name: the last path segment, control characters dropped, trimmed, at most 255 characters.
pub fn filename(raw: Option<&str>) -> String {
    let base = raw
        .unwrap_or_default()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default();
    let clean: String = base.chars().filter(|ch| !ch.is_control()).collect();
    let name: String = clean.trim().chars().take(MAX_FILENAME_CHARS).collect();
    let name = name.trim_end();
    if name.is_empty() || name == "." || name == ".." {
        return DEFAULT_NAME.to_owned();
    }
    name.to_owned()
}

/// Served inline: raster images only (never SVG, which can run script).
pub fn inline(mime: &str) -> bool {
    matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    )
}

#[cfg(test)]
mod tests {
    use super::{OCTETS, Typed, classify, declared_type, filename, inline};

    const PNG_1X2: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, b'I', b'H', b'D', b'R', 0, 0,
        0, 1, 0, 0, 0, 2, 8, 6, 0, 0, 0, 0, 0, 0, 0,
    ];

    #[test]
    fn sniffed_images_win_and_active_types_are_refused() {
        assert_eq!(
            classify(PNG_1X2, Some("text/html")),
            Typed {
                mime: "image/png".to_owned(),
                width: Some(1),
                height: Some(2)
            }
        );
        assert_eq!(classify(b"<svg/>", Some("image/svg+xml")).mime, OCTETS);
        assert_eq!(
            classify(b"hi", Some("Text/Plain; charset=utf-8")).mime,
            "text/plain"
        );
        for active in [
            "text/html",
            "application/xhtml+xml",
            "text/xml",
            "application/xml",
            "text/javascript",
            "application/ecmascript",
            "image/png",
        ] {
            assert_eq!(declared_type(Some(active)), OCTETS, "{active}");
        }
        for bad in [
            "",
            "text",
            "text/",
            "/x",
            "te xt/plain",
            &format!("a/{}", "b".repeat(126)),
        ] {
            assert_eq!(declared_type(Some(bad)), OCTETS, "{bad}");
        }
        assert_eq!(
            declared_type(Some(&format!("a/{}", "b".repeat(125)))),
            format!("a/{}", "b".repeat(125))
        );
        assert_eq!(declared_type(Some("application/pdf")), "application/pdf");
        assert_eq!(declared_type(None), OCTETS);
    }

    #[test]
    fn filenames_are_the_last_clean_segment() {
        assert_eq!(filename(Some("../private.txt")), "private.txt");
        assert_eq!(filename(Some("C:\\x\\report.pdf")), "report.pdf");
        assert_eq!(filename(Some(" a\u{7}b.txt ")), "ab.txt");
        for empty in [
            None,
            Some(""),
            Some("dir/"),
            Some(".."),
            Some("."),
            Some(" "),
        ] {
            assert_eq!(filename(empty), "file", "{empty:?}");
        }
        let long = format!("{}.txt", "é".repeat(300));
        assert_eq!(filename(Some(&long)).chars().count(), 255);
        assert_eq!(
            filename(Some(&format!("{} x", "a".repeat(254)))),
            "a".repeat(254)
        );
    }

    #[test]
    fn only_raster_images_are_inline() {
        for yes in ["image/png", "image/jpeg", "image/gif", "image/webp"] {
            assert!(inline(yes), "{yes}");
        }
        for no in ["image/svg+xml", "text/plain", OCTETS] {
            assert!(!inline(no), "{no}");
        }
    }
}
