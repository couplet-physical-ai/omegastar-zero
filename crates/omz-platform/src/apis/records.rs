use chrono::{DateTime, Utc};
use omz_core::{Actor, Error, Result, audit, ids};
use serde_json::{Map, Value, json};
use sqlx::error::ErrorKind;
use sqlx::types::Json;
use sqlx::{AssertSqlSafe, PgConnection, PgExecutor};
use uuid::Uuid;

use super::migrate::index_name;
use super::query::{Sql, expect as expect_sql};
use super::spec::{ApiSpec, Class, FieldKind, Transition, quote, table};
use super::values::{self, Ctx, Mode};
use crate::error::{invalid_input, refused};

/// A live config API as one request sees it.
#[derive(Debug)]
pub(crate) struct Api {
    pub(crate) slug: String,
    pub(crate) spec: ApiSpec,
}

/// How a request holds the API's spec: reads take it as is, writes keep it from changing until they commit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Hold {
    Read,
    Write,
}

/// The live API `slug`, or `404`.
pub(crate) async fn load(conn: impl PgExecutor<'_>, slug: &str, hold: Hold) -> Result<Api> {
    let sql = match hold {
        Hold::Read => "SELECT spec FROM omz.platform_apis WHERE slug = $1 AND status = 'live'",
        Hold::Write => {
            "SELECT spec FROM omz.platform_apis WHERE slug = $1 AND status = 'live' FOR SHARE"
        }
    };
    let spec: Option<Json<ApiSpec>> = sqlx::query_scalar(sql)
        .bind(slug)
        .fetch_optional(conn)
        .await?;
    let Json(spec) = spec.ok_or(Error::NotFound { what: "api" })?;
    Ok(Api {
        slug: slug.to_owned(),
        spec,
    })
}

/// Runs `sql`, one JSON value per row.
pub(crate) async fn rows(conn: impl PgExecutor<'_>, sql: Sql) -> Result<Vec<Value>> {
    let mut query = sqlx::query_scalar(AssertSqlSafe(sql.text));
    for bind in sql.binds {
        query = query.bind(bind);
    }
    Ok(query.fetch_all(conn).await?)
}

/// One record, or `404`.
pub(crate) async fn get(conn: impl PgExecutor<'_>, api: &Api, id: Uuid) -> Result<Value> {
    fetch(conn, api, id, "").await
}

async fn fetch(conn: impl PgExecutor<'_>, api: &Api, id: Uuid, suffix: &str) -> Result<Value> {
    let sql = format!(
        "SELECT to_jsonb(t.*) FROM {} t WHERE t.id = $1{suffix}",
        table(&api.slug)
    );
    let row: Option<Value> = sqlx::query_scalar(AssertSqlSafe(sql))
        .bind(id)
        .fetch_optional(conn)
        .await?;
    row.ok_or(Error::NotFound { what: "record" })
}

/// A record id from a path or a body: any UUID for lookups.
pub(crate) fn parse_id(text: &str) -> Result<Uuid> {
    Uuid::parse_str(text).map_err(|error| Error::BadRequest {
        code: "invalid_id",
        message: format!("id: {error}"),
    })
}

/// Who writes and when.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Writer<'a> {
    pub(crate) api: &'a Api,
    pub(crate) actor: &'a Actor,
    pub(crate) now: DateTime<Utc>,
}

impl Writer<'_> {
    fn ctx(&self) -> Ctx {
        Ctx {
            actor: self.actor.person(),
            now: self.now,
        }
    }

    fn table(&self) -> String {
        table(&self.api.slug)
    }

    async fn audit(
        &self,
        conn: &mut PgConnection,
        verb: &str,
        id: Uuid,
        data: &Value,
    ) -> Result<()> {
        let slug = &self.api.slug;
        audit::record(
            conn,
            self.actor,
            &format!("x.{slug}.{verb}"),
            &format!("x/{slug}/{id}"),
            data,
        )
        .await?;
        Ok(())
    }

    /// Creates a record from a create body (which may carry a client-chosen v7 `id`).
    pub(crate) async fn create(
        &self,
        conn: &mut PgConnection,
        mut input: Map<String, Value>,
    ) -> Result<Value> {
        let id = match input.remove("id").filter(|v| !v.is_null()) {
            None => ids::require_v7(None)?,
            Some(Value::String(text)) => ids::require_v7(Some(parse_id(&text)?))?,
            Some(other) => {
                return Err(invalid_input("id", &format!("must be a UUID, not {other}")));
            }
        };
        let spec = &self.api.spec;
        let mut data = values::record(spec, &input, Mode::Create, self.ctx())?;
        for (name, rule) in &spec.rules.transitions {
            if let Some(to) = data.get(name).and_then(Value::as_str) {
                starts(name, rule, to)?;
            }
        }
        check_refs(conn, spec, &data).await?;
        self.assign_sequences(conn, &mut data).await?;
        let person = self.actor.person();
        data.insert("id".into(), json!(id));
        data.insert("created_by".into(), json!(person));
        data.insert("updated_by".into(), json!(person));
        let columns: Vec<String> = data.keys().map(|k| quote(k)).collect();
        let columns = columns.join(", ");
        let table = self.table();
        let sql = format!(
            "INSERT INTO {table} AS t ({columns}) SELECT {columns} \
             FROM jsonb_populate_record(NULL::{table}, $1) RETURNING to_jsonb(t.*)"
        );
        let row: Value = sqlx::query_scalar(AssertSqlSafe(sql))
            .bind(Value::Object(data))
            .fetch_one(&mut *conn)
            .await
            .map_err(|error| unique_refusal(&self.api.slug, error))?;
        self.audit(conn, "create", id, &json!({ "record": row }))
            .await?;
        Ok(row)
    }

    async fn assign_sequences(
        &self,
        conn: &mut PgConnection,
        data: &mut Map<String, Value>,
    ) -> Result<()> {
        for (name, field) in &self.api.spec.fields {
            let Some(sequence) = field.kind.sequence() else {
                continue;
            };
            let n: i64 = sqlx::query_scalar(
                "INSERT INTO omz.platform_sequences AS s (slug, field, last) VALUES ($1, $2, $3) \
                 ON CONFLICT (slug, field) DO UPDATE SET last = s.last + 1 RETURNING last",
            )
            .bind(&self.api.slug)
            .bind(name)
            .bind(sequence.start)
            .fetch_one(&mut *conn)
            .await?;
            let width = usize::from(sequence.pad);
            let value = sequence.format.replacen("{n}", &format!("{n:0width$}"), 1);
            data.insert(name.clone(), Value::String(value));
        }
        Ok(())
    }

    /// Applies a patch body; `expect` must match the stored record first.
    pub(crate) async fn update(
        &self,
        conn: &mut PgConnection,
        id: Uuid,
        patch: Map<String, Value>,
        expect: Option<&Map<String, Value>>,
    ) -> Result<Value> {
        let stored = self.lock(conn, id).await?;
        let spec = &self.api.spec;
        if spec.rules.append_only {
            return Err(append_only());
        }
        self.check_expect(conn, id, expect).await?;
        let mut patch = values::record(spec, &patch, Mode::Patch, self.ctx())?;
        keep_rules(spec, &stored, &mut patch)?;
        check_refs(conn, spec, &patch).await?;
        if patch.is_empty() {
            return Ok(stored);
        }
        let sets: Vec<String> = patch
            .keys()
            .map(|k| format!("{} = r.{}", quote(k), quote(k)))
            .collect();
        let table = self.table();
        let sql = format!(
            "UPDATE {table} AS t SET {}, updated_at = now(), updated_by = $3 \
             FROM jsonb_populate_record(NULL::{table}, $1) AS r WHERE t.id = $2 RETURNING to_jsonb(t.*)",
            sets.join(", ")
        );
        let changed = Value::Object(patch);
        let row: Value = sqlx::query_scalar(AssertSqlSafe(sql))
            .bind(&changed)
            .bind(id)
            .bind(self.actor.person())
            .fetch_one(&mut *conn)
            .await
            .map_err(|error| unique_refusal(&self.api.slug, error))?;
        self.audit(
            conn,
            "update",
            id,
            &json!({ "patch": changed, "record": row }),
        )
        .await?;
        Ok(row)
    }

    /// Deletes a record; `expect` must match the stored record first.
    pub(crate) async fn delete(
        &self,
        conn: &mut PgConnection,
        id: Uuid,
        expect: Option<&Map<String, Value>>,
    ) -> Result<()> {
        let stored = self.lock(conn, id).await?;
        let rules = &self.api.spec.rules;
        if rules.append_only {
            return Err(append_only());
        }
        if rules.no_delete {
            return Err(refused(
                "no_delete",
                "records of this API are never deleted".into(),
            ));
        }
        self.check_expect(conn, id, expect).await?;
        sqlx::query(AssertSqlSafe(format!(
            "DELETE FROM {} WHERE id = $1",
            self.table()
        )))
        .bind(id)
        .execute(&mut *conn)
        .await?;
        self.audit(conn, "delete", id, &json!({ "record": stored }))
            .await
    }

    async fn lock(&self, conn: &mut PgConnection, id: Uuid) -> Result<Value> {
        fetch(&mut *conn, self.api, id, " FOR UPDATE").await
    }

    async fn check_expect(
        &self,
        conn: &mut PgConnection,
        id: Uuid,
        expect: Option<&Map<String, Value>>,
    ) -> Result<()> {
        let Some(expect) = expect else {
            return Ok(());
        };
        let mut sql = Sql::default();
        let id = sql.cast(Class::Uuid, json!(id));
        let clause = expect_sql(&self.api.spec, &mut sql, expect)?;
        sql.text = format!(
            "SELECT to_jsonb(EXISTS (SELECT 1 FROM {} t WHERE t.id = {id} AND {clause}))",
            self.table()
        );
        let holds = rows(&mut *conn, sql).await?;
        if holds.first() == Some(&Value::Bool(true)) {
            Ok(())
        } else {
            Err(refused(
                "precondition_failed",
                "the stored record does not match expect".into(),
            ))
        }
    }
}

fn append_only() -> Error {
    refused(
        "append_only",
        "records of this API are never updated or deleted".into(),
    )
}

/// Immutable and sequence fields keep their stored value; transition fields move only as allowed.
/// A sequence field that repeats its stored value is dropped from the patch.
fn keep_rules(spec: &ApiSpec, stored: &Value, patch: &mut Map<String, Value>) -> Result<()> {
    let now = |name: &str, patch: &Map<String, Value>| patch.get(name).cloned();
    for (name, field) in &spec.fields {
        let Some(new) = now(name, patch) else {
            continue;
        };
        let old = stored.get(name).unwrap_or(&Value::Null);
        let fixed = field.kind.sequence().is_some() || spec.rules.immutable.contains(name);
        if fixed && same(&field.kind, old, &new) {
            if field.kind.sequence().is_some() {
                patch.remove(name);
            }
        } else if fixed && !old.is_null() {
            return Err(refused(
                "immutable",
                format!("{name} cannot change once set (stored {old})"),
            ));
        } else if field.kind.sequence().is_some() {
            return Err(invalid_input(
                name,
                "is assigned by the server (sequence); leave it out",
            ));
        }
        if let Some(rule) = spec.rules.transitions.get(name) {
            moves(name, rule, old.as_str(), new.as_str())?;
        }
    }
    Ok(())
}

/// Two stored values are the same; datetimes compare as instants.
fn same(kind: &FieldKind, a: &Value, b: &Value) -> bool {
    let instant = |v: &Value| {
        v.as_str()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
    };
    match kind {
        FieldKind::Datetime => instant(a) == instant(b),
        FieldKind::String { .. }
        | FieldKind::Text { .. }
        | FieldKind::Integer { .. }
        | FieldKind::Number { .. }
        | FieldKind::Boolean
        | FieldKind::Date
        | FieldKind::Enum { .. }
        | FieldKind::Ref { .. }
        | FieldKind::Person
        | FieldKind::Json
        | FieldKind::Array { .. } => a == b,
    }
}

fn starts(name: &str, rule: &Transition, to: &str) -> Result<()> {
    if rule.initial.is_empty() || rule.initial.iter().any(|v| v == to) {
        return Ok(());
    }
    Err(refused(
        "invalid_transition",
        format!(
            "{name} cannot start as {to} (it starts as {})",
            rule.initial.join(" or ")
        ),
    ))
}

fn moves(name: &str, rule: &Transition, from: Option<&str>, to: Option<&str>) -> Result<()> {
    match (from, to) {
        (None, None) => Ok(()),
        (None, Some(to)) => starts(name, rule, to),
        (Some(_), None) => Err(refused(
            "invalid_transition",
            format!("{name} cannot be cleared"),
        )),
        (Some(from), Some(to)) if from == to => Ok(()),
        (Some(from), Some(to)) => match rule.allowed.get(from) {
            Some(next) if next.iter().any(|v| v == to) => Ok(()),
            Some(next) if !next.is_empty() => Err(refused(
                "invalid_transition",
                format!(
                    "{name} cannot move from {from} to {to} (allowed: {})",
                    next.join(", ")
                ),
            )),
            Some(_) | None => Err(refused(
                "invalid_transition",
                format!("{name} cannot move from {from}: {from} is final"),
            )),
        },
    }
}

/// Every set `ref` field points at a record of its API.
async fn check_refs(
    conn: &mut PgConnection,
    spec: &ApiSpec,
    data: &Map<String, Value>,
) -> Result<()> {
    for (name, field) in &spec.fields {
        let (FieldKind::Ref { to }, Some(id)) =
            (&field.kind, data.get(name).and_then(Value::as_str))
        else {
            continue;
        };
        let live: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM omz.platform_apis WHERE slug = $1)")
                .bind(to)
                .fetch_one(&mut *conn)
                .await?;
        let found = live
            && sqlx::query_scalar::<_, bool>(AssertSqlSafe(format!(
                "SELECT EXISTS (SELECT 1 FROM {} WHERE id = $1)",
                table(to)
            )))
            .bind(parse_id(id)?)
            .fetch_one(&mut *conn)
            .await?;
        if !found {
            return Err(invalid_input(
                name,
                &format!("no {to} record has the id {id}"),
            ));
        }
    }
    Ok(())
}

/// A unique violation as `409 conflict` naming the rule; other errors unchanged.
fn unique_refusal(slug: &str, error: sqlx::Error) -> Error {
    let Some(db) = error
        .as_database_error()
        .filter(|db| db.kind() == ErrorKind::UniqueViolation)
    else {
        return error.into();
    };
    let prefix = index_name(slug, "");
    let message = match db.constraint().and_then(|c| c.strip_prefix(&prefix)) {
        Some(rule) => format!("unique rule {rule}: another record already has these values"),
        None => "a record with this id already exists".to_owned(),
    };
    refused("conflict", message)
}

#[cfg(test)]
mod tests {
    use serde_json::{Map, Value, json};

    use super::{keep_rules, moves, same};
    use crate::apis::spec::{ApiSpec, FieldKind, Transition};

    fn rule() -> Transition {
        serde_json::from_value(json!({"initial": ["draft"], "allowed": {"draft": ["sent"], "sent": ["done", "draft"], "done": []}})).unwrap()
    }

    fn code(result: omz_core::Result<()>) -> (String, String) {
        let body = result.unwrap_err().body().error;
        (body.code, body.message)
    }

    #[test]
    fn transitions_follow_allowed_moves() {
        for (from, to) in [
            (None, None),
            (None, Some("draft")),
            (Some("draft"), Some("sent")),
            (Some("sent"), Some("sent")),
            (Some("sent"), Some("draft")),
        ] {
            assert!(moves("s", &rule(), from, to).is_ok(), "{from:?} {to:?}");
        }
        let refusals = [
            (
                None,
                Some("sent"),
                "s cannot start as sent (it starts as draft)",
            ),
            (Some("draft"), None, "s cannot be cleared"),
            (
                Some("draft"),
                Some("done"),
                "s cannot move from draft to done (allowed: sent)",
            ),
            (
                Some("done"),
                Some("draft"),
                "s cannot move from done: done is final",
            ),
        ];
        for (from, to, message) in refusals {
            assert_eq!(
                code(moves("s", &rule(), from, to)),
                ("invalid_transition".to_owned(), message.to_owned())
            );
        }
        let open = Transition::default();
        assert!(moves("s", &open, None, Some("x")).is_ok());
        assert_eq!(
            code(moves("s", &open, Some("x"), Some("y"))).1,
            "s cannot move from x: x is final"
        );
    }

    #[test]
    fn datetimes_compare_as_instants() {
        let kind = FieldKind::Datetime;
        assert!(same(
            &kind,
            &json!("2026-01-01T02:00:00+02:00"),
            &json!("2026-01-01T00:00:00Z")
        ));
        assert!(!same(
            &kind,
            &json!("2026-01-01T02:00:00Z"),
            &json!("2026-01-01T00:00:00Z")
        ));
        assert!(!same(&FieldKind::Person, &json!("a"), &json!("b")));
        assert!(same(&FieldKind::Json, &json!([1]), &json!([1])));
    }

    fn spec() -> ApiSpec {
        serde_json::from_value(json!({
            "title": "T",
            "fields": {
                "code": {"type": "string", "sequence": {"format": "C-{n}"}},
                "part": {"type": "string"},
                "state": {"type": "enum", "values": ["draft", "sent"]},
                "note": {"type": "text"}
            },
            "rules": {"immutable": ["part"], "transitions": {"state": {"allowed": {"draft": ["sent"]}}}}
        }))
        .unwrap()
    }

    fn keep(stored: &Value, patch: &Value) -> Result<Value, (String, String)> {
        let mut patch: Map<String, Value> = patch.as_object().cloned().unwrap_or_default();
        match keep_rules(&spec(), stored, &mut patch) {
            Ok(()) => Ok(Value::Object(patch)),
            Err(error) => {
                let body = error.body().error;
                Err((body.code, body.message))
            }
        }
    }

    #[test]
    fn stored_rules_hold_on_patches() {
        let stored = json!({"code": "C-1", "part": "P", "state": "draft", "note": null});
        assert_eq!(
            keep(&stored, &json!({"code": "C-1", "note": "x"})),
            Ok(json!({"note": "x"}))
        );
        assert_eq!(
            keep(&stored, &json!({"part": "P", "state": "sent"})),
            Ok(json!({"part": "P", "state": "sent"}))
        );
        assert_eq!(
            keep(&stored, &json!({"code": "C-2"})),
            Err((
                "immutable".to_owned(),
                "code cannot change once set (stored \"C-1\")".to_owned()
            ))
        );
        assert_eq!(
            keep(&stored, &json!({"part": "Q"})),
            Err((
                "immutable".to_owned(),
                "part cannot change once set (stored \"P\")".to_owned()
            ))
        );
        assert_eq!(
            keep(&stored, &json!({"state": "draft"})),
            Ok(json!({"state": "draft"}))
        );
        assert_eq!(
            keep(&stored, &json!({"state": null})).unwrap_err().0,
            "invalid_transition"
        );
        let unset = json!({"code": null, "part": null, "state": "sent"});
        assert_eq!(
            keep(&unset, &json!({"part": "P"})),
            Ok(json!({"part": "P"}))
        );
        assert_eq!(
            keep(&unset, &json!({"code": "C-9"})),
            Err((
                "invalid_input".to_owned(),
                "code: is assigned by the server (sequence); leave it out".to_owned()
            ))
        );
        assert_eq!(
            keep(&unset, &json!({"state": "draft"})).unwrap_err().0,
            "invalid_transition"
        );
    }
}
