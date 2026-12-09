use std::collections::BTreeSet;

use serde::Serialize;
use utoipa::ToSchema;

use super::spec::{ApiSpec, Issue, Unique, quote, table};

/// One step of the schema change a spec save makes to the API's table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Change {
    CreateTable,
    AddColumn {
        field: String,
        column_type: &'static str,
    },
    RenameColumn {
        from: String,
        to: String,
    },
    DropColumn {
        field: String,
    },
    CreateUnique {
        name: String,
        fields: Vec<String>,
    },
    DropUnique {
        name: String,
    },
}

impl Change {
    /// The DDL statement of this step on the table of `slug`.
    pub(crate) fn ddl(&self, slug: &str) -> String {
        let table = table(slug);
        match self {
            Self::CreateTable => format!(
                "CREATE TABLE {table} (id uuid PRIMARY KEY, \
                 created_at timestamptz NOT NULL DEFAULT now(), \
                 updated_at timestamptz NOT NULL DEFAULT now(), \
                 created_by uuid, updated_by uuid)"
            ),
            Self::AddColumn { field, column_type } => {
                format!(
                    "ALTER TABLE {table} ADD COLUMN {} {column_type}",
                    quote(field)
                )
            }
            Self::RenameColumn { from, to } => format!(
                "ALTER TABLE {table} RENAME COLUMN {} TO {}",
                quote(from),
                quote(to)
            ),
            Self::DropColumn { field } => {
                format!("ALTER TABLE {table} DROP COLUMN {}", quote(field))
            }
            Self::CreateUnique { name, fields } => {
                let columns: Vec<String> = fields.iter().map(|f| quote(f)).collect();
                format!(
                    "CREATE UNIQUE INDEX {} ON {table} ({})",
                    quote(&index_name(slug, name)),
                    columns.join(", ")
                )
            }
            Self::DropUnique { name } => {
                format!(
                    "DROP INDEX IF EXISTS omz.{}",
                    quote(&index_name(slug, name))
                )
            }
        }
    }
}

/// The index that holds the unique rule `rule` of `slug`; at most 58 characters.
pub(crate) fn index_name(slug: &str, rule: &str) -> String {
    format!("x_{}__{rule}", slug.replace('-', "_"))
}

/// The steps that take the table of `old` to `new`; with no `old` the table is created.
/// A stored field that `new` leaves out is dropped only when `drop` names it.
/// A new field with `from` renames that stored field. A column never changes its type.
pub(crate) fn plan(
    old: Option<&ApiSpec>,
    new: &ApiSpec,
    drop: &[String],
) -> Result<Vec<Change>, Vec<Issue>> {
    let Some(old) = old else {
        let mut changes = vec![Change::CreateTable];
        changes.extend(
            new.fields
                .iter()
                .map(|(name, f)| add(name, f.kind.class().pg())),
        );
        changes.extend(new.rules.unique.iter().map(create_unique));
        return Ok(changes);
    };
    let mut issues = Vec::new();
    let renames = renames(old, new, &mut issues);
    let mut drops = Vec::new();
    for (name, field) in &old.fields {
        let moved = renames.iter().any(|(from, _)| from == name);
        match new.fields.get(name) {
            Some(now) if now.kind.class() != field.kind.class() => issues.push(issue(
                &format!("fields.{name}"),
                &format!(
                    "changes the column type from {} to {}; add a new field instead",
                    field.kind.class().pg(),
                    now.kind.class().pg()
                ),
            )),
            Some(_) => {}
            None if moved => {}
            None if drop.contains(name) => drops.push(Change::DropColumn {
                field: name.clone(),
            }),
            None => issues.push(issue(
                &format!("fields.{name}"),
                "was removed; list it in drop to delete its column and its data",
            )),
        }
    }
    for (i, name) in drop.iter().enumerate() {
        if !old.fields.contains_key(name) || new.fields.contains_key(name) {
            issues.push(issue(
                &format!("drop[{i}]"),
                "must name a stored field the spec removes",
            ));
        }
    }
    if !issues.is_empty() {
        return Err(issues);
    }
    let renamed_to: BTreeSet<&str> = renames.iter().map(|(_, to)| to.as_str()).collect();
    let mut changes = unique_drops(old, new, &renames);
    changes.extend(renames.iter().map(|(from, to)| Change::RenameColumn {
        from: from.clone(),
        to: to.clone(),
    }));
    changes.extend(drops);
    changes.extend(
        new.fields
            .iter()
            .filter(|(name, _)| {
                !old.fields.contains_key(*name) && !renamed_to.contains(name.as_str())
            })
            .map(|(name, f)| add(name, f.kind.class().pg())),
    );
    changes.extend(unique_creates(old, new, &renames));
    Ok(changes)
}

fn add(name: &str, column_type: &'static str) -> Change {
    Change::AddColumn {
        field: name.to_owned(),
        column_type,
    }
}

fn create_unique(unique: &Unique) -> Change {
    Change::CreateUnique {
        name: unique.name.clone(),
        fields: unique.fields.clone(),
    }
}

fn issue(path: &str, reason: &str) -> Issue {
    Issue {
        path: path.to_owned(),
        reason: reason.to_owned(),
    }
}

/// `(stored name, new name)` of every new field whose `from` names a stored field.
fn renames(old: &ApiSpec, new: &ApiSpec, issues: &mut Vec<Issue>) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (name, field) in &new.fields {
        let Some(from) = field
            .from
            .as_ref()
            .filter(|_| !old.fields.contains_key(name))
        else {
            continue;
        };
        let path = format!("fields.{name}.from");
        match old.fields.get(from) {
            None => issues.push(issue(&path, "names no stored field")),
            Some(_) if new.fields.contains_key(from) => {
                issues.push(issue(
                    &path,
                    "the spec still has that field; remove it to rename it",
                ));
            }
            Some(stored) if stored.kind.class() != field.kind.class() => {
                issues.push(issue(&path, "a rename keeps the column type"));
            }
            Some(_) if out.iter().any(|(f, _)| f == from) => {
                issues.push(issue(&path, "another field already renames it"));
            }
            Some(_) => out.push((from.clone(), name.clone())),
        }
    }
    out
}

/// The rule as the stored table sees it, its fields renamed.
fn renamed(unique: &Unique, renames: &[(String, String)]) -> Vec<String> {
    unique
        .fields
        .iter()
        .map(|f| {
            renames
                .iter()
                .find(|(from, _)| from == f)
                .map_or_else(|| f.clone(), |(_, to)| to.clone())
        })
        .collect()
}

fn unique_drops(old: &ApiSpec, new: &ApiSpec, renames: &[(String, String)]) -> Vec<Change> {
    old.rules
        .unique
        .iter()
        .filter(|u| {
            let fields = renamed(u, renames);
            !new.rules
                .unique
                .iter()
                .any(|n| n.name == u.name && n.fields == fields)
        })
        .map(|u| Change::DropUnique {
            name: u.name.clone(),
        })
        .collect()
}

fn unique_creates(old: &ApiSpec, new: &ApiSpec, renames: &[(String, String)]) -> Vec<Change> {
    new.rules
        .unique
        .iter()
        .filter(|n| {
            !old.rules
                .unique
                .iter()
                .any(|u| u.name == n.name && renamed(u, renames) == n.fields)
        })
        .map(create_unique)
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{Change, index_name, plan};
    use crate::apis::spec::{ApiSpec, Issue};

    fn spec(fields: &Value, unique: &Value) -> ApiSpec {
        serde_json::from_value(json!({"title": "T", "fields": fields, "rules": {"unique": unique}}))
            .unwrap()
    }

    fn base() -> ApiSpec {
        spec(
            &json!({"name": {"type": "string"}, "qty": {"type": "integer"}}),
            &json!([{"name": "by_name", "fields": ["name"]}]),
        )
    }

    fn reasons(result: Result<Vec<Change>, Vec<Issue>>) -> Vec<(String, String)> {
        result
            .unwrap_err()
            .into_iter()
            .map(|i| (i.path, i.reason))
            .collect()
    }

    #[test]
    fn a_new_api_creates_its_table_columns_and_indexes() {
        let changes = plan(None, &base(), &[]).unwrap();
        assert_eq!(
            changes,
            [
                Change::CreateTable,
                Change::AddColumn {
                    field: "name".into(),
                    column_type: "text"
                },
                Change::AddColumn {
                    field: "qty".into(),
                    column_type: "bigint"
                },
                Change::CreateUnique {
                    name: "by_name".into(),
                    fields: vec!["name".into()]
                },
            ]
        );
    }

    #[test]
    fn the_same_spec_changes_nothing() {
        assert_eq!(plan(Some(&base()), &base(), &[]).unwrap(), []);
    }

    #[test]
    fn new_fields_add_columns_and_new_rules_add_indexes() {
        let new = spec(
            &json!({"name": {"type": "text"}, "qty": {"type": "integer"}, "due": {"type": "date"}}),
            &json!([{"name": "by_name", "fields": ["name"]}, {"name": "pair", "fields": ["name", "due"]}]),
        );
        assert_eq!(
            plan(Some(&base()), &new, &[]).unwrap(),
            [
                Change::AddColumn {
                    field: "due".into(),
                    column_type: "date"
                },
                Change::CreateUnique {
                    name: "pair".into(),
                    fields: vec!["name".into(), "due".into()]
                },
            ]
        );
    }

    #[test]
    fn from_renames_the_column_and_keeps_the_index() {
        let new = spec(
            &json!({"title": {"type": "string", "from": "name"}, "qty": {"type": "integer"}}),
            &json!([{"name": "by_name", "fields": ["title"]}]),
        );
        assert_eq!(
            plan(Some(&base()), &new, &[]).unwrap(),
            [Change::RenameColumn {
                from: "name".into(),
                to: "title".into()
            }]
        );
        let again = plan(Some(&new), &new, &[]).unwrap();
        assert_eq!(again, []);
    }

    #[test]
    fn changed_rules_are_rebuilt() {
        let new = spec(
            &json!({"name": {"type": "string"}, "qty": {"type": "integer"}}),
            &json!([{"name": "by_name", "fields": ["name", "qty"]}]),
        );
        assert_eq!(
            plan(Some(&base()), &new, &[]).unwrap(),
            [
                Change::DropUnique {
                    name: "by_name".into()
                },
                Change::CreateUnique {
                    name: "by_name".into(),
                    fields: vec!["name".into(), "qty".into()]
                },
            ]
        );
    }

    #[test]
    fn removing_a_field_needs_drop() {
        let new = spec(
            &json!({"name": {"type": "string"}}),
            &json!([{"name": "by_name", "fields": ["name"]}]),
        );
        assert_eq!(
            reasons(plan(Some(&base()), &new, &[])),
            [(
                "fields.qty".to_owned(),
                "was removed; list it in drop to delete its column and its data".to_owned()
            )]
        );
        assert_eq!(
            plan(Some(&base()), &new, &["qty".to_owned()]).unwrap(),
            [Change::DropColumn {
                field: "qty".into()
            }]
        );
    }

    #[test]
    fn refusals_name_their_path() {
        let cases = [
            (
                json!({"name": {"type": "integer"}, "qty": {"type": "integer"}}),
                vec![],
                vec!["fields.name"],
            ),
            (
                json!({"name": {"type": "string"}, "qty": {"type": "integer"}, "x": {"type": "string", "from": "nope"}}),
                vec![],
                vec!["fields.x.from"],
            ),
            (
                json!({"name": {"type": "string"}, "qty": {"type": "integer"}, "x": {"type": "string", "from": "name"}}),
                vec![],
                vec!["fields.x.from"],
            ),
            (
                json!({"name": {"type": "string"}, "x": {"type": "string", "from": "qty"}}),
                vec![],
                vec!["fields.x.from", "fields.qty"],
            ),
            (
                json!({"name": {"type": "string"}, "qty": {"type": "integer"}}),
                vec!["qty".to_owned()],
                vec!["drop[0]"],
            ),
            (
                json!({"name": {"type": "string"}, "qty": {"type": "integer"}}),
                vec!["zzz".to_owned()],
                vec!["drop[0]"],
            ),
        ];
        for (fields, drop, paths) in cases {
            let new = spec(&fields, &json!([{"name": "by_name", "fields": ["name"]}]));
            let got = reasons(plan(Some(&base()), &new, &drop));
            assert_eq!(
                got.into_iter().map(|(p, _)| p).collect::<Vec<_>>(),
                paths,
                "{fields}"
            );
        }
        let twice = spec(
            &json!({"name": {"type": "string"}, "a": {"type": "integer", "from": "qty"}, "b": {"type": "integer", "from": "qty"}}),
            &json!([{"name": "by_name", "fields": ["name"]}]),
        );
        assert_eq!(
            reasons(plan(Some(&base()), &twice, &[])),
            [(
                "fields.b.from".to_owned(),
                "another field already renames it".to_owned()
            )]
        );
    }

    #[test]
    fn ddl_quotes_names_and_uses_the_slug_table() {
        let cases = [
            (
                Change::AddColumn {
                    field: "order".into(),
                    column_type: "bigint",
                },
                "ALTER TABLE omz.x_buy_list ADD COLUMN \"order\" bigint",
            ),
            (
                Change::RenameColumn {
                    from: "a".into(),
                    to: "b".into(),
                },
                "ALTER TABLE omz.x_buy_list RENAME COLUMN \"a\" TO \"b\"",
            ),
            (
                Change::DropColumn { field: "a".into() },
                "ALTER TABLE omz.x_buy_list DROP COLUMN \"a\"",
            ),
            (
                Change::CreateUnique {
                    name: "u".into(),
                    fields: vec!["a".into(), "b".into()],
                },
                "CREATE UNIQUE INDEX \"x_buy_list__u\" ON omz.x_buy_list (\"a\", \"b\")",
            ),
            (
                Change::DropUnique { name: "u".into() },
                "DROP INDEX IF EXISTS omz.\"x_buy_list__u\"",
            ),
        ];
        for (change, sql) in cases {
            assert_eq!(change.ddl("buy-list"), sql);
        }
        assert!(
            Change::CreateTable
                .ddl("buy-list")
                .starts_with("CREATE TABLE omz.x_buy_list (id uuid PRIMARY KEY")
        );
        assert_eq!(index_name("a-b", "r"), "x_a_b__r");
    }
}
