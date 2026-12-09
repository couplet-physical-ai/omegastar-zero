use serde_json::Value;

use super::spec::{ApiSpec, Field, FieldKind};

/// `purchase-requests` → `PurchaseRequests`.
pub(crate) fn pascal(slug: &str) -> String {
    slug.split(['-', '_'])
        .map(|part| {
            let mut chars = part.chars();
            chars.next().map_or_else(String::new, |first| {
                format!("{}{}", first.to_ascii_uppercase(), chars.as_str())
            })
        })
        .collect()
}

/// The API's rules in plain words, for agents reading the `OpenAPI` document and `types.ts`.
pub(crate) fn rules(spec: &ApiSpec) -> String {
    let rules = &spec.rules;
    let mut words: Vec<String> = Vec::new();
    for unique in &rules.unique {
        words.push(format!(
            "unique {} ({})",
            unique.name,
            unique.fields.join(", ")
        ));
    }
    if !rules.immutable.is_empty() {
        words.push(format!(
            "never changes once set: {}",
            rules.immutable.join(", ")
        ));
    }
    for (name, rule) in &rules.transitions {
        let moves: Vec<String> = rule
            .allowed
            .iter()
            .flat_map(|(from, to)| to.iter().map(move |to| format!("{from} → {to}")))
            .collect();
        let moves = if moves.is_empty() {
            format!("{name} never moves")
        } else {
            format!("{name} moves only {}", moves.join(", "))
        };
        if rule.initial.is_empty() {
            words.push(moves);
        } else {
            words.push(format!(
                "{name} starts as {}; {moves}",
                rule.initial.join(" or ")
            ));
        }
    }
    if rules.append_only {
        words.push("records are never updated or deleted".into());
    } else if rules.no_delete {
        words.push("records are never deleted".into());
    }
    for (name, field) in &spec.fields {
        if let Some(sequence) = field.kind.sequence() {
            words.push(format!(
                "{name} is assigned by the server as {}",
                sequence.format
            ));
        }
    }
    words.join("; ")
}

/// The TypeScript type of a field's values.
fn ts_type(kind: &FieldKind) -> String {
    match kind {
        FieldKind::Integer { .. } | FieldKind::Number { .. } => "number".into(),
        FieldKind::Boolean => "boolean".into(),
        FieldKind::Json => "unknown".into(),
        FieldKind::Enum { values } => {
            let quoted: Vec<String> = values
                .iter()
                .map(|v| Value::from(v.as_str()).to_string())
                .collect();
            quoted.join(" | ")
        }
        FieldKind::Array { items } => format!("Array<{}>", ts_type(items)),
        FieldKind::String { .. }
        | FieldKind::Text { .. }
        | FieldKind::Date
        | FieldKind::Datetime
        | FieldKind::Ref { .. }
        | FieldKind::Person => "string".into(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Shape {
    Item,
    New,
    Patch,
}

fn members(spec: &ApiSpec, shape: Shape) -> String {
    let mut out = String::new();
    for (name, field) in &spec.fields {
        if field.kind.sequence().is_some() && shape != Shape::Item {
            continue;
        }
        let ty = ts_type(&field.kind);
        let line = match shape {
            Shape::Item if field.required => format!("{name}: {ty};"),
            Shape::Item => format!("{name}: {ty} | null;"),
            Shape::New if field.required && field.default.is_none() => format!("{name}: {ty};"),
            Shape::New => format!("{name}?: {ty};"),
            Shape::Patch if field.required => format!("{name}?: {ty};"),
            Shape::Patch => format!("{name}?: {ty} | null;"),
        };
        out = format!("{out}{}  {line}\n", doc(field));
    }
    out
}

fn doc(field: &Field) -> String {
    let text: Vec<&str> = [field.title.as_deref(), field.description.as_deref()]
        .into_iter()
        .flatten()
        .collect();
    if text.is_empty() {
        return String::new();
    }
    let text = text.join(" — ").replace("*/", "* /").replace('\n', " ");
    format!("  /** {text} */\n")
}

/// `types.ts` of one API: the record, its create and patch bodies, a page and a batch op.
pub(crate) fn typescript(slug: &str, spec: &ApiSpec) -> String {
    let name = pascal(slug);
    let mut about = format!("{} — {}", spec.title, spec.description);
    let rules = rules(spec);
    if !rules.is_empty() {
        about = format!("{about} Rules: {rules}.");
    }
    let about = about.replace("*/", "* /").replace('\n', " ");
    let (item, new, patch) = (
        members(spec, Shape::Item),
        members(spec, Shape::New),
        members(spec, Shape::Patch),
    );
    format!(
        "// Generated for the config API {slug}. Do not edit.\n\n/** {about} */\n\
         export interface {name} {{\n  id: string;\n  created_at: string;\n  updated_at: string;\n  \
         created_by: string | null;\n  updated_by: string | null;\n{item}}}\n\n\
         export interface New{name} {{\n  id?: string;\n{new}}}\n\n\
         export interface {name}Patch {{\n{patch}}}\n\n\
         export interface {name}Page {{\n  items: {name}[];\n  next_cursor: string | null;\n}}\n\n\
         export type {name}BatchOp =\n  | {{ op: \"create\"; data: New{name}; ref?: string }}\n  \
         | {{ op: \"update\"; id: string; patch: {name}Patch; expect?: Partial<{name}> }}\n  \
         | {{ op: \"delete\"; id: string; expect?: Partial<{name}> }};\n"
    )
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{pascal, rules, typescript};
    use crate::apis::spec::ApiSpec;

    fn spec() -> ApiSpec {
        serde_json::from_value(json!({
            "title": "Requests",
            "description": "Asks to buy */ parts.",
            "fields": {
                "code": {"type": "string", "sequence": {"format": "R-{n}"}},
                "part": {"type": "string", "required": true, "title": "Part", "description": "What to buy"},
                "qty": {"type": "integer", "required": true, "default": 1},
                "state": {"type": "enum", "values": ["draft", "sent"]},
                "tags": {"type": "array", "items": {"type": "number"}},
                "extra": {"type": "json"},
                "ok": {"type": "boolean"}
            },
            "rules": {
                "unique": [{"name": "by_part", "fields": ["part", "state"]}],
                "immutable": ["part"],
                "transitions": {"state": {"initial": ["draft"], "allowed": {"draft": ["sent"]}}},
                "no_delete": true
            }
        }))
        .unwrap()
    }

    #[test]
    fn names_become_pascal_case() {
        assert_eq!(pascal("purchase-requests"), "PurchaseRequests");
        assert_eq!(pascal("a"), "A");
        assert_eq!(pascal("x2-y_z"), "X2YZ");
    }

    #[test]
    fn rules_read_as_words() {
        assert_eq!(
            rules(&spec()),
            "unique by_part (part, state); never changes once set: part; \
             state starts as draft; state moves only draft → sent; records are never deleted; \
             code is assigned by the server as R-{n}"
        );
        let mut frozen = spec();
        frozen.rules.append_only = true;
        frozen
            .rules
            .transitions
            .get_mut("state")
            .unwrap()
            .allowed
            .clear();
        frozen
            .rules
            .transitions
            .get_mut("state")
            .unwrap()
            .initial
            .clear();
        assert!(
            rules(&frozen).contains("state never moves; records are never updated or deleted;")
        );
    }

    #[test]
    fn typescript_has_the_record_its_bodies_and_batch_ops() {
        let ts = typescript("buy-list", &spec());
        let expected = [
            "/** Requests — Asks to buy * / parts. Rules: unique by_part",
            "export interface BuyList {\n  id: string;",
            "  code: string | null;\n",
            "  /** Part — What to buy */\n  part: string;\n",
            "  qty: number;\n",
            "  state: \"draft\" | \"sent\" | null;\n",
            "  tags: Array<number> | null;\n",
            "  extra: unknown | null;\n",
            "  ok: boolean | null;\n",
            "export interface NewBuyList {\n  id?: string;\n  extra?: unknown;\n  ok?: boolean;\n  /** Part — What to buy */\n  part: string;\n  qty?: number;\n",
            "export interface BuyListPatch {\n  extra?: unknown | null;\n  ok?: boolean | null;\n  /** Part — What to buy */\n  part?: string;\n  qty?: number;\n  state?: \"draft\" | \"sent\" | null;\n",
            "export interface BuyListPage {\n  items: BuyList[];",
            "| { op: \"update\"; id: string; patch: BuyListPatch; expect?: Partial<BuyList> }",
        ];
        for part in expected {
            assert!(ts.contains(part), "missing {part:?} in\n{ts}");
        }
        let new_body = ts.split("export interface NewBuyList").nth(1).unwrap();
        let new_body = new_body.split('}').next().unwrap();
        assert!(!new_body.contains("code"), "{new_body}");
    }
}
