// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Repair's attr rule (docs-editor's, shared through `schema/attr-cases.json`): keep a value the editor accepts,
//! clamp a finite number of the right kind into range, reset anything else to its default. Each change is noted.
use super::tally::Found;
use crate::attrs::{self, Check, MAX_SAFE_F64, float_to_i64};
use crate::schema::{AttrSpec, AttrType};
use serde_json::{Map, Value};

/// What cleaning did with one given value.
#[derive(Debug, PartialEq)]
pub(super) enum Clean {
    Kept(Value),
    /// A finite number of the attr's kind outside `[min, max]`, moved to the nearest bound.
    Clamped(Value),
    /// Out of the attr's rule: its default (a refused URL: null).
    Reset(Value),
    /// Put in its stored form (a person id lowercased), then kept.
    Lowered(Value),
}

/// The repair rule for one value; never returns a value `attrs::check` would refuse.
pub(super) fn clean(spec: &AttrSpec, value: Value) -> Clean {
    if is_numeric(spec.kind) && !value.is_null() && !attrs::passes(spec, &value) {
        return clamped(spec, &value)
            .map_or_else(|| Clean::Reset(spec.default.clone()), Clean::Clamped);
    }
    let (value, lowered) = attrs::canonical(spec, value);
    match attrs::check(spec, value) {
        Check::Ok(v) if lowered => Clean::Lowered(v),
        Check::Ok(v) => Clean::Kept(v),
        Check::Sanitized(v) => Clean::Reset(v),
        Check::Bad(_) => Clean::Reset(spec.default.clone()),
    }
}

/// Keeps declared attrs with acceptable values, clamps or resets the rest; undeclared attrs are dropped.
pub(crate) fn clean_attrs(specs: &[AttrSpec], given: Map<String, Value>) -> Map<String, Value> {
    clean_attrs_noted(specs, given, &mut Found::default())
}

/// [`clean_attrs`], noting each attr it clamped or reset and the U+0000 it removed in `found`.
pub(super) fn clean_attrs_noted(
    specs: &[AttrSpec],
    mut given: Map<String, Value>,
    found: &mut Found,
) -> Map<String, Value> {
    let mut out = Map::new();
    for spec in specs {
        let v = match given.remove(&spec.name) {
            Some(v) => clean_one(spec, v, found),
            None => spec.default.clone(),
        };
        out.insert(spec.name.clone(), v);
    }
    reset_wrong_lengths(specs, &mut out, found);
    out
}

/// An array whose length is not its `lengthEquals` attr's (read after that attr's own clamp) resets to its
/// default, noted once as reset (the editor's `nodeAttrs`).
fn reset_wrong_lengths(specs: &[AttrSpec], out: &mut Map<String, Value>, found: &mut Found) {
    for spec in specs {
        if !attrs::wrong_length(spec, out) {
            continue;
        }
        match found.reset.iter_mut().find(|(a, _)| *a == spec.name) {
            Some(noted) => noted.1 = "reset",
            None => found.reset.push((spec.name.clone(), "reset")),
        }
        out.insert(spec.name.clone(), spec.default.clone());
    }
}

fn clean_one(spec: &AttrSpec, v: Value, found: &mut Found) -> Value {
    let v = without_nul(spec, v, &mut found.nul);
    match clean(spec, v) {
        Clean::Kept(v) => v,
        Clean::Clamped(v) => found.note(&spec.name, "clamped", v),
        Clean::Reset(v) => found.note(&spec.name, "reset", v),
        Clean::Lowered(v) => found.note(&spec.name, super::tally::LOWERED, v),
    }
}

/// A string value without U+0000 (PostgreSQL cannot store it). A URL keeps it, so the URL rule refuses it whole.
fn without_nul(spec: &AttrSpec, v: Value, removed: &mut usize) -> Value {
    match v {
        Value::String(s) if spec.kind != AttrType::Url && s.contains('\0') => {
            Value::String(super::tally::strip_nul(&s, removed))
        }
        other @ (Value::Null
        | Value::Bool(_)
        | Value::Number(_)
        | Value::String(_)
        | Value::Array(_)
        | Value::Object(_)) => other,
    }
}

fn is_numeric(kind: AttrType) -> bool {
    matches!(
        kind,
        AttrType::Integer | AttrType::Number | AttrType::IntegerArray
    )
}

/// The nearest value in range for a finite number of the attr's kind (each item of an integer array); `None` for
/// a wrong type or a non-integer where an integer is expected.
fn clamped(spec: &AttrSpec, v: &Value) -> Option<Value> {
    let out = match spec.kind {
        AttrType::Integer => clamp_integer(spec, v)?,
        AttrType::Number => number(v.as_f64()?.max(lo(spec, f64::MIN)).min(hi(spec, f64::MAX))),
        AttrType::IntegerArray => Value::Array(
            v.as_array()?
                .iter()
                .map(|x| clamp_integer(spec, x))
                .collect::<Option<Vec<_>>>()?,
        ),
        AttrType::String
        | AttrType::Boolean
        | AttrType::Enum
        | AttrType::Uuid
        | AttrType::Url
        | AttrType::Date => return None,
    };
    attrs::passes(spec, &out).then_some(out)
}

/// An integral number moved into `[min, max]` and into JS's safe integers.
fn clamp_integer(spec: &AttrSpec, v: &Value) -> Option<Value> {
    let n = v.as_f64().filter(|n| n.fract() == 0.0)?;
    let safe = MAX_SAFE_F64;
    Some(number(n.max(lo(spec, -safe)).min(hi(spec, safe))))
}

fn lo(spec: &AttrSpec, floor: f64) -> f64 {
    spec.min.map_or(floor, |m| m.max(floor))
}

fn hi(spec: &AttrSpec, ceiling: f64) -> f64 {
    spec.max.map_or(ceiling, |m| m.min(ceiling))
}

/// A whole number as a JSON integer (what JS writes for it), anything else as a float.
fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() <= MAX_SAFE_F64 {
        Value::from(float_to_i64(n))
    } else {
        Value::from(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attrs::MAX_SAFE_INTEGER;
    use crate::schema::schema;
    use serde_json::json;

    fn spec(node: &str, attr: &str) -> &'static AttrSpec {
        let s = schema();
        let found = s.node(node).and_then(|(_, n)| n.attr(attr));
        found
            .or_else(|| s.mark(node).and_then(|(_, m)| m.attr(attr)))
            .unwrap_or_else(|| panic!("{node}.{attr}"))
    }

    #[test]
    #[expect(
        clippy::cognitive_complexity,
        reason = "one test walks through a whole fixture"
    )]
    fn numbers_clamp_and_the_rest_resets() {
        let level = spec("heading", "level");
        assert_eq!(clean(level, json!(9)), Clean::Clamped(json!(6)));
        assert_eq!(clean(level, json!(0)), Clean::Clamped(json!(1)));
        assert_eq!(clean(level, json!(-1e300)), Clean::Clamped(json!(1)));
        assert_eq!(clean(level, json!(2.5)), Clean::Reset(json!(1)));
        assert_eq!(clean(level, json!("3")), Clean::Reset(json!(1)));
        assert_eq!(clean(level, json!(3)), Clean::Kept(json!(3)));
        assert_eq!(
            clean(spec("tableCell", "colspan"), json!(99_999_999)),
            Clean::Clamped(json!(1000))
        );
        assert_eq!(
            clean(spec("tableCell", "colspan"), json!(u64::MAX)),
            Clean::Clamped(json!(1000))
        );
        assert_eq!(
            clean(spec("file", "size"), json!(1e20)),
            Clean::Clamped(json!(MAX_SAFE_INTEGER))
        );
        assert_eq!(
            clean(spec("column", "width"), json!(95.5)),
            Clean::Clamped(json!(90))
        );
        assert_eq!(
            clean(spec("column", "width"), json!("50%")),
            Clean::Reset(json!(null))
        );
        let cw = spec("tableCell", "colwidth");
        assert_eq!(
            clean(cw, json!([-1, 20000, 300])),
            Clean::Clamped(json!([0, 10000, 300]))
        );
        assert_eq!(clean(cw, json!([0, 120])), Clean::Kept(json!([0, 120])));
        assert_eq!(
            clean(cw, json!(vec![20000; 1001])),
            Clean::Reset(json!(null))
        );
        assert_eq!(clean(cw, json!([100, 1.5])), Clean::Reset(json!(null)));
        assert_eq!(clean(cw, json!([100, "x"])), Clean::Reset(json!(null)));
        assert_eq!(
            clean(spec("paragraph", "textAlign"), json!("left;position:fixed")),
            Clean::Reset(json!(null))
        );
        assert_eq!(
            clean(spec("link", "href"), json!("javascript:x")),
            Clean::Reset(json!(null))
        );
    }

    #[test]
    fn nul_leaves_strings_but_refuses_urls() {
        let code = [
            spec("codeBlock", "title").clone(),
            spec("codeBlock", "language").clone(),
        ];
        let given = Map::from_iter([
            ("title".into(), json!("a\0b")),
            ("language".into(), json!("rs\0")),
        ]);
        let mut found = Found::default();
        let out = clean_attrs_noted(&code, given, &mut found);
        assert_eq!(
            (&out["title"], &out["language"], found.nul),
            (&json!("ab"), &json!("rs"), 2)
        );
        let given = Map::from_iter([("href".into(), json!("https://a\0.example"))]);
        let mut found = Found::default();
        let out = clean_attrs_noted(&[spec("link", "href").clone()], given, &mut found);
        assert_eq!(
            (&out["href"], found.nul, found.reset.len()),
            (&json!(null), 0, 1)
        );
    }

    #[test]
    fn colwidth_of_the_wrong_length_resets_once() {
        let (_, cell) = schema()
            .node("tableCell")
            .unwrap_or_else(|| panic!("tableCell"));
        let run = |colspan: Value, colwidth: Value| {
            let given =
                Map::from_iter([("colspan".into(), colspan), ("colwidth".into(), colwidth)]);
            let mut found = Found::default();
            let out = clean_attrs_noted(&cell.attrs, given, &mut found);
            (out["colspan"].clone(), out["colwidth"].clone(), found.reset)
        };
        let reset = |a: &str| (a.to_string(), "reset");
        assert_eq!(
            run(json!(2), json!([0, 120])),
            (json!(2), json!([0, 120]), vec![])
        );
        assert_eq!(
            run(json!(2), json!([99_999])),
            (json!(2), json!(null), vec![reset("colwidth")])
        );
        let clamped = ("colspan".to_string(), "clamped");
        assert_eq!(
            run(json!(5000), json!([100, 100])),
            (json!(1000), json!(null), vec![clamped, reset("colwidth")])
        );
        assert_eq!(
            run(json!(1), json!([])),
            (json!(1), json!(null), vec![reset("colwidth")])
        );
        assert_eq!(
            run(json!("x"), json!([7])),
            (json!(1), json!([7]), vec![reset("colspan")])
        );
    }
}
