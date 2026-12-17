use std::collections::BTreeMap;

use omz_core::{Error, Result, audit};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::PgConnection;
use utoipa::ToSchema;

use super::records::{Writer, parse_id};
use crate::error::invalid_input;

const REF_PREFIX: &str = "$ref:";

/// `POST /api/v1/x/<slug>/_batch`: up to 100 writes in one transaction, all or nothing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct BatchBody {
    pub ops: Vec<BatchOp>,
    /// Recorded in the audit entry of the batch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// One write. A string `"$ref:<name>"` in a later op becomes the id of the record created with `ref: <name>`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum BatchOp {
    Create {
        #[schema(value_type = Object)]
        data: Map<String, Value>,
        #[serde(rename = "ref", default, skip_serializing_if = "Option::is_none")]
        reference: Option<String>,
    },
    Update {
        id: String,
        #[schema(value_type = Object)]
        patch: Map<String, Value>,
        /// Field values the stored record must have (null: is null).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schema(value_type = Option<Object>)]
        expect: Option<Map<String, Value>>,
    },
    Delete {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schema(value_type = Option<Object>)]
        expect: Option<Map<String, Value>>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct BatchResult {
    pub results: Vec<OpResult>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct OpResult {
    pub op: String,
    /// The record after the op; null for a delete.
    pub item: Value,
}

/// Runs every op in order on `conn`, which the caller commits.
pub(crate) async fn run(
    conn: &mut PgConnection,
    writer: &Writer<'_>,
    body: BatchBody,
    max_ops: usize,
) -> Result<BatchResult> {
    if body.ops.is_empty() || body.ops.len() > max_ops {
        return Err(invalid_input("ops", &format!("must hold 1-{max_ops} ops")));
    }
    let count = body.ops.len();
    let mut refs = BTreeMap::new();
    let mut results = Vec::with_capacity(count);
    for (i, op) in body.ops.into_iter().enumerate() {
        let op = resolve(op, &refs).map_err(|error| at_op(i, error))?;
        let result = one(conn, writer, op, &mut refs)
            .await
            .map_err(|error| at_op(i, error))?;
        results.push(result);
    }
    let slug = &writer.api.slug;
    audit::record(
        &mut *conn,
        writer.actor,
        &format!("x.{slug}.batch"),
        &format!("x/{slug}"),
        &json!({ "note": body.note, "ops": count }),
    )
    .await?;
    Ok(BatchResult { results })
}

async fn one(
    conn: &mut PgConnection,
    writer: &Writer<'_>,
    op: BatchOp,
    refs: &mut BTreeMap<String, String>,
) -> Result<OpResult> {
    let (name, item) = match op {
        BatchOp::Create { data, reference } => {
            let item = writer.create(conn, data).await?;
            if let Some(reference) = reference {
                let id = item.get("id").and_then(Value::as_str).unwrap_or_default();
                if refs.insert(reference, id.to_owned()).is_some() {
                    return Err(invalid_input("ref", "is used by an earlier create"));
                }
            }
            ("create", item)
        }
        BatchOp::Update { id, patch, expect } => {
            let item = writer
                .update(conn, parse_id(&id)?, patch, expect.as_ref())
                .await?;
            ("update", item)
        }
        BatchOp::Delete { id, expect } => {
            writer.delete(conn, parse_id(&id)?, expect.as_ref()).await?;
            ("delete", Value::Null)
        }
    };
    Ok(OpResult {
        op: name.to_owned(),
        item,
    })
}

/// The op with every `"$ref:<name>"` string replaced by the id it names.
fn resolve(op: BatchOp, refs: &BTreeMap<String, String>) -> Result<BatchOp> {
    let mut value = serde_json::to_value(op)?;
    replace(&mut value, refs)?;
    Ok(serde_json::from_value(value)?)
}

fn replace(value: &mut Value, refs: &BTreeMap<String, String>) -> Result<()> {
    match value {
        Value::String(text) => {
            if let Some(name) = text.strip_prefix(REF_PREFIX) {
                let id = refs
                    .get(name)
                    .ok_or_else(|| invalid_input(text, "names no earlier create's ref"))?;
                *text = id.clone();
            }
            Ok(())
        }
        Value::Array(items) => items.iter_mut().try_for_each(|item| replace(item, refs)),
        Value::Object(map) => map.values_mut().try_for_each(|item| replace(item, refs)),
        Value::Null | Value::Bool(_) | Value::Number(_) => Ok(()),
    }
}

/// The error of op `i`, its message prefixed with `ops[i]: `.
fn at_op(i: usize, error: Error) -> Error {
    if let Error::Domain {
        status,
        code,
        message,
        hint,
    } = error
    {
        Error::Domain {
            status,
            code,
            message: format!("ops[{i}]: {message}"),
            hint,
        }
    } else if let Error::Invalid {
        code,
        message,
        fields,
    } = error
    {
        Error::Invalid {
            code,
            message: format!("ops[{i}]: {message}"),
            fields: fields
                .into_iter()
                .map(|(field, reason)| (format!("ops.{i}.{field}"), reason))
                .collect(),
        }
    } else if let Error::BadRequest { code, message } = error {
        Error::BadRequest {
            code,
            message: format!("ops[{i}]: {message}"),
        }
    } else {
        error
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use axum::http::StatusCode;
    use omz_core::Error;
    use serde_json::json;

    use super::{BatchOp, at_op, invalid_input, resolve};

    #[test]
    fn refs_become_ids_anywhere_in_an_op() {
        let refs = BTreeMap::from([("a".to_owned(), "0199".to_owned())]);
        let op: BatchOp = serde_json::from_value(json!({
            "op": "update", "id": "$ref:a", "patch": {"parent": "$ref:a", "list": ["$ref:a", 1, null, true]},
            "expect": {"x": "$refs"}
        }))
        .unwrap();
        let resolved = serde_json::to_value(resolve(op, &refs).unwrap()).unwrap();
        assert_eq!(
            resolved,
            json!({"op": "update", "id": "0199", "patch": {"parent": "0199", "list": ["0199", 1, null, true]}, "expect": {"x": "$refs"}})
        );
        let unknown: BatchOp =
            serde_json::from_value(json!({"op": "delete", "id": "$ref:b"})).unwrap();
        let error = resolve(unknown, &refs).unwrap_err();
        assert_eq!(
            error.body().error.message,
            "$ref:b: names no earlier create's ref"
        );
    }

    #[test]
    fn op_errors_name_their_index() {
        let domain = at_op(
            2,
            Error::Domain {
                status: StatusCode::CONFLICT,
                code: "immutable",
                message: "part cannot change".into(),
                hint: "h",
            },
        );
        assert_eq!(domain.body().error.message, "ops[2]: part cannot change");
        assert_eq!(domain.status(), StatusCode::CONFLICT);
        let bad = at_op(
            0,
            Error::BadRequest {
                code: "invalid_id",
                message: "id: x".into(),
            },
        );
        assert_eq!(bad.body().error.message, "ops[0]: id: x");
        let input = at_op(3, invalid_input("tags[1]", "must be a string"))
            .body()
            .error;
        assert_eq!(input.message, "ops[3]: tags[1]: must be a string");
        assert_eq!(
            input.fields.into_iter().collect::<Vec<_>>(),
            [("ops.3.tags.1".to_owned(), "must be a string".to_owned())]
        );
        let other = at_op(1, Error::NotFound { what: "record" });
        assert_eq!(other.body().error.message, "record not found");
    }
}
