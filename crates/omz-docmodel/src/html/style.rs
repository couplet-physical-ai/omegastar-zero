//! The few inline-style declarations a paste carries meaning in (Google Docs and Word put everything in `style`).

/// Only this much of a style attribute is read.
const MAX_STYLE: usize = 4096;

#[derive(Default, Debug, PartialEq)]
pub(super) struct Style {
    pub bold: Option<bool>,
    pub italic: Option<bool>,
    pub underline: bool,
    pub strike: bool,
    /// `subscript` or `superscript`.
    pub script: Option<&'static str>,
    /// `white-space`: `Some(true)` keeps spaces as typed (`pre`, `pre-wrap`), `Some(false)` folds them again.
    pub preserve: Option<bool>,
    pub align: Option<&'static str>,
    /// Word's `mso-list: Ignore` (the typed bullet or number of a list paragraph).
    pub mso_ignore: bool,
    /// Word's `mso-list: l0 level2 lfo1` → 2.
    pub mso_level: Option<u32>,
    /// `width: 120px`.
    pub width: Option<f64>,
}

type Apply = fn(&mut Style, &str);

const PROPS: &[(&str, Apply)] = &[
    ("font-weight", weight),
    ("font-style", font_style),
    ("text-decoration", decoration),
    ("text-decoration-line", decoration),
    ("vertical-align", vertical),
    ("white-space", white_space),
    ("text-align", align),
    ("mso-list", mso_list),
    ("width", width),
];

pub(super) fn parse(css: &str) -> Style {
    let mut s = Style::default();
    let css = css
        .get(..css.floor_char_boundary(MAX_STYLE))
        .unwrap_or_default();
    for decl in css.split(';') {
        let Some((prop, value)) = decl.split_once(':') else {
            continue;
        };
        let prop = prop.trim().to_ascii_lowercase();
        let value = value.trim().to_ascii_lowercase();
        let value = value.trim_end_matches("!important").trim();
        if let Some((_, apply)) = PROPS.iter().find(|(p, _)| *p == prop) {
            apply(&mut s, value);
        }
    }
    s
}

fn weight(s: &mut Style, v: &str) {
    s.bold = match v {
        "bold" | "bolder" => Some(true),
        "normal" | "lighter" => Some(false),
        _ => v.parse::<f64>().ok().map(|n| n >= 600.0),
    };
}

fn font_style(s: &mut Style, v: &str) {
    s.italic = Some(v.starts_with("italic") || v.starts_with("oblique"));
}

fn decoration(s: &mut Style, v: &str) {
    s.underline |= v.contains("underline");
    s.strike |= v.contains("line-through");
}

fn vertical(s: &mut Style, v: &str) {
    s.script = match v {
        "sub" => Some("subscript"),
        "super" => Some("superscript"),
        _ => None,
    };
}

fn white_space(s: &mut Style, v: &str) {
    s.preserve = Some((v.starts_with("pre") && v != "pre-line") || v == "break-spaces");
}

fn align(s: &mut Style, v: &str) {
    s.align = match v {
        "left" => Some("left"),
        "center" => Some("center"),
        "right" | "end" => Some("right"),
        "justify" => Some("justify"),
        _ => None,
    };
}

fn mso_list(s: &mut Style, v: &str) {
    if v == "ignore" {
        s.mso_ignore = true;
        return;
    }
    s.mso_level = v
        .split_whitespace()
        .find_map(|w| w.strip_prefix("level"))
        .and_then(|n| n.parse().ok());
}

fn width(s: &mut Style, v: &str) {
    s.width = v
        .strip_suffix("px")
        .and_then(|n| n.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_declarations_that_matter() {
        let s = parse(
            "font-weight:700;font-style:italic;text-decoration:underline line-through;white-space:pre-wrap",
        );
        assert_eq!(
            (s.bold, s.italic, s.underline, s.strike, s.preserve),
            (Some(true), Some(true), true, true, Some(true))
        );
        assert_eq!(parse("font-weight: normal !important").bold, Some(false));
        assert_eq!(parse("vertical-align:super").script, Some("superscript"));
        assert_eq!(parse("text-align:center").align, Some("center"));
        assert_eq!(parse("text-align: left").align, Some("left"));
        assert_eq!(parse("mso-list:l0 level2 lfo1").mso_level, Some(2));
        assert!(parse("mso-list:Ignore").mso_ignore);
        assert_eq!(parse("width: 120.5px").width, Some(120.5));
        assert_eq!(parse("color:red;;;:;x").bold, None);
    }
}
