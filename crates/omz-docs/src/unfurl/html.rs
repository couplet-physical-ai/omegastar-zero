//! What a preview reads from a page's head: `<title>`, the description and Open Graph `<meta>` tags. A small scanner
//! over the head bytes; nothing is executed, nothing else is kept.

use std::collections::HashMap;

/// Characters kept of a title, a site name and a summary.
pub const TITLE_CHARS: usize = 200;
pub const SUMMARY_CHARS: usize = 300;

/// Characters kept of a declared image, icon or canonical URL.
pub const URL_CHARS: usize = 2048;
const IMAGE_KEYS: [&str; 5] = [
    "og:image:secure_url",
    "og:image",
    "og:image:url",
    "twitter:image",
    "twitter:image:src",
];

/// A `<link rel="… icon …">`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Icon {
    /// The rel tokens, lower-cased
    pub rel: Vec<String>,
    pub href: String,
    pub sizes: String,
    /// The declared type, lower-cased
    pub kind: String,
}

/// The fields a preview takes from a head.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Head {
    pub title: Option<String>,
    pub description: Option<String>,
    pub site_name: Option<String>,
    pub og_type: Option<String>,
    pub canonical: Option<String>,
    /// The declared preview image, not yet resolved or checked
    pub image: Option<String>,
    pub image_width: Option<String>,
    pub image_height: Option<String>,
    /// Icons in document order
    pub icons: Vec<Icon>,
}

/// True when the bytes from `from` on hold `</head>` or `<body` (any case): the head is over.
pub fn head_ended(body: &[u8], from: usize) -> bool {
    let tail = body.get(from..).unwrap_or_default().to_ascii_lowercase();
    contains(&tail, b"</head") || contains(&tail, b"<body")
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

/// The head fields of `body` (read as UTF-8, invalid bytes replaced).
pub fn head(body: &[u8]) -> Head {
    let text = String::from_utf8_lossy(body);
    let mut metas: HashMap<String, String> = HashMap::new();
    let mut title = None;
    let mut canonical = None;
    let mut icons = Vec::new();
    let mut rest = text.as_ref();
    while let Some(open) = rest.find('<') {
        let Some(after) = rest.get(open + 1..) else {
            break;
        };
        let Some(close) = after.find('>') else { break };
        let tag = after.get(..close).unwrap_or_default();
        rest = after.get(close + 1..).unwrap_or_default();
        let name: String = tag
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '/')
            .collect::<String>()
            .to_ascii_lowercase();
        match name.as_str() {
            "meta" => {
                let attrs = attributes(tag.get(name.len()..).unwrap_or_default());
                let key = attrs.get("property").or_else(|| attrs.get("name"));
                if let (Some(key), Some(content)) = (key, attrs.get("content")) {
                    metas
                        .entry(key.to_ascii_lowercase())
                        .or_insert_with(|| content.clone());
                }
            }
            "link" => {
                let attrs = attributes(tag.get(name.len()..).unwrap_or_default());
                let rel = attrs
                    .get("rel")
                    .map_or_default(|rel| rel.to_ascii_lowercase());
                if rel == "canonical" && canonical.is_none() {
                    canonical = attrs.get("href").cloned();
                }
                icons.extend(icon(&rel, &attrs));
            }
            "title" if title.is_none() => {
                let end = rest
                    .to_ascii_lowercase()
                    .find("</title")
                    .unwrap_or(rest.len());
                title = rest.get(..end).map(str::to_owned);
            }
            "/head" | "body" => break,
            _ => {}
        }
    }
    let pick = |keys: &[&str], chars| {
        keys.iter()
            .find_map(|key| metas.get(*key))
            .map(|value| clip(&decode(value), chars))
            .filter(|value| !value.is_empty())
    };
    Head {
        title: pick(&["og:title", "twitter:title"], TITLE_CHARS).or_else(|| {
            title
                .map(|t| clip(&decode(&t), TITLE_CHARS))
                .filter(|t| !t.is_empty())
        }),
        description: pick(
            &["og:description", "description", "twitter:description"],
            SUMMARY_CHARS,
        ),
        site_name: pick(&["og:site_name"], TITLE_CHARS),
        og_type: pick(&["og:type"], TITLE_CHARS),
        canonical: pick(&["og:url"], URL_CHARS).or(canonical),
        image: pick(&IMAGE_KEYS, URL_CHARS),
        image_width: pick(&["og:image:width"], 16),
        image_height: pick(&["og:image:height"], 16),
        icons,
    }
}

// An icon link: a rel naming `icon` (`icon`, `shortcut icon`, `apple-touch-icon…`) and an href.
fn icon(rel: &str, attrs: &HashMap<String, String>) -> Option<Icon> {
    let tokens: Vec<String> = rel.split_whitespace().map(str::to_owned).collect();
    if !tokens
        .iter()
        .any(|t| t == "icon" || t.starts_with("apple-touch-icon"))
    {
        return None;
    }
    let href = clip(&decode(attrs.get("href")?), URL_CHARS);
    if href.is_empty() {
        return None;
    }
    let attr = |name: &str| attrs.get(name).map_or_default(|v| v.to_ascii_lowercase());
    Some(Icon {
        rel: tokens,
        href,
        sizes: attr("sizes"),
        kind: attr("type"),
    })
}

// `name="value"`, `name='value'` and `name=value` pairs after the tag name, names lower-cased.
fn attributes(tag: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut rest = tag;
    loop {
        rest = rest.trim_start_matches(|c: char| c.is_whitespace() || c == '/');
        if rest.is_empty() {
            return out;
        }
        let name_end = rest
            .find(|c: char| c == '=' || c.is_whitespace() || c == '/')
            .unwrap_or(rest.len());
        let (name, after) = rest.split_at_checked(name_end).unwrap_or((rest, ""));
        let after = after.trim_start();
        let Some(value_part) = after.strip_prefix('=') else {
            rest = after;
            out.entry(name.to_ascii_lowercase())
                .or_insert_with(String::new);
            continue;
        };
        let value_part = value_part.trim_start();
        let quoted = value_part
            .chars()
            .next()
            .filter(|c| *c == '"' || *c == '\'');
        let (value, next) = if let Some(quote) = quoted {
            let inner = value_part.get(1..).unwrap_or_default();
            let end = inner.find(quote).unwrap_or(inner.len());
            (
                inner.get(..end).unwrap_or_default(),
                inner.get(end + 1..).unwrap_or_default(),
            )
        } else {
            let end = value_part
                .find(char::is_whitespace)
                .unwrap_or(value_part.len());
            value_part.split_at_checked(end).unwrap_or((value_part, ""))
        };
        out.entry(name.to_ascii_lowercase())
            .or_insert_with(|| value.to_owned());
        rest = next;
    }
}

// The named and numeric character references a head uses; anything else stays as written.
fn decode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(rest.get(..amp).unwrap_or_default());
        let after = rest.get(amp..).unwrap_or_default();
        let semi = after.get(..12).unwrap_or(after).find(';');
        let decoded =
            semi.and_then(|end| reference(after.get(1..end).unwrap_or_default()).map(|c| (c, end)));
        if let Some((c, end)) = decoded {
            out.push(c);
            rest = after.get(end + 1..).unwrap_or_default();
        } else {
            out.push('&');
            rest = after.get(1..).unwrap_or_default();
        }
    }
    out.push_str(rest);
    out
}

fn reference(name: &str) -> Option<char> {
    let numeric = name
        .strip_prefix("#x")
        .or_else(|| name.strip_prefix("#X"))
        .map(|hex| u32::from_str_radix(hex, 16))
        .or_else(|| name.strip_prefix('#').map(str::parse::<u32>));
    if let Some(code) = numeric {
        return code
            .ok()
            .and_then(char::from_u32)
            .filter(|c| !c.is_control());
    }
    match name {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "nbsp" => Some(' '),
        _ => None,
    }
}

/// `s` on one line (whitespace runs become one space, control characters dropped), at most `chars` characters.
pub fn clip(s: &str, chars: usize) -> String {
    let words: Vec<&str> = s.split_whitespace().collect();
    let line: String = words
        .join(" ")
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    if line.chars().count() <= chars {
        return line;
    }
    let mut cut: String = line.chars().take(chars.saturating_sub(1)).collect();
    cut.push('…');
    cut
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::{Head, attributes, clip, decode, head, head_ended};

    #[test]
    fn heads_give_their_open_graph_fields_first() {
        let page = br#"<!doctype html><html><head>
            <title>Plain &amp; simple</title>
            <meta name="description" content="Meta description">
            <meta property="og:title" content='OG &quot;title&quot;'>
            <META PROPERTY=og:site_name CONTENT=Example>
            <meta property="og:type" content="article" />
            <link rel="Canonical" href="https://example.com/c">
            </head><body><meta property="og:description" content="late"></body>"#;
        assert_eq!(
            head(page),
            Head {
                title: Some("OG \"title\"".to_owned()),
                description: Some("Meta description".to_owned()),
                site_name: Some("Example".to_owned()),
                og_type: Some("article".to_owned()),
                canonical: Some("https://example.com/c".to_owned()),
                ..Head::default()
            }
        );
        let plain = head(b"<html><head><title>\n  Plain &#x41;&#66; &bogus; &\n</title></head>");
        assert_eq!(plain.title.as_deref(), Some("Plain AB &bogus; &"));
        assert_eq!(plain.description, None);
        let og_url = head(br#"<meta property="og:url" content="https://example.com/og"><link rel=canonical href=/x>"#);
        assert_eq!(og_url.canonical.as_deref(), Some("https://example.com/og"));
        assert_eq!(
            head(b"<meta property=\"og:title\" content=\"  \"><title>T</title>")
                .title
                .as_deref(),
            Some("T")
        );
        assert_eq!(head(b"<title></title><meta disabled name=x>").title, None);
        assert_eq!(
            head(b"<meta name='description' content=\"x").description,
            None
        );
    }

    #[test]
    fn heads_end_at_body_or_close() {
        assert!(head_ended(b"<html><head></HEAD>", 0));
        assert!(head_ended(b"xx<BODY>", 0));
        assert!(!head_ended(b"<body>", 1));
        assert!(!head_ended(b"<head><title>", 0));
        assert!(!head_ended(b"", 5));
    }

    #[test]
    fn text_is_decoded_and_clipped() {
        assert_eq!(
            decode("a &lt;b&gt; &apos;c&apos; &nbsp;&#0;&#x110000;"),
            "a <b> 'c'  &#0;&#x110000;"
        );
        assert_eq!(decode("&amp;amp; &ampx"), "&amp; &ampx");
        assert_eq!(clip("  a\n\tb  ", 10), "a b");
        assert_eq!(clip("abcdef", 4), "abc…");
        assert_eq!(clip("abcd", 4), "abcd");
        assert_eq!(clip("a\u{7}b", 4), "ab");
    }

    #[test]
    fn heads_keep_the_first_title_and_only_canonical_links() {
        assert_eq!(
            head(b"<title>One</title><title>Two</title>")
                .title
                .as_deref(),
            Some("One")
        );
        assert_eq!(head(b"<link rel=icon href=/i.png>").canonical, None);
        assert_eq!(
            head(b"<link rel=canonical href=/a><link rel=canonical href=/b>")
                .canonical
                .as_deref(),
            Some("/a")
        );
        let ended = head(b"<title>T</title></head><meta name=description content=late>");
        assert_eq!(ended.description, None);
        assert_eq!(head(b"<metacontent=x name=description>").description, None);
    }

    #[test]
    fn attributes_read_every_quoting() {
        let map = |pairs: &[(&str, &str)]| -> HashMap<String, String> {
            pairs
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect()
        };
        assert_eq!(
            attributes(r#" A="1" b='2' c=3 d e = "5"/f=6 a=7"#),
            map(&[
                ("a", "1"),
                ("b", "2"),
                ("c", "3"),
                ("d", ""),
                ("e", "5"),
                ("f", "6")
            ])
        );
        assert_eq!(attributes(r#" x="y"z=1"#), map(&[("x", "y"), ("z", "1")]));
        assert_eq!(
            attributes(" async/content=x"),
            map(&[("async", ""), ("content", "x")])
        );
        assert_eq!(attributes(r#" q="open"#), map(&[("q", "open")]));
        assert_eq!(attributes(""), HashMap::new());
    }

    #[test]
    fn heads_give_images_sizes_and_icons() {
        let found = head(
            br#"<head><meta property="og:image" content="/a.png?x=1&amp;y=2">
<meta property="og:image:secure_url" content="https://cdn.example.com/a.png">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<link rel="icon" href="/f.png" sizes="32x32" type="IMAGE/PNG"><link rel="stylesheet" href="/s.css">
<link rel="apple-touch-icon-precomposed" href="/t.png"><link rel="shortcut icon" href="">
<link rel="icon"></head>"#,
        );
        assert_eq!(
            found.image.as_deref(),
            Some("https://cdn.example.com/a.png")
        );
        assert_eq!(
            (found.image_width.as_deref(), found.image_height.as_deref()),
            (Some("1200"), Some("630"))
        );
        assert_eq!(
            found.icons,
            vec![
                super::Icon {
                    rel: vec!["icon".to_owned()],
                    href: "/f.png".to_owned(),
                    sizes: "32x32".to_owned(),
                    kind: "image/png".to_owned(),
                },
                super::Icon {
                    rel: vec!["apple-touch-icon-precomposed".to_owned()],
                    href: "/t.png".to_owned(),
                    sizes: String::new(),
                    kind: String::new(),
                },
            ]
        );
        let plain = head(br#"<head><meta name="twitter:image" content="/b.jpg"></head>"#);
        assert_eq!(plain.image.as_deref(), Some("/b.jpg"));
        assert_eq!(head(b"<head></head>").image, None);
    }
}
