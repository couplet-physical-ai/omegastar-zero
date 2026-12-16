//! Docs transactions and their audit rows, plus the access decisions ([`acl`]) and access list rows ([`grants`])
//! every route reads and writes through.

pub mod acl;
pub mod grants;
#[cfg(test)]
mod pg_tests;

use omz_core::{AppState, Result, audit};
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use crate::caller::Caller;

/// A docs transaction.
pub type Tx = Transaction<'static, Postgres>;

/// How long a docs write waits for a row lock before failing.
/// One held row never parks a request behind a whole batch.
pub const LOCK_TIMEOUT: &str = "3s";

/// A write transaction whose row-lock waits end after [`LOCK_TIMEOUT`].
pub async fn begin(state: &AppState) -> Result<Tx> {
    let mut tx = state.db()?.pool().begin().await?;
    sqlx::query("SELECT set_config('lock_timeout', $1, true)")
        .bind(LOCK_TIMEOUT)
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

/// A read-only REPEATABLE READ transaction: an access decision and the rows read after it see one moment.
pub async fn snapshot(state: &AppState) -> Result<Tx> {
    Ok(state
        .db()?
        .pool()
        .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .await?)
}

/// Appends `action` on `target`, such as `page:<id>`, to the audit log inside `tx`.
/// `data` gains `api_key_id` when the caller came with an API key,
/// and `via_agent` when an agent made the request through MCP.
pub async fn audit(
    tx: &mut Tx,
    caller: &Caller,
    action: &str,
    target: &str,
    mut data: Map<String, Value>,
) -> Result<Uuid> {
    if let Some(key) = caller.api_key_id() {
        data.insert("api_key_id".to_owned(), Value::String(key.to_string()));
    }
    if caller.via_agent() {
        data.insert("via_agent".to_owned(), Value::Bool(true));
    }
    audit::record(
        &mut **tx,
        caller.actor(),
        action,
        target,
        &Value::Object(data),
    )
    .await
}

/// A PATCH field that can be cleared: omitted is `None` (keep), `null` is `Some(None)` (clear).
/// Pair with `#[serde(default)]`.
pub fn nullable<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<Uuid>>, D::Error> {
    Option::<Uuid>::deserialize(deserializer).map(Some)
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use uuid::Uuid;

    use super::nullable;

    #[derive(Debug, Deserialize, PartialEq)]
    #[expect(clippy::option_option, reason = "the shape nullable fills")]
    struct Patch {
        #[serde(default, deserialize_with = "nullable")]
        parent: Option<Option<Uuid>>,
    }

    #[test]
    fn nullable_fields_tell_omitted_from_null() {
        let id = Uuid::from_u128(7);
        let cases = [
            ("{}".to_owned(), None),
            (r#"{"parent":null}"#.to_owned(), Some(None)),
            (format!(r#"{{"parent":"{id}"}}"#), Some(Some(id))),
        ];
        for (json, want) in cases {
            assert_eq!(
                serde_json::from_str::<Patch>(&json).unwrap(),
                Patch { parent: want },
                "{json}"
            );
        }
        assert!(serde_json::from_str::<Patch>(r#"{"parent":"x"}"#).is_err());
    }
}
