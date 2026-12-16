// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Attribute values checked exactly like the editor's `attrError` (the editor's app/src/modules/docs/schema/pm.ts):
//! a value the client would refuse makes y-prosemirror delete the element, so the server never writes one.
use crate::schema::{AttrSpec, AttrType};
use serde_json::{Map, Value};
use std::ops;

/// The outcome of checking one attribute value.
#[derive(Debug, PartialEq)]
pub(crate) enum Check {
    Ok(Value),
    /// The value was refused and dropped to null (a URL the editor would not keep; never trimmed or repaired).
    Sanitized(Value),
    Bad(String),
}

/// The stored form of a value from outside, before `check`: a `lowercase` attr's value that passes its pattern only
/// once lowercased is lowercased (a person id of any case). Stored values are canonical, so `check` stays strict.
pub(crate) fn canonical(spec: &AttrSpec, value: Value) -> (Value, bool) {
    match value {
        Value::String(s)
            if spec.lowercase
                && !string_ok(spec, &s)
                && string_ok(spec, &s.to_ascii_lowercase()) =>
        {
            (Value::String(s.to_ascii_lowercase()), true)
        }
        v @ (Value::Null
        | Value::Bool(_)
        | Value::Number(_)
        | Value::String(_)
        | Value::Array(_)
        | Value::Object(_)) => (v, false),
    }
}

/// [`check`] of a value a write gives (JSON, an op, a resolution): put in its stored form first.
pub(crate) fn check_given(spec: &AttrSpec, value: Value) -> Check {
    check(spec, canonical(spec, value).0)
}

/// Checks `value` against `spec`; a URL is kept exactly as given or, when refused and nullable, dropped to null.
pub(crate) fn check(spec: &AttrSpec, value: Value) -> Check {
    if value.is_null() {
        return if spec.nullable {
            Check::Ok(value)
        } else {
            Check::Bad(format!("`{}` cannot be null", spec.name))
        };
    }
    if spec.kind == AttrType::Url {
        return check_url(spec, value);
    }
    if passes(spec, &value) {
        Check::Ok(value)
    } else {
        Check::Bad(describe(spec))
    }
}

fn check_url(spec: &AttrSpec, value: Value) -> Check {
    let Some(s) = value.as_str() else {
        return Check::Bad(describe(spec));
    };
    if url_ok(spec, s) {
        return Check::Ok(value);
    }
    if spec.nullable {
        Check::Sanitized(Value::Null)
    } else {
        Check::Bad(describe(spec))
    }
}

/// The whole rule for a `url` attr: [`url_allowed`] with its schemes and `relative`, and `maxLength`.
pub(crate) fn url_ok(spec: &AttrSpec, s: &str) -> bool {
    string_ok(spec, s) && url_allowed(s, &spec.schemes, Relative::from(spec.relative))
}

/// [`url_ok`] for attr `attr` of node or mark `owner` (false when there is no such attr).
pub(crate) fn url_ok_for(owner: &str, attr: &str, value: &str) -> bool {
    spec_of(owner, attr).is_some_and(|a| url_ok(a, value))
}

/// True when `value` passes the rule of attr `attr` of node or mark `owner` as given (writers re-check with it).
pub(crate) fn attr_ok(owner: &str, attr: &str, value: &Value) -> bool {
    spec_of(owner, attr)
        .is_some_and(|a| matches!(check(a, value.clone()), Check::Ok(v) if v == *value))
}

fn spec_of(owner: &str, attr: &str) -> Option<&'static AttrSpec> {
    let s = super::schema::schema();
    s.node(owner)
        .and_then(|(_, n)| n.attr(attr))
        .or_else(|| s.mark(owner).and_then(|(_, m)| m.attr(attr)))
}

/// The attr a refused URL was for: `link` (mark href), `image` (src), `card` (linkCard url), `embed` (url; an embed
/// off the provider list falls back to a link card, so the card's rule decides).
fn owner_of(what: &str) -> (&'static str, &'static str) {
    match what {
        "link" => ("link", "href"),
        "image" => ("image", "src"),
        _ => ("linkCard", "url"),
    }
}

/// One `ReadNotes` entry: what the URL was for, its `scheme://host` (never path, query, userinfo or payload) and
/// why the rule refused it; at most 200 characters.
pub(crate) fn refusal(what: &str, url: &str) -> String {
    let (owner, attr) = owner_of(what);
    let why = spec_of(owner, attr).map_or("not a URL attr", |a| reason(a, url));
    super::urls::cap(format!("{what} {}: {why}", super::urls::target(url)))
}

/// Why [`url_ok`] refuses `s` for `spec`.
fn reason(spec: &AttrSpec, s: &str) -> &'static str {
    if s.chars().any(forbidden) {
        return "a space, control character or backslash";
    }
    if !string_ok(spec, s) {
        return "longer than allowed";
    }
    if s.starts_with(['/', '#']) {
        return if spec.relative {
            "a path that leaves this site"
        } else {
            "not an absolute URL"
        };
    }
    if has_userinfo(s) {
        return "a user name or password in the URL";
    }
    if super::urls::scheme(s).is_some() {
        "a scheme that is not allowed"
    } else {
        "no scheme"
    }
}

/// Never anywhere in a URL (the editor's `FORBIDDEN`, `schema/url.ts`): C0 controls and space, DEL, C1 controls
/// and no-break space, every Unicode space separator, line and paragraph separators, BOM, and `\`.
const FORBIDDEN: &[(char, char)] = &[
    ('\u{0000}', '\u{0020}'),
    ('\u{007F}', '\u{00A0}'),
    ('\u{1680}', '\u{1680}'),
    ('\u{2000}', '\u{200A}'),
    ('\u{2028}', '\u{2029}'),
    ('\u{202F}', '\u{202F}'),
    ('\u{205F}', '\u{205F}'),
    ('\u{3000}', '\u{3000}'),
    ('\u{FEFF}', '\u{FEFF}'),
    ('\\', '\\'),
];

fn forbidden(c: char) -> bool {
    FORBIDDEN.iter().any(|(lo, hi)| (*lo..=*hi).contains(&c))
}

flag! {
    /// Whether a URL may be relative (`#…`, `/…`) instead of carrying a listed scheme.
    pub enum Relative { Allowed, Refused }
}

/// The one URL rule (editor `urlAllowed`, cases `schema/url-cases.json`), nothing trimmed: no [`FORBIDDEN`] char;
/// `relative` allows `#…` and `/…` (not `//`, `/\`); else a listed `scheme:`. `maxLength` is the caller's.
pub fn url_allowed(value: &str, schemes: &[String], relative: Relative) -> bool {
    if value.chars().any(forbidden) {
        return false;
    }
    if relative == Relative::Allowed && same_origin(value) {
        return true;
    }
    super::urls::scheme(value).is_some_and(|sc| schemes.contains(&sc)) && !has_userinfo(value)
}

/// Schemes whose authority WHATWG finds after any number of slashes (`https:host`, `https:///host`).
const SPECIAL: &[&str] = &["http", "https", "ws", "wss", "ftp", "file"];

/// The authority as the WHATWG URL parser finds it: after `scheme:` and the slashes (`//` for other schemes), up
/// to the first `/`, `?` or `#`. Never the path, query or fragment: `https://host/@user` has no userinfo.
fn authority(value: &str) -> Option<&str> {
    let sc = super::urls::scheme(value)?;
    let rest = value.get(sc.len() + 1..)?;
    let rest = if SPECIAL.contains(&sc.as_str()) {
        rest.trim_start_matches('/')
    } else {
        rest.strip_prefix("//")?
    };
    rest.split(['/', '?', '#']).next()
}

/// A user name or password in the authority (anything before its last `@`): refused for every url attr.
pub(crate) fn has_userinfo(value: &str) -> bool {
    authority(value).is_some_and(|a| a.contains('@'))
}

/// A fragment, or a path on this origin (`/x`; `//host` and `/\host` would leave it).
fn same_origin(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some('#') => true,
        Some('/') => !matches!(chars.next(), Some('/' | '\\')),
        _ => false,
    }
}

/// The value rule of every non-URL kind (`check` without the null rule).
pub(crate) fn passes(spec: &AttrSpec, v: &Value) -> bool {
    match spec.kind {
        AttrType::Integer => is_integer(v) && v.as_f64().is_some_and(|n| in_range(spec, n)),
        AttrType::Number => v
            .as_f64()
            .is_some_and(|n| n.is_finite() && in_range(spec, n)),
        AttrType::IntegerArray => v.as_array().is_some_and(|a| {
            items_fit(spec, a)
                && a.iter()
                    .all(|x| is_integer(x) && x.as_f64().is_some_and(|n| in_range(spec, n)))
        }),
        AttrType::String
        | AttrType::Boolean
        | AttrType::Enum
        | AttrType::Uuid
        | AttrType::Url
        | AttrType::Date => passes_text(spec, v),
    }
}

/// At most `maxItems` items (the editor's `integerArray` check).
fn items_fit(spec: &AttrSpec, a: &[Value]) -> bool {
    spec.max_items.is_none_or(|m| a.len() <= m)
}

/// True when `attrs[spec]` is an array whose length is not the value of its `lengthEquals` attr in `attrs` (the
/// editor's `lengthOff`: `colwidth` holds one width per column its cell spans). Null or absent is never off.
pub(crate) fn wrong_length(spec: &AttrSpec, attrs: &Map<String, Value>) -> bool {
    let Some(other) = &spec.length_equals else {
        return false;
    };
    let Some(items) = attrs.get(&spec.name).and_then(Value::as_array) else {
        return false;
    };
    attrs.get(other).and_then(Value::as_f64)
        != Some(f64::from(u32::try_from(items.len()).unwrap_or(u32::MAX)))
}

/// The first attr of `specs` whose array in `attrs` (a node's full, checked attrs) has the wrong length for its
/// `lengthEquals` attr, read after that attr's own check. `validate` refuses it; `repair` resets it to its default.
pub(crate) fn length_off<'a>(
    specs: &'a [AttrSpec],
    attrs: &Map<String, Value>,
) -> Option<&'a AttrSpec> {
    specs.iter().find(|s| wrong_length(s, attrs))
}

/// Why [`length_off`] refused `spec`.
pub(crate) fn length_reason(owner: &str, spec: &AttrSpec) -> String {
    let other = spec.length_equals.as_deref().unwrap_or("");
    format!(
        "`{owner}`: `{}` must hold as many items as `{other}` (one per spanned column) or be null",
        spec.name
    )
}

fn passes_text(spec: &AttrSpec, v: &Value) -> bool {
    match spec.kind {
        AttrType::String => v.as_str().is_some_and(|s| string_ok(spec, s)),
        AttrType::Boolean => v.is_boolean(),
        AttrType::Enum => v
            .as_str()
            .is_some_and(|s| spec.values.iter().any(|x| x == s)),
        AttrType::Uuid => v.as_str().is_some_and(is_uuid),
        AttrType::Date => v.as_str().is_some_and(is_date),
        AttrType::Integer | AttrType::Number | AttrType::Url | AttrType::IntegerArray => false,
    }
}

/// Largest integer JS represents exactly (`Number.MAX_SAFE_INTEGER`); yrs writes anything larger as a `BigInt`.
pub(crate) const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// [`MAX_SAFE_INTEGER`] as a float, exact below 2^53.
pub(crate) const MAX_SAFE_F64: f64 = 9_007_199_254_740_991.0;

/// The integer part of `f`: NaN and negatives give 0, anything past `u64::MAX` gives `u64::MAX`.
#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "f64 has no TryFrom; a float-to-int `as` saturates, which is the clamp every caller wants"
)]
pub(crate) fn float_to_u64(f: f64) -> u64 {
    f as u64
}

/// The integer part of `f`, saturating at the `i64` range; NaN gives 0.
#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    reason = "f64 has no TryFrom; a float-to-int `as` saturates, which is the clamp every caller wants"
)]
pub(crate) fn float_to_i64(f: f64) -> i64 {
    f as i64
}

/// JS `Number.isSafeInteger`: integral, finite and |n| ≤ 2^53 − 1 (`2.0` counts).
fn is_integer(v: &Value) -> bool {
    if let Some(n) = v.as_i64() {
        return n.unsigned_abs() <= MAX_SAFE_INTEGER;
    }
    if v.is_u64() {
        return false;
    }
    v.as_f64()
        .is_some_and(|f| f.is_finite() && f.fract() == 0.0 && f.abs() <= MAX_SAFE_F64)
}

fn in_range(spec: &AttrSpec, n: f64) -> bool {
    spec.min.is_none_or(|m| n >= m) && spec.max.is_none_or(|m| n <= m)
}

/// `maxLength` counts UTF-16 code units, like JS `string.length`. U+0000 is refused (PostgreSQL cannot store it).
fn string_ok(spec: &AttrSpec, s: &str) -> bool {
    let len_ok = spec
        .max_length
        .is_none_or(|m| s.encode_utf16().count() <= m);
    len_ok && !s.contains('\0') && spec.regex.as_ref().is_none_or(|r| r.is_match(s))
}

fn describe(spec: &AttrSpec) -> String {
    let what = match spec.kind {
        AttrType::String => "a string matching its pattern and length, without U+0000",
        AttrType::Integer => "an integer in range",
        AttrType::Number => "a finite number in range",
        AttrType::Boolean => "true or false",
        AttrType::Enum => "one of its listed values",
        AttrType::Uuid => "a UUID",
        AttrType::Url => url_what(spec),
        AttrType::Date => "a date like 2026-11-13",
        AttrType::IntegerArray => "an array of integers in range",
    };
    let values = if spec.values.is_empty() {
        String::new()
    } else {
        format!(" ({})", spec.values.join("|"))
    };
    let items = spec
        .max_items
        .map_or(String::new(), |m| format!(", at most {m} items"));
    format!("`{}` must be {what}{values}{items}", spec.name)
}

fn url_what(spec: &AttrSpec) -> &'static str {
    if spec.relative {
        "a URL with an allowed scheme, a path starting with one `/` or a `#` fragment, without spaces or a user name"
    } else {
        "an absolute URL with an allowed scheme, without spaces or a user name"
    }
}

/// 8-4-4-4-12 hex, either case.
pub(crate) fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                *c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

/// `YYYY-MM-DD` with month 01-12 and day 01-31.
pub(crate) fn is_date(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10 || b.get(4) != Some(&b'-') || b.get(7) != Some(&b'-') {
        return false;
    }
    let digits = |r: ops::Range<usize>| b.get(r).is_some_and(|d| d.iter().all(u8::is_ascii_digit));
    if !(digits(0..4) && digits(5..7) && digits(8..10)) {
        return false;
    }
    let num = |r: ops::Range<usize>| s.get(r).map_or(0, |d| d.parse::<u32>().unwrap_or(0));
    (1..=12).contains(&num(5..7)) && (1..=31).contains(&num(8..10))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::schema;
    use serde_json::json;

    fn spec(node: &str, attr: &str) -> &'static AttrSpec {
        let s = schema();
        s.node(node)
            .and_then(|(_, n)| n.attr(attr))
            .or_else(|| s.mark(node).and_then(|(_, m)| m.attr(attr)))
            .unwrap_or_else(|| panic!("{node}.{attr}"))
    }

    #[test]
    #[expect(
        clippy::cognitive_complexity,
        reason = "one test walks through a whole fixture"
    )]
    fn checks_mirror_the_editor() {
        assert_eq!(
            check(spec("heading", "level"), json!(3)),
            Check::Ok(json!(3))
        );
        assert!(matches!(
            check(spec("heading", "level"), json!(9)),
            Check::Bad(_)
        ));
        assert!(matches!(
            check(spec("heading", "level"), json!(null)),
            Check::Bad(_)
        ));
        assert!(matches!(
            check(spec("paragraph", "blockId"), json!("a b c d")),
            Check::Bad(_)
        ));
        assert!(matches!(
            check(spec("paragraph", "blockId"), json!("abc")),
            Check::Bad(_)
        ));
        assert!(matches!(
            check(spec("tableCell", "background"), json!("red;}x")),
            Check::Bad(_)
        ));
        assert!(matches!(
            check(spec("tableCell", "colwidth"), json!([100, 200])),
            Check::Ok(_)
        ));
        assert!(matches!(
            check(spec("date", "date"), json!("2026-13-01")),
            Check::Bad(_)
        ));
        assert!(matches!(
            check(
                spec("image", "attachmentId"),
                json!("019a8f2e-7c1d-7a3b-9c2e-0123456789AB")
            ),
            Check::Ok(_)
        ));
        assert!(matches!(
            check(spec("image", "width"), json!(200.0)),
            Check::Ok(_)
        ));
        assert!(matches!(
            check(spec("image", "width"), json!(200.5)),
            Check::Bad(_)
        ));
    }

    #[test]
    fn urls_are_checked_as_given() {
        assert_eq!(
            check(spec("link", "href"), json!("javascript:alert(1)")),
            Check::Sanitized(json!(null))
        );
        assert_eq!(
            check(spec("link", "href"), json!(" https://x.io/ ")),
            Check::Sanitized(json!(null))
        );
        assert_eq!(
            check(spec("link", "href"), json!("/relative")),
            Check::Ok(json!("/relative"))
        );
        assert_eq!(
            check(spec("link", "href"), json!("//evil.io/")),
            Check::Sanitized(json!(null))
        );
        assert_eq!(
            check(spec("image", "src"), json!("/relative")),
            Check::Sanitized(json!(null))
        );
        assert_eq!(
            check(spec("embed", "url"), json!("#b-x")),
            Check::Sanitized(json!(null))
        );
        assert!(url_ok_for("link", "href", "#b-x") && !url_ok_for("image", "src", "#b-x"));
        let secret = "https://user:pass@host.example/p?sig=SECRET";
        assert_eq!(
            refusal("image", &format!("{secret} x")),
            "image https://host.example: a space, control character or backslash"
        );
        assert_eq!(
            refusal("link", "javascript:alert(1)"),
            "link javascript:: a scheme that is not allowed"
        );
        assert_eq!(
            refusal("image", "data:image/png;base64,AAAA"),
            "image data:: a scheme that is not allowed"
        );
        assert_eq!(
            refusal("card", "//evil.example/x"),
            "card (no scheme): not an absolute URL"
        );
        assert_eq!(
            refusal("link", secret),
            "link https://host.example: a user name or password in the URL"
        );
    }

    #[test]
    fn integers_are_js_safe() {
        let size = spec("file", "size");
        assert!(matches!(
            check(size, json!(9_007_199_254_740_991u64)),
            Check::Ok(_)
        ));
        assert!(matches!(
            check(size, json!(9_007_199_254_740_992u64)),
            Check::Bad(_)
        ));
        assert!(matches!(
            check(size, json!(18_446_744_073_709_551_615u64)),
            Check::Bad(_)
        ));
        assert!(matches!(
            check(size, json!(9.007_199_254_740_992e15)),
            Check::Bad(_)
        ));
        assert!(matches!(
            check(
                spec("tableCell", "colwidth"),
                json!([9_007_199_254_740_992u64])
            ),
            Check::Bad(_)
        ));
    }

    #[test]
    fn colwidth_length_follows_colspan() {
        let cw = spec("tableHeader", "colwidth");
        assert!(matches!(check(cw, json!(vec![10; 1000])), Check::Ok(_)));
        assert!(matches!(check(cw, json!(vec![10; 1001])), Check::Bad(_)));
        let attrs =
            |v: Value| Map::from_iter([("colspan".into(), json!(2.0)), ("colwidth".into(), v)]);
        assert!(
            !wrong_length(cw, &attrs(json!([0, 120]))) && !wrong_length(cw, &attrs(json!(null)))
        );
        assert!(wrong_length(cw, &attrs(json!([120]))) && wrong_length(cw, &attrs(json!([]))));
        let (_, specs) = schema()
            .node("tableHeader")
            .unwrap_or_else(|| panic!("tableHeader"));
        assert_eq!(
            length_off(&specs.attrs, &attrs(json!([1, 2, 3]))).map(|a| a.name.as_str()),
            Some("colwidth")
        );
    }
}
