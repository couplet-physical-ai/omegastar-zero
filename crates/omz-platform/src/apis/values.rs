use std::fmt::Display;

use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use omz_core::Error;
use serde_json::{Map, Number, Value};
use uuid::Uuid;

use super::spec::{ApiSpec, Class, FieldKind};
use crate::error::invalid_input;

/// A value that does not fit: where and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Bad {
    pub(crate) path: String,
    pub(crate) reason: String,
}

impl Bad {
    pub(crate) fn at(path: &str, reason: impl Into<String>) -> Self {
        Self {
            path: path.to_owned(),
            reason: reason.into(),
        }
    }
}

impl From<Bad> for Error {
    fn from(bad: Bad) -> Self {
        invalid_input(&bad.path, &bad.reason)
    }
}

/// Whether a body is a new record or a partial update.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    Create,
    Patch,
}

/// What `$actor`, `$now` and `$today` stand for in one write.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Ctx {
    pub(crate) actor: Option<Uuid>,
    pub(crate) now: DateTime<Utc>,
}

/// Checks a non-null value against its field kind and returns it in stored form
/// (UUIDs lower-case, datetimes in UTC).
pub(crate) fn check(path: &str, kind: &FieldKind, value: &Value) -> Result<Value, Bad> {
    if let FieldKind::Array { items } = kind {
        let list = value
            .as_array()
            .ok_or_else(|| Bad::at(path, "must be an array"))?;
        let checked: Result<Vec<Value>, Bad> = list
            .iter()
            .enumerate()
            .map(|(i, item)| check(&format!("{path}[{i}]"), items, item))
            .collect();
        return checked.map(Value::Array);
    }
    let value = check_class(path, kind.class(), value)?;
    limits(path, kind, &value)?;
    Ok(value)
}

/// Checks a value against the storage class of a column only (query conditions, cursors).
pub(crate) fn check_class(path: &str, class: Class, value: &Value) -> Result<Value, Bad> {
    let text = value.as_str();
    let ok = match class {
        Class::Json => return Ok(value.clone()),
        Class::Text => text.map(|s| Value::String(s.to_owned())),
        Class::Int => value.as_i64().map(Value::from),
        Class::Num => value.is_number().then(|| value.clone()),
        Class::Bool => value.as_bool().map(Value::Bool),
        Class::Date => text
            .filter(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok())
            .map(|s| Value::String(s.to_owned())),
        Class::Time => text
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|t| Value::String(utc(t.with_timezone(&Utc)))),
        Class::Uuid => text
            .and_then(|s| Uuid::parse_str(s).ok())
            .map(|id| Value::String(id.to_string())),
    };
    ok.ok_or_else(|| Bad::at(path, expected(class)))
}

/// Parses a query-string value into the JSON value of its class.
pub(crate) fn parse_text(path: &str, class: Class, text: &str) -> Result<Value, Bad> {
    let value = match class {
        Class::Int => text.parse::<i64>().map(Value::from).ok(),
        Class::Num => text
            .parse::<f64>()
            .ok()
            .and_then(Number::from_f64)
            .map(Value::Number),
        Class::Bool => text.parse::<bool>().map(Value::Bool).ok(),
        Class::Json => serde_json::from_str(text).ok(),
        Class::Text | Class::Date | Class::Time | Class::Uuid => {
            Some(Value::String(text.to_owned()))
        }
    };
    let value = value.ok_or_else(|| Bad::at(path, expected(class)))?;
    check_class(path, class, &value)
}

fn utc(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::AutoSi, true)
}

fn expected(class: Class) -> &'static str {
    match class {
        Class::Text => "must be a string",
        Class::Int => "must be an integer",
        Class::Num => "must be a number",
        Class::Bool => "must be true or false",
        Class::Date => "must be a date (YYYY-MM-DD)",
        Class::Time => "must be an RFC 3339 datetime",
        Class::Uuid => "must be a UUID",
        Class::Json => "must be JSON",
    }
}

fn limits(path: &str, kind: &FieldKind, value: &Value) -> Result<(), Bad> {
    let too = |reason: String| Err(Bad::at(path, reason));
    match kind {
        FieldKind::String { max, .. } | FieldKind::Text { max } => {
            let length = value.as_str().map_or(0, |s| s.chars().count());
            match max {
                Some(max) if length > usize::try_from(*max).unwrap_or(usize::MAX) => {
                    too(format!("must be at most {max} characters"))
                }
                Some(_) | None => Ok(()),
            }
        }
        FieldKind::Integer { min, max } => {
            let number = value.as_i64().unwrap_or_default();
            range(path, number, *min, *max)
        }
        FieldKind::Number { min, max } => {
            let number = value.as_f64().unwrap_or_default();
            range(path, number, *min, *max)
        }
        FieldKind::Enum { values } => {
            if value
                .as_str()
                .is_some_and(|v| values.iter().any(|x| x == v))
            {
                Ok(())
            } else {
                too(format!("must be one of {}", values.join(", ")))
            }
        }
        FieldKind::Boolean
        | FieldKind::Date
        | FieldKind::Datetime
        | FieldKind::Ref { .. }
        | FieldKind::Person
        | FieldKind::Json
        | FieldKind::Array { .. } => Ok(()),
    }
}

fn range<T: PartialOrd + Display + Copy>(
    path: &str,
    number: T,
    min: Option<T>,
    max: Option<T>,
) -> Result<(), Bad> {
    if let Some(min) = min.filter(|min| number < *min) {
        return Err(Bad::at(path, format!("must be at least {min}")));
    }
    if let Some(max) = max.filter(|max| number > *max) {
        return Err(Bad::at(path, format!("must be at most {max}")));
    }
    Ok(())
}

/// Checks a create or patch body against the spec.
/// A create gets defaults and must hold every required field.
/// A patch may set optional fields to null.
/// Sequence fields are refused on create and passed through on patch,
/// where the writer compares them with the stored value.
pub(crate) fn record(
    spec: &ApiSpec,
    input: &Map<String, Value>,
    mode: Mode,
    ctx: Ctx,
) -> Result<Map<String, Value>, Bad> {
    if let Some(name) = input.keys().find(|k| !spec.fields.contains_key(*k)) {
        return Err(Bad::at(name, "is not a field of this API"));
    }
    let mut out = Map::new();
    for (name, field) in &spec.fields {
        let given = input.get(name).filter(|v| !v.is_null());
        let sequence = field.kind.sequence().is_some();
        let value = match (given, mode) {
            (Some(_), Mode::Create) if sequence => {
                return Err(Bad::at(
                    name,
                    "is assigned by the server (sequence); leave it out",
                ));
            }
            (Some(value), Mode::Patch) if sequence => value.clone(),
            (Some(value), Mode::Create | Mode::Patch) => check(name, &field.kind, value)?,
            (None, Mode::Create) => match &field.default {
                Some(default) => resolve(default, ctx),
                None if field.required && !sequence => {
                    return Err(Bad::at(name, "is required"));
                }
                None => continue,
            },
            (None, Mode::Patch) if !input.contains_key(name) => continue,
            (None, Mode::Patch) if field.required => {
                return Err(Bad::at(name, "is required and cannot be cleared"));
            }
            (None, Mode::Patch) => Value::Null,
        };
        out.insert(name.clone(), value);
    }
    Ok(out)
}

fn resolve(default: &Value, ctx: Ctx) -> Value {
    match default.as_str() {
        Some("$actor") => ctx
            .actor
            .map_or(Value::Null, |id| Value::String(id.to_string())),
        Some("$now") => Value::String(utc(ctx.now)),
        Some("$today") => Value::String(ctx.now.date_naive().to_string()),
        Some(_) | None => default.clone(),
    }
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};
    use serde_json::{Map, Value, json};
    use uuid::Uuid;

    use super::{Ctx, Mode, check, check_class, parse_text, record};
    use crate::apis::spec::{ApiSpec, Class, FieldKind};

    fn kind(value: Value) -> FieldKind {
        serde_json::from_value(value).unwrap()
    }

    fn checked(k: &Value, v: &Value) -> Result<Value, String> {
        check("f", &kind(k.clone()), v).map_err(|bad| bad.reason)
    }

    #[test]
    fn values_are_checked_and_normalized_by_kind() {
        let id = Uuid::now_v7();
        let upper = id.to_string().to_uppercase();
        let ok = [
            (
                json!({"type": "string", "max": 3}),
                json!("abc"),
                json!("abc"),
            ),
            (json!({"type": "text"}), json!("long"), json!("long")),
            (
                json!({"type": "integer", "min": 1, "max": 3}),
                json!(3),
                json!(3),
            ),
            (json!({"type": "integer", "min": 1}), json!(1), json!(1)),
            (
                json!({"type": "number", "min": 0.5, "max": 1.5}),
                json!(1.5),
                json!(1.5),
            ),
            (
                json!({"type": "number", "min": 0.5}),
                json!(0.5),
                json!(0.5),
            ),
            (json!({"type": "boolean"}), json!(false), json!(false)),
            (
                json!({"type": "date"}),
                json!("2026-02-28"),
                json!("2026-02-28"),
            ),
            (
                json!({"type": "datetime"}),
                json!("2026-01-01T02:00:00+02:00"),
                json!("2026-01-01T00:00:00Z"),
            ),
            (
                json!({"type": "enum", "values": ["a", "b"]}),
                json!("b"),
                json!("b"),
            ),
            (
                json!({"type": "ref", "to": "x"}),
                json!(upper),
                json!(id.to_string()),
            ),
            (
                json!({"type": "person"}),
                json!(id.to_string()),
                json!(id.to_string()),
            ),
            (
                json!({"type": "json"}),
                json!({"any": [1]}),
                json!({"any": [1]}),
            ),
            (
                json!({"type": "array", "items": {"type": "integer"}}),
                json!([1, 2]),
                json!([1, 2]),
            ),
        ];
        for (k, v, want) in ok {
            assert_eq!(checked(&k, &v), Ok(want), "{k}");
        }
    }

    #[test]
    fn misfits_name_the_reason() {
        let bad = [
            (
                json!({"type": "string", "max": 2}),
                json!("abc"),
                "must be at most 2 characters",
            ),
            (json!({"type": "string"}), json!(1), "must be a string"),
            (
                json!({"type": "integer", "min": 1}),
                json!(0),
                "must be at least 1",
            ),
            (
                json!({"type": "integer", "max": 1}),
                json!(2),
                "must be at most 1",
            ),
            (json!({"type": "integer"}), json!(1.5), "must be an integer"),
            (
                json!({"type": "number", "max": 1.5}),
                json!(1.6),
                "must be at most 1.5",
            ),
            (json!({"type": "number"}), json!("1"), "must be a number"),
            (
                json!({"type": "boolean"}),
                json!("true"),
                "must be true or false",
            ),
            (
                json!({"type": "date"}),
                json!("2026-02-30"),
                "must be a date (YYYY-MM-DD)",
            ),
            (
                json!({"type": "datetime"}),
                json!("yesterday"),
                "must be an RFC 3339 datetime",
            ),
            (
                json!({"type": "enum", "values": ["a", "b"]}),
                json!("c"),
                "must be one of a, b",
            ),
            (json!({"type": "person"}), json!("nope"), "must be a UUID"),
            (
                json!({"type": "array", "items": {"type": "integer"}}),
                json!(1),
                "must be an array",
            ),
        ];
        for (k, v, reason) in bad {
            assert_eq!(checked(&k, &v), Err(reason.to_owned()), "{k}");
        }
        let item = check(
            "tags",
            &kind(json!({"type": "array", "items": {"type": "integer"}})),
            &json!([1, "x"]),
        )
        .unwrap_err();
        assert_eq!(item.path, "tags[1]");
    }

    #[test]
    fn query_text_parses_into_its_class() {
        let ok = [
            (Class::Int, "42", json!(42)),
            (Class::Num, "2.5", json!(2.5)),
            (Class::Bool, "true", json!(true)),
            (Class::Text, "hi", json!("hi")),
            (Class::Date, "2026-01-02", json!("2026-01-02")),
            (Class::Json, "{\"a\":1}", json!({"a": 1})),
        ];
        for (class, text, want) in ok {
            assert_eq!(parse_text("q", class, text).unwrap(), want, "{text}");
        }
        for (class, text) in [
            (Class::Int, "4.2"),
            (Class::Num, "x"),
            (Class::Bool, "yes"),
            (Class::Uuid, "x"),
            (Class::Json, "{"),
        ] {
            assert!(parse_text("q", class, text).is_err(), "{text}");
        }
        assert_eq!(
            check_class("c", Class::Time, &json!("2026-01-01T00:00:00.5+01:00")).unwrap(),
            json!("2025-12-31T23:00:00.500Z")
        );
    }

    fn spec() -> ApiSpec {
        serde_json::from_value(json!({
            "title": "T",
            "fields": {
                "name": {"type": "string", "required": true},
                "qty": {"type": "integer", "default": 1},
                "owner": {"type": "person", "default": "$actor"},
                "day": {"type": "date", "default": "$today"},
                "at": {"type": "datetime", "default": "$now"},
                "code": {"type": "string", "sequence": {"format": "C-{n}"}},
                "note": {"type": "text"}
            }
        }))
        .unwrap()
    }

    fn body(value: Value) -> Map<String, Value> {
        serde_json::from_value(value).unwrap()
    }

    fn ctx(actor: Option<Uuid>) -> Ctx {
        Ctx {
            actor,
            now: Utc.with_ymd_and_hms(2026, 3, 4, 5, 6, 7).unwrap(),
        }
    }

    #[test]
    fn creates_get_defaults_and_need_required_fields() {
        let me = Uuid::now_v7();
        let made = record(
            &spec(),
            &body(json!({"name": "x"})),
            Mode::Create,
            ctx(Some(me)),
        )
        .unwrap();
        assert_eq!(
            Value::Object(made),
            json!({"name": "x", "qty": 1, "owner": me.to_string(), "day": "2026-03-04", "at": "2026-03-04T05:06:07Z"})
        );
        let nobody = record(
            &spec(),
            &body(json!({"name": "x", "qty": 5})),
            Mode::Create,
            ctx(None),
        )
        .unwrap();
        assert_eq!(nobody["owner"], Value::Null);
        assert_eq!(nobody["qty"], json!(5));
        let cases = [
            (json!({}), "name", "is required"),
            (json!({"name": null}), "name", "is required"),
            (
                json!({"name": "x", "extra": 1}),
                "extra",
                "is not a field of this API",
            ),
            (
                json!({"name": "x", "code": "C-9"}),
                "code",
                "is assigned by the server (sequence); leave it out",
            ),
            (json!({"name": 5}), "name", "must be a string"),
        ];
        for (input, path, reason) in cases {
            let bad = record(&spec(), &body(input.clone()), Mode::Create, ctx(None)).unwrap_err();
            assert_eq!(
                (bad.path.as_str(), bad.reason.as_str()),
                (path, reason),
                "{input}"
            );
        }
    }

    #[test]
    fn patches_touch_only_given_fields() {
        let patch = record(
            &spec(),
            &body(json!({"note": null, "qty": 3, "code": "C-1"})),
            Mode::Patch,
            ctx(None),
        )
        .unwrap();
        assert_eq!(
            Value::Object(patch),
            json!({"note": null, "qty": 3, "code": "C-1"})
        );
        let bad = record(
            &spec(),
            &body(json!({"name": null})),
            Mode::Patch,
            ctx(None),
        )
        .unwrap_err();
        assert_eq!(bad.reason, "is required and cannot be cleared");
        let empty = record(&spec(), &Map::new(), Mode::Patch, ctx(None)).unwrap();
        assert!(empty.is_empty());
    }
}
