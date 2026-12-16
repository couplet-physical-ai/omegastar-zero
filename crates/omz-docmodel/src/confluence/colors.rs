// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! CSS colours (rgb, hex, names, Atlassian design tokens) → the schema's colour tokens, by hue.
use crate::attrs::float_to_u64;

/// Atlassian palette entries the editors offer; `None` = the default text colour or white.
const EXACT: &[(&str, Option<&str>)] = &[
    ("172b4d", None),
    ("091e42", None),
    ("000000", None),
    ("ffffff", None),
    ("333333", None),
    ("0747a6", Some("blue")),
    ("0052cc", Some("blue")),
    ("0065ff", Some("blue")),
    ("4c9aff", Some("blue")),
    ("deebff", Some("blue")),
    ("b3d4ff", Some("blue")),
    ("00b8d9", Some("teal")),
    ("008da6", Some("teal")),
    ("79e2f2", Some("teal")),
    ("e6fcff", Some("teal")),
    ("b3f5ff", Some("teal")),
    ("36b37e", Some("green")),
    ("006644", Some("green")),
    ("57d9a3", Some("green")),
    ("e3fcef", Some("green")),
    ("abf5d1", Some("green")),
    ("ff5630", Some("red")),
    ("bf2600", Some("red")),
    ("de350b", Some("red")),
    ("ff8f73", Some("red")),
    ("ffebe6", Some("red")),
    ("ffbdad", Some("red")),
    ("ff991f", Some("orange")),
    ("ff8b00", Some("orange")),
    ("ffc400", Some("yellow")),
    ("ffab00", Some("yellow")),
    ("fff0b3", Some("yellow")),
    ("fffae6", Some("yellow")),
    ("6554c0", Some("purple")),
    ("403294", Some("purple")),
    ("5e4db2", Some("purple")),
    ("998dd9", Some("purple")),
    ("eae6ff", Some("purple")),
    ("c0b6f2", Some("purple")),
    ("97a0af", Some("gray")),
    ("6b778c", Some("gray")),
    ("c1c7d0", Some("gray")),
    ("f4f5f7", Some("gray")),
];

/// The 2024 editor palette (Atlassian design tokens: accent text and bolder text, backgrounds subtlest, subtler,
/// subtle and bolder), by family; lime has no token, so it is left to `classify` (nearest, noted).
const ACCENTS: &[(&str, &[&str])] = &[
    (
        "red",
        &["ae2e24", "5d1f1a", "ffeceb", "ffd5d2", "f87168", "c9372c"],
    ),
    (
        "orange",
        &["a54800", "702e00", "fff3eb", "fedec8", "fea362", "c25100"],
    ),
    (
        "yellow",
        &["7f5f01", "533f04", "fff7d6", "f8e6a0", "f5cd47", "946f00"],
    ),
    (
        "green",
        &["216e4e", "164b35", "dcfff1", "baf3db", "4bce97", "1f845a"],
    ),
    (
        "teal",
        &["206a83", "164555", "e7f9ff", "c6edfb", "6cc3e0", "227d9b"],
    ),
    (
        "blue",
        &["0055cc", "09326c", "e9f2ff", "cce0ff", "579dff", "0c66e4"],
    ),
    (
        "purple",
        &["5e4db2", "352c63", "f3f0ff", "dfd8fd", "9f8fef", "6e5dc6"],
    ),
    (
        "pink",
        &["943d73", "50253f", "ffecf8", "fdd0ec", "e774bb", "ae4787"],
    ),
    ("gray", &["44546f", "f1f2f4", "dcdfe4", "8590a2", "626f86"]),
];

const NAMED: &[(&str, [u8; 3])] = &[
    ("black", [0, 0, 0]),
    ("white", [255, 255, 255]),
    ("red", [255, 86, 48]),
    ("orange", [255, 153, 31]),
    ("yellow", [255, 196, 0]),
    ("green", [54, 179, 126]),
    ("teal", [0, 184, 217]),
    ("blue", [0, 82, 204]),
    ("navy", [0, 0, 128]),
    ("purple", [101, 84, 192]),
    ("pink", [255, 105, 180]),
    ("magenta", [255, 0, 255]),
    ("gray", [151, 160, 175]),
    ("grey", [151, 160, 175]),
    ("silver", [192, 192, 192]),
    ("maroon", [128, 0, 0]),
    ("olive", [128, 128, 0]),
    ("lime", [0, 255, 0]),
    ("aqua", [0, 255, 255]),
    ("cyan", [0, 255, 255]),
    ("fuchsia", [255, 0, 255]),
];

/// Design-token words in `var(--ds-…)` names.
const TOKEN_WORDS: &[(&str, &str)] = &[
    ("red", "red"),
    ("orange", "orange"),
    ("yellow", "yellow"),
    ("green", "green"),
    ("teal", "teal"),
    ("blue", "blue"),
    ("purple", "purple"),
    ("magenta", "pink"),
    ("pink", "pink"),
    ("gray", "gray"),
    ("grey", "gray"),
];

/// The colour token for a text colour, and whether the mapping was exact. `None` = default text colour.
pub(super) fn text_token(css: &str) -> Option<(&'static str, bool)> {
    pick(css, Paint::Text)
}

/// The colour token for a background (highlight, cell); `None` = no background.
pub(super) fn bg_token(css: &str) -> Option<(&'static str, bool)> {
    pick(css, Paint::Background)
}

flag! {
    /// What a colour paints: text, or a background.
    enum Paint { Text, Background }
}

fn pick(css: &str, text: Paint) -> Option<(&'static str, bool)> {
    let v = css.trim().to_ascii_lowercase();
    if let Some(inner) = v.strip_prefix("var(") {
        return from_var(inner, text);
    }
    let rgb = parse_rgb(&v)?;
    let hex = format!("{:02x}{:02x}{:02x}", rgb[0], rgb[1], rgb[2]);
    if let Some((_, exact)) = EXACT.iter().find(|(h, _)| *h == hex) {
        return exact.map(|t| (t, true));
    }
    if let Some((family, _)) = ACCENTS
        .iter()
        .find(|(_, hexes)| hexes.contains(&hex.as_str()))
    {
        return Some((family, true));
    }
    let named = NAMED.iter().any(|(n, _)| *n == v);
    classify(rgb, text).map(|(t, neutral)| (t, named || neutral))
}

fn from_var(inner: &str, text: Paint) -> Option<(&'static str, bool)> {
    let (name, fallback) = inner.split_once(',').unwrap_or((inner, ""));
    if let Some((_, tok)) = TOKEN_WORDS.iter().find(|(w, _)| name.contains(w)) {
        return Some((tok, true));
    }
    let fallback = fallback.trim().trim_end_matches(')').trim();
    if fallback.is_empty() || fallback.starts_with("var(") {
        None
    } else {
        pick(fallback, text)
    }
}

fn parse_rgb(v: &str) -> Option<[u8; 3]> {
    if let Some(hex) = v.strip_prefix('#') {
        return parse_hex(hex);
    }
    if let Some(args) = v.strip_prefix("rgba(").or_else(|| v.strip_prefix("rgb(")) {
        return parse_args(args.trim_end_matches(')'));
    }
    NAMED.iter().find(|(n, _)| *n == v).map(|(_, c)| *c)
}

fn parse_hex(h: &str) -> Option<[u8; 3]> {
    let full: String = match h.len() {
        3 | 4 => h.chars().take(3).flat_map(|c| [c, c]).collect(),
        6 | 8 => h.chars().take(6).collect(),
        _ => return None,
    };
    let byte = |i: usize| {
        full.get(i..i + 2)
            .and_then(|s| u8::from_str_radix(s, 16).ok())
    };
    Some([byte(0)?, byte(2)?, byte(4)?])
}

fn parse_args(args: &str) -> Option<[u8; 3]> {
    let mut it = args
        .split([',', ' ', '/'])
        .filter(|s| !s.is_empty())
        .map(|s| s.trim().parse::<f64>().ok());
    let mut c = [0u8; 3];
    for slot in &mut c {
        *slot = u8::try_from(float_to_u64(it.next().flatten()?.clamp(0.0, 255.0).round()))
            .unwrap_or(u8::MAX);
    }
    Some(c)
}

/// Nearest token by hue, and whether the colour is a neutral (gray is the one neutral token, so a gray maps to it
/// exactly); near-black text and white backgrounds become no colour.
fn classify(c: [u8; 3], text: Paint) -> Option<(&'static str, bool)> {
    let (r, g, b) = (f64::from(c[0]), f64::from(c[1]), f64::from(c[2]));
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let chroma = (max - min) / 255.0;
    let light = (max + min) / 510.0;
    if chroma < 0.06 {
        return neutral(light, text).map(|t| (t, true));
    }
    if text == Paint::Text && light < 0.25 && chroma < 0.25 {
        return None;
    }
    Some((by_hue(hue(r, g, b, max, max - min)), false))
}

fn neutral(light: f64, text: Paint) -> Option<&'static str> {
    let shows = if text == Paint::Text {
        light > 0.25 && light < 0.85
    } else {
        light < 0.97
    };
    shows.then_some("gray")
}

#[expect(
    clippy::float_cmp,
    reason = "max is one of r, g and b, so exact equality picks the channel"
)]
#[expect(
    clippy::many_single_char_names,
    reason = "single letters follow the arithmetic notation of the algorithm"
)]
fn hue(r: f64, g: f64, b: f64, max: f64, d: f64) -> f64 {
    let h = if max == r {
        60.0 * ((g - b) / d)
    } else if max == g {
        60.0 * ((b - r) / d) + 120.0
    } else {
        60.0 * ((r - g) / d) + 240.0
    };
    h.rem_euclid(360.0)
}

const HUES: &[(f64, &str)] = &[
    (15.0, "red"),
    (38.0, "orange"),
    (65.0, "yellow"),
    (165.0, "green"),
    (200.0, "teal"),
    (245.0, "blue"),
    (290.0, "purple"),
    (345.0, "pink"),
    (360.1, "red"),
];

fn by_hue(h: f64) -> &'static str {
    HUES.iter()
        .find(|(end, _)| h < *end)
        .map_or("red", |(_, t)| t)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_map_to_tokens() {
        assert_eq!(text_token("rgb(191,38,0)"), Some(("red", true)));
        assert_eq!(text_token("rgb(0,101,255)"), Some(("blue", true)));
        assert_eq!(
            text_token("var(--ds-text-accent-purple, #5e4db2)"),
            Some(("purple", true))
        );
        assert_eq!(text_token("rgb(0,0,0)"), None);
        assert_eq!(bg_token("#e3fcef"), Some(("green", true)));
        assert_eq!(bg_token("grey").map(|t| t.0), Some("gray"));
        assert_eq!(bg_token("#123456789"), None);
        assert_eq!(text_token("#c71585").map(|t| t.0), Some("pink"));
    }

    #[test]
    fn the_2024_palette_and_grays_are_exact_and_lime_is_nearest() {
        assert_eq!(bg_token("#FEDEC8"), Some(("orange", true)));
        assert_eq!(bg_token("rgb(253, 208, 236)"), Some(("pink", true)));
        assert_eq!(text_token("#AE2E24"), Some(("red", true)));
        assert_eq!(bg_token("#f2f2f2"), Some(("gray", true)));
        assert_eq!(bg_token("#D3F1A7"), Some(("green", false)));
        assert_eq!(bg_token("#2e75b6"), Some(("blue", false)));
    }
}
