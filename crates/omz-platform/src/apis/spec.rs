use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use super::values;

/// Columns every generated table has besides the spec's fields.
pub(crate) const META_COLUMNS: [&str; 5] =
    ["id", "created_at", "updated_at", "created_by", "updated_by"];
const MAX_FIELDS: usize = 100;
const MAX_SLUG: usize = 30;
const MAX_FIELD_NAME: usize = 40;
const MAX_RULE_NAME: usize = 24;

/// A config API: one record type with typed fields, stored in the table `omz.x_<slug>`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ApiSpec {
    pub title: String,
    #[serde(default)]
    pub description: String,
    /// Field name (`^[a-z][a-z0-9_]{0,39}$`) to its type.
    pub fields: BTreeMap<String, Field>,
    /// The string, text or enum fields `q` searches; all of them when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub search: Vec<String>,
    /// The field shown as a record's title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_field: Option<String>,
    #[serde(default, skip_serializing_if = "Rules::is_empty")]
    pub rules: Rules,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct Field {
    #[serde(flatten)]
    pub kind: FieldKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub required: bool,
    /// A literal, or `$actor` (person), `$now` (datetime), `$today` (date).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<Value>,
    /// Renames the column of the stored field with this name instead of adding a new column.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

#[expect(
    clippy::trivially_copy_pass_by_ref,
    reason = "serde's skip_serializing_if passes a reference"
)]
fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FieldKind {
    String {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<u32>,
        /// Assigned by the server on create; never sent by clients.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sequence: Option<Sequence>,
    },
    Text {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<u32>,
    },
    Integer {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<i64>,
    },
    Number {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<f64>,
    },
    Boolean,
    /// `YYYY-MM-DD`
    Date,
    /// RFC 3339
    Datetime,
    Enum {
        values: Vec<String>,
    },
    /// The id of a record of the config API `to`.
    Ref {
        to: String,
    },
    /// The id of a person.
    Person,
    Json,
    Array {
        #[schema(no_recursion)]
        items: Box<FieldKind>,
    },
}

/// How values of a kind are stored and compared.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Class {
    Text,
    Int,
    Num,
    Bool,
    Date,
    Time,
    Uuid,
    Json,
}

impl Class {
    pub(crate) fn pg(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Int => "bigint",
            Self::Num => "double precision",
            Self::Bool => "boolean",
            Self::Date => "date",
            Self::Time => "timestamptz",
            Self::Uuid => "uuid",
            Self::Json => "jsonb",
        }
    }

    /// The class of a meta column.
    pub(crate) fn of_meta(column: &str) -> Option<Self> {
        match column {
            "id" | "created_by" | "updated_by" => Some(Self::Uuid),
            "created_at" | "updated_at" => Some(Self::Time),
            _ => None,
        }
    }
}

impl FieldKind {
    pub(crate) fn class(&self) -> Class {
        match self {
            Self::String { .. } | Self::Text { .. } | Self::Enum { .. } => Class::Text,
            Self::Integer { .. } => Class::Int,
            Self::Number { .. } => Class::Num,
            Self::Boolean => Class::Bool,
            Self::Date => Class::Date,
            Self::Datetime => Class::Time,
            Self::Ref { .. } | Self::Person => Class::Uuid,
            Self::Json | Self::Array { .. } => Class::Json,
        }
    }

    pub(crate) fn sequence(&self) -> Option<&Sequence> {
        match self {
            Self::String { sequence, .. } => sequence.as_ref(),
            Self::Text { .. }
            | Self::Integer { .. }
            | Self::Number { .. }
            | Self::Boolean
            | Self::Date
            | Self::Datetime
            | Self::Enum { .. }
            | Self::Ref { .. }
            | Self::Person
            | Self::Json
            | Self::Array { .. } => None,
        }
    }
}

/// A server-assigned number rendered into `format` at `{n}`, zero-padded to `pad` digits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Sequence {
    pub format: String,
    #[serde(default)]
    pub pad: u8,
    #[serde(default = "first_number")]
    pub start: i64,
}

fn first_number() -> i64 {
    1
}

/// Integrity rules the server checks on every write.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Rules {
    /// Field sets no two records may share while all their values are set.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unique: Vec<Unique>,
    /// Fields that never change once set.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub immutable: Vec<String>,
    /// Enum fields whose value moves only along `allowed`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub transitions: BTreeMap<String, Transition>,
    /// Records are never updated or deleted.
    #[serde(default, skip_serializing_if = "is_false")]
    pub append_only: bool,
    /// Records are never deleted.
    #[serde(default, skip_serializing_if = "is_false")]
    pub no_delete: bool,
}

impl Rules {
    pub(crate) fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Unique {
    /// `^[a-z][a-z0-9_]{0,23}$`
    pub name: String,
    pub fields: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Transition {
    /// Values a new record may start with; any value when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub initial: Vec<String>,
    /// From value to the values it may move to; a value without an entry is final.
    #[serde(default)]
    pub allowed: BTreeMap<String, Vec<String>>,
}

/// One problem in a spec: where and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Issue {
    pub path: String,
    pub reason: String,
}

impl Issue {
    fn at(path: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            reason: reason.into(),
        }
    }
}

/// `^[a-z][a-z0-9-]{0,29}$`: the slug of a config API.
pub(crate) fn is_slug(slug: &str) -> bool {
    word(slug, MAX_SLUG, '-')
}

/// `^[a-z][a-z0-9_]{0,39}$`: a field name, also its column name.
pub(crate) fn is_field_name(name: &str) -> bool {
    word(name, MAX_FIELD_NAME, '_')
}

/// The generated table of a config API: `omz.x_<slug with - as _>`.
pub(crate) fn table(slug: &str) -> String {
    format!("omz.x_{}", slug.replace('-', "_"))
}

/// A checked field name as a quoted SQL identifier.
pub(crate) fn quote(name: &str) -> String {
    format!("\"{name}\"")
}

fn word(text: &str, max: usize, joiner: char) -> bool {
    let mut chars = text.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && text.len() <= max
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == joiner)
}

impl ApiSpec {
    /// Every problem of the spec, empty when it is valid. `refs_ok` says whether a `ref` target exists.
    pub(crate) fn issues(&self, refs_ok: &dyn Fn(&str) -> bool) -> Vec<Issue> {
        let mut out = Vec::new();
        if self.title.trim().is_empty() || self.title.chars().count() > 200 {
            out.push(Issue::at("title", "must be 1-200 characters"));
        }
        if self.fields.is_empty() || self.fields.len() > MAX_FIELDS {
            out.push(Issue::at("fields", "must have 1-100 fields"));
        }
        for (name, field) in &self.fields {
            field_issues(&format!("fields.{name}"), name, field, refs_ok, &mut out);
        }
        self.search_issues(&mut out);
        self.rule_issues(&mut out);
        out
    }

    fn search_issues(&self, out: &mut Vec<Issue>) {
        for (i, name) in self.search.iter().enumerate() {
            if self
                .fields
                .get(name)
                .is_none_or(|f| f.kind.class() != Class::Text)
            {
                out.push(Issue::at(
                    format!("search[{i}]"),
                    "must name a string, text or enum field",
                ));
            }
        }
        if let Some(name) = &self.title_field
            && !self.fields.contains_key(name)
        {
            out.push(Issue::at("title_field", "must name a field"));
        }
    }

    fn rule_issues(&self, out: &mut Vec<Issue>) {
        let mut names = BTreeSet::new();
        for (i, unique) in self.rules.unique.iter().enumerate() {
            let path = format!("rules.unique[{i}]");
            if !word(&unique.name, MAX_RULE_NAME, '_') || !names.insert(unique.name.as_str()) {
                out.push(Issue::at(
                    format!("{path}.name"),
                    "must be a distinct name matching ^[a-z][a-z0-9_]{0,23}$",
                ));
            }
            if unique.fields.is_empty() || unique.fields.len() > 4 {
                out.push(Issue::at(format!("{path}.fields"), "must list 1-4 fields"));
            }
            for (j, name) in unique.fields.iter().enumerate() {
                if self
                    .fields
                    .get(name)
                    .is_none_or(|f| f.kind.class() == Class::Json)
                {
                    out.push(Issue::at(
                        format!("{path}.fields[{j}]"),
                        "must name a field that is not json or array",
                    ));
                }
            }
        }
        for (i, name) in self.rules.immutable.iter().enumerate() {
            if !self.fields.contains_key(name) {
                out.push(Issue::at(
                    format!("rules.immutable[{i}]"),
                    "must name a field",
                ));
            }
        }
        for (name, transition) in &self.rules.transitions {
            self.transition_issues(name, transition, out);
        }
    }

    fn transition_issues(&self, name: &str, transition: &Transition, out: &mut Vec<Issue>) {
        let path = format!("rules.transitions.{name}");
        let Some(FieldKind::Enum { values }) = self.fields.get(name).map(|f| &f.kind) else {
            out.push(Issue::at(path, "must name an enum field"));
            return;
        };
        let known = |value: &String| values.contains(value);
        if !transition.initial.iter().all(known) {
            out.push(Issue::at(
                format!("{path}.initial"),
                "must list values of the field",
            ));
        }
        for (from, to) in &transition.allowed {
            if !known(from) || !to.iter().all(known) {
                out.push(Issue::at(
                    format!("{path}.allowed.{from}"),
                    "must map values of the field to values of the field",
                ));
            }
        }
    }
}

fn field_issues(
    path: &str,
    name: &str,
    field: &Field,
    refs_ok: &dyn Fn(&str) -> bool,
    out: &mut Vec<Issue>,
) {
    if !is_field_name(name) || META_COLUMNS.contains(&name) {
        out.push(Issue::at(
            path,
            "the name must match ^[a-z][a-z0-9_]{0,39}$ and not be id, created_at, updated_at, created_by or updated_by",
        ));
    }
    if let Some(from) = &field.from
        && !is_field_name(from)
    {
        out.push(Issue::at(format!("{path}.from"), "must be a field name"));
    }
    if let Some(reason) = kind_issue(&field.kind, refs_ok) {
        out.push(Issue::at(path, reason));
    }
    if let Some(default) = &field.default
        && let Some(reason) = default_issue(field, default)
    {
        out.push(Issue::at(format!("{path}.default"), reason));
    }
}

fn kind_issue(kind: &FieldKind, refs_ok: &dyn Fn(&str) -> bool) -> Option<String> {
    match kind {
        FieldKind::String { max, sequence } => {
            if max == &Some(0) {
                return Some("max must be at least 1".into());
            }
            sequence.as_ref().and_then(sequence_issue)
        }
        FieldKind::Text { max } => (max == &Some(0)).then(|| "max must be at least 1".into()),
        FieldKind::Integer {
            min: Some(min),
            max: Some(max),
        } if min > max => Some("min must not exceed max".into()),
        FieldKind::Number {
            min: Some(min),
            max: Some(max),
        } if min > max => Some("min must not exceed max".into()),
        FieldKind::Enum { values } => enum_issue(values),
        FieldKind::Ref { to } => {
            (!is_slug(to) || !refs_ok(to)).then(|| format!("to: no config API has the slug {to}"))
        }
        FieldKind::Array { items } => {
            if matches!(items.as_ref(), FieldKind::Array { .. }) {
                Some("items must not be an array".into())
            } else if items.sequence().is_some() {
                Some("items must not have a sequence".into())
            } else {
                kind_issue(items, refs_ok)
            }
        }
        FieldKind::Integer { .. }
        | FieldKind::Number { .. }
        | FieldKind::Boolean
        | FieldKind::Date
        | FieldKind::Datetime
        | FieldKind::Person
        | FieldKind::Json => None,
    }
}

fn enum_issue(values: &[String]) -> Option<String> {
    let distinct: BTreeSet<&String> = values.iter().collect();
    let bad = values.is_empty()
        || distinct.len() != values.len()
        || values
            .iter()
            .any(|v| v.is_empty() || v.chars().count() > 200);
    bad.then(|| "values must be distinct, non-empty strings of at most 200 characters".into())
}

fn sequence_issue(sequence: &Sequence) -> Option<String> {
    if sequence.format.matches("{n}").count() != 1 {
        return Some("sequence.format must contain {n} exactly once".into());
    }
    if sequence.pad > 18 {
        return Some("sequence.pad must be at most 18".into());
    }
    (sequence.start < 0).then(|| "sequence.start must not be negative".into())
}

fn default_issue(field: &Field, default: &Value) -> Option<String> {
    if field.kind.sequence().is_some() {
        return Some("a sequence field takes no default".into());
    }
    let token = default.as_str().filter(|text| text.starts_with('$'));
    match (token, &field.kind) {
        (Some("$actor"), FieldKind::Person)
        | (Some("$now"), FieldKind::Datetime)
        | (Some("$today"), FieldKind::Date) => None,
        (Some(token), _) => Some(format!("{token} does not fit this field type")),
        (None, kind) => values::check("default", kind, default)
            .err()
            .map(|bad| bad.reason),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{ApiSpec, Class, Issue, is_field_name, is_slug};

    fn spec(value: Value) -> ApiSpec {
        serde_json::from_value(value).unwrap()
    }

    fn issues(value: Value) -> Vec<Issue> {
        spec(value).issues(&|to| to == "parts")
    }

    fn paths(value: Value) -> Vec<String> {
        issues(value).into_iter().map(|i| i.path).collect()
    }

    fn good() -> Value {
        json!({
            "title": "Requests",
            "fields": {
                "part": {"type": "ref", "to": "parts", "required": true},
                "qty": {"type": "integer", "min": 1, "max": 100, "default": 1},
                "status": {"type": "enum", "values": ["draft", "sent", "done"], "default": "draft"},
                "serial": {"type": "string", "sequence": {"format": "PR-{n}", "pad": 4}},
                "notes": {"type": "text", "max": 2000},
                "owner": {"type": "person", "default": "$actor"},
                "due": {"type": "date", "default": "$today"},
                "seen": {"type": "datetime", "default": "$now"},
                "tags": {"type": "array", "items": {"type": "string", "max": 20}}
            },
            "search": ["notes", "status"],
            "title_field": "serial",
            "rules": {
                "unique": [{"name": "serial", "fields": ["serial"]}],
                "immutable": ["part"],
                "transitions": {"status": {"initial": ["draft"], "allowed": {"draft": ["sent"], "sent": ["done"]}}}
            }
        })
    }

    #[test]
    fn a_complete_spec_is_valid_and_round_trips() {
        assert_eq!(issues(good()), []);
        let parsed = spec(good());
        let again: ApiSpec =
            serde_json::from_value(serde_json::to_value(&parsed).unwrap()).unwrap();
        assert_eq!(again, parsed);
        assert_eq!(parsed.fields["serial"].kind.sequence().unwrap().start, 1);
    }

    #[test]
    fn unknown_keys_are_refused() {
        let mut value = good();
        value["colour"] = json!("red");
        assert!(serde_json::from_value::<ApiSpec>(value).is_err());
    }

    #[test]
    fn names_follow_their_patterns() {
        for (slug, ok) in [
            ("parts", true),
            ("purchase-requests", true),
            ("a", true),
            ("a2-b", true),
            ("2a", false),
            ("Parts", false),
            ("snake_case", false),
            ("", false),
            ("abcdefghijabcdefghijabcdefghij", true),
            ("abcdefghijabcdefghijabcdefghijk", false),
        ] {
            assert_eq!(is_slug(slug), ok, "{slug}");
        }
        for (name, ok) in [
            ("qty", true),
            ("due_on", true),
            ("due-on", false),
            ("_x", false),
            ("x9", true),
        ] {
            assert_eq!(is_field_name(name), ok, "{name}");
        }
        assert!(is_field_name(&"a".repeat(40)));
        assert!(!is_field_name(&"a".repeat(41)));
    }

    fn field_paths(field: &Value) -> Vec<String> {
        paths(json!({"title": "T", "fields": {"a": field}}))
    }

    #[test]
    fn field_mistakes_are_reported_at_the_field() {
        let cases = [
            json!({"type": "string", "max": 0}),
            json!({"type": "text", "max": 0}),
            json!({"type": "integer", "min": 2, "max": 1}),
            json!({"type": "number", "min": 2.5, "max": 1}),
            json!({"type": "enum", "values": []}),
            json!({"type": "enum", "values": ["x", "x"]}),
            json!({"type": "enum", "values": [""]}),
            json!({"type": "ref", "to": "nope"}),
            json!({"type": "ref", "to": "Parts"}),
            json!({"type": "array", "items": {"type": "array", "items": {"type": "json"}}}),
            json!({"type": "array", "items": {"type": "string", "sequence": {"format": "{n}"}}}),
            json!({"type": "array", "items": {"type": "ref", "to": "nope"}}),
            json!({"type": "string", "sequence": {"format": "N"}}),
            json!({"type": "string", "sequence": {"format": "{n}{n}"}}),
            json!({"type": "string", "sequence": {"format": "{n}", "pad": 19}}),
            json!({"type": "string", "sequence": {"format": "{n}", "start": -1}}),
        ];
        for field in cases {
            assert_eq!(field_paths(&field), ["fields.a"], "{field}");
        }
        for field in [
            json!({"type": "string", "sequence": {"format": "{n}"}, "default": "x"}),
            json!({"type": "integer", "default": "$now"}),
            json!({"type": "integer", "max": 3, "default": 4}),
        ] {
            assert_eq!(field_paths(&field), ["fields.a.default"], "{field}");
        }
        assert_eq!(
            field_paths(&json!({"type": "boolean", "from": "B"})),
            ["fields.a.from"]
        );
        let fine = json!({"type": "string", "sequence": {"format": "N{n}", "pad": 18, "start": 0}});
        assert_eq!(field_paths(&fine), Vec::<String>::new());
    }

    #[test]
    fn spec_mistakes_name_their_path() {
        let a = json!({"a": {"type": "boolean"}});
        let cases = [
            (json!({"title": "", "fields": a}), "title"),
            (json!({"title": "T", "fields": {}}), "fields"),
            (
                json!({"title": "T", "fields": {"id": {"type": "boolean"}}}),
                "fields.id",
            ),
            (
                json!({"title": "T", "fields": {"Bad": {"type": "boolean"}}}),
                "fields.Bad",
            ),
            (
                json!({"title": "T", "fields": a, "search": ["a"]}),
                "search[0]",
            ),
            (
                json!({"title": "T", "fields": a, "title_field": "b"}),
                "title_field",
            ),
        ];
        for (value, path) in cases {
            assert_eq!(paths(value.clone()), [path], "{value}");
        }
    }

    #[test]
    fn rule_mistakes_name_their_path() {
        let rule_paths = |rules: Value| {
            let fields = json!({"a": {"type": "boolean"}, "e": {"type": "enum", "values": ["x"]}, "j": {"type": "json"}});
            paths(json!({"title": "T", "fields": fields, "rules": rules}))
        };
        let cases = [
            (
                json!({"unique": [{"name": "Bad", "fields": ["a"]}]}),
                "rules.unique[0].name",
            ),
            (
                json!({"unique": [{"name": "u", "fields": []}]}),
                "rules.unique[0].fields",
            ),
            (
                json!({"unique": [{"name": "u", "fields": ["j"]}]}),
                "rules.unique[0].fields[0]",
            ),
            (
                json!({"unique": [{"name": "u", "fields": ["zz"]}]}),
                "rules.unique[0].fields[0]",
            ),
            (json!({"immutable": ["b"]}), "rules.immutable[0]"),
            (json!({"transitions": {"a": {}}}), "rules.transitions.a"),
            (
                json!({"transitions": {"e": {"initial": ["y"]}}}),
                "rules.transitions.e.initial",
            ),
            (
                json!({"transitions": {"e": {"allowed": {"x": ["y"]}}}}),
                "rules.transitions.e.allowed.x",
            ),
            (
                json!({"transitions": {"e": {"allowed": {"y": ["x"]}}}}),
                "rules.transitions.e.allowed.y",
            ),
        ];
        for (rules, path) in cases {
            assert_eq!(rule_paths(rules.clone()), [path], "{rules}");
        }
        let fine = json!({"unique": [{"name": "u", "fields": ["a", "e"]}], "immutable": ["a"],
            "transitions": {"e": {"initial": ["x"], "allowed": {"x": ["x"]}}}});
        assert_eq!(rule_paths(fine), Vec::<String>::new());
    }

    #[test]
    fn duplicate_rule_names_and_too_many_fields_are_refused() {
        let value = json!({"title": "T", "fields": {"a": {"type": "boolean"}}, "rules": {"unique": [
            {"name": "u", "fields": ["a"]},
            {"name": "u", "fields": ["a", "a", "a", "a", "a"]}
        ]}});
        assert_eq!(
            paths(value),
            ["rules.unique[1].name", "rules.unique[1].fields"]
        );
        let fields: serde_json::Map<String, Value> = (0..101)
            .map(|i| (format!("f{i}"), json!({"type": "boolean"})))
            .collect();
        assert_eq!(paths(json!({"title": "T", "fields": fields})), ["fields"]);
        let title = "t".repeat(201);
        assert_eq!(
            paths(json!({"title": title, "fields": {"a": {"type": "boolean"}}})),
            ["title"]
        );
    }

    #[test]
    fn limits_are_inclusive() {
        let fields: serde_json::Map<String, Value> = (0..100)
            .map(|i| (format!("f{i}"), json!({"type": "boolean"})))
            .collect();
        let edge = json!({"title": "t".repeat(200), "fields": fields});
        assert_eq!(paths(edge), Vec::<String>::new());
        let kinds = json!({"title": "T", "fields": {
            "a": {"type": "integer", "min": 3, "max": 3},
            "b": {"type": "number", "min": 1.5, "max": 1.5},
            "c": {"type": "number", "min": 1, "max": 2},
            "d": {"type": "enum", "values": ["x".repeat(200)]}
        }, "rules": {"unique": [{"name": "u", "fields": ["a", "b", "c", "d"]}]}});
        assert_eq!(paths(kinds), Vec::<String>::new());
        let over = json!({"title": "T", "fields": {
            "a": {"type": "number", "min": 2, "max": 1},
            "d": {"type": "enum", "values": ["x".repeat(201)]}
        }});
        assert_eq!(paths(over), ["fields.a", "fields.d"]);
    }

    #[test]
    fn meta_columns_have_classes_and_empty_rules_are_left_out() {
        let classes = [
            "id",
            "created_by",
            "updated_by",
            "created_at",
            "updated_at",
            "name",
        ]
        .map(Class::of_meta);
        let uuid = Some(Class::Uuid);
        let time = Some(Class::Time);
        assert_eq!(classes, [uuid, uuid, uuid, time, time, None]);
        let spec: ApiSpec =
            serde_json::from_value(json!({"title": "T", "fields": {"a": {"type": "boolean"}}}))
                .unwrap();
        assert!(serde_json::to_value(&spec).unwrap().get("rules").is_none());
    }
}
