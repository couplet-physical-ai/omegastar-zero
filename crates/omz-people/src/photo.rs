use omz_core::{Error, Result};
use uuid::Uuid;

pub(crate) const MAX_PHOTO_BYTES: usize = 5 * 1024 * 1024;

pub(crate) fn validate_photo(content_type: &str, bytes: &[u8]) -> Result<()> {
    if !matches!(content_type, "image/png" | "image/jpeg" | "image/webp") {
        return Err(Error::field(
            "invalid_photo_type",
            "file",
            "Choose a PNG, JPEG or WebP image",
        ));
    }
    if bytes.is_empty() || bytes.len() > MAX_PHOTO_BYTES {
        return Err(Error::field(
            "invalid_photo_size",
            "file",
            "Choose an image of at most 5 MB",
        ));
    }
    Ok(())
}

pub(crate) fn initials_svg(name: &str) -> Vec<u8> {
    let initials: String = name
        .split_whitespace()
        .filter_map(|part| part.chars().next())
        .take(2)
        .flat_map(char::to_uppercase)
        .collect();
    let text = if initials.is_empty() {
        "?"
    } else {
        initials.as_str()
    };
    let escaped = escape_xml(text);
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"128\" height=\"128\" viewBox=\"0 0 128 128\"><rect width=\"128\" height=\"128\" fill=\"#e5e7eb\"/><text x=\"64\" y=\"68\" dominant-baseline=\"middle\" text-anchor=\"middle\" font-family=\"sans-serif\" font-size=\"48\" fill=\"#374151\">{escaped}</text></svg>"
    )
    .into_bytes()
}

pub(crate) fn etag(id: Uuid, version: i32) -> String {
    format!("\"{id}-{version}\"")
}

fn escape_xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg(test)]
mod tests {
    use super::{MAX_PHOTO_BYTES, etag, initials_svg, validate_photo};
    use omz_core::Error;
    use uuid::Uuid;

    #[test]
    fn accepts_supported_photo_types_within_the_size_limit() {
        assert_eq!(MAX_PHOTO_BYTES, 5 * 1024 * 1024);
        for content_type in ["image/png", "image/jpeg", "image/webp"] {
            assert!(validate_photo(content_type, &[1, 2, 3]).is_ok());
        }
        assert!(matches!(
            validate_photo("image/gif", &[1]),
            Err(Error::Invalid {
                code: "invalid_photo_type",
                fields,
                ..
            }) if fields.contains_key("file")
        ));
        assert!(matches!(
            validate_photo("image/png", &[]),
            Err(Error::Invalid {
                code: "invalid_photo_size",
                fields,
                ..
            }) if fields.contains_key("file")
        ));
        let max_size = vec![0; MAX_PHOTO_BYTES];
        assert!(validate_photo("image/png", &max_size).is_ok());
        let oversized = vec![0; MAX_PHOTO_BYTES + 1];
        assert!(matches!(
            validate_photo("image/png", &oversized),
            Err(Error::Invalid {
                code: "invalid_photo_size",
                fields,
                ..
            }) if fields.contains_key("file")
        ));
    }

    #[test]
    fn generated_initials_escape_svg_text_and_etags_change_with_versions() {
        let svg = String::from_utf8(initials_svg("<Ada Lovelace")).expect("SVG is valid UTF-8");
        assert!(svg.contains("<svg"));
        assert!(svg.contains("&lt;L"));
        let empty_name = String::from_utf8(initials_svg("")).expect("SVG is valid UTF-8");
        assert!(empty_name.contains(">?</text>"));
        let id = Uuid::now_v7();
        assert_eq!(etag(id, 1), format!("\"{id}-1\""));
        assert_ne!(etag(id, 1), etag(id, 2));
    }
}
