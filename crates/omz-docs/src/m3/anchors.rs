//! Inline comment anchors: shape and size checks, then the canonical copy that is stored and served.
//! Each position keeps the shape of `Y.relativePositionToJSON`, each id only `{client, clock}`.
//! The editor resolves anchors; the page is never read.

use axum::http::StatusCode;
use omz_core::{Error, Result};
use serde_json::{Map, Value, json};

/// Longest `quote`, in characters.
pub const MAX_QUOTE_CHARS: usize = 2000;
/// Longest `quote`, in UTF-8 bytes.
pub const MAX_QUOTE_BYTES: usize = 6144;
/// Largest anchor, serialized.
pub const MAX_ANCHOR_BYTES: usize = 8 * 1024;
/// The page document's shared type, the only root a position may name.
pub const FRAGMENT: &str = "default";
/// Yjs client ids are 53-bit.
const MAX_CLIENT: u64 = (1 << 53) - 1;

type KeyCheck = fn(&Value) -> bool;

/// Every key an anchor may carry: its check and what the check wants.
const KEYS: &[(&str, KeyCheck, &str)] = &[
    (
        "start",
        position_or_null,
        "must be a Yjs relative position in the page's document or null",
    ),
    (
        "end",
        position_or_null,
        "must be a Yjs relative position in the page's document or null",
    ),
    (
        "quote",
        quote_ok,
        "must be a string of at most 2000 characters and 6144 bytes",
    ),
    (
        "blockId",
        block_id_ok,
        "must be an editor block id (^[A-Za-z0-9_-]{6,64}$)",
    ),
    (
        "offset",
        offset_ok,
        "must be a non-negative integer of at most 4294967295",
    ),
];
const REQUIRED: &[&str] = &["start", "end", "quote"];

/// Checks a client's anchor (known keys, types, caps) and returns its canonical copy.
pub fn check(anchor: &Value) -> Result<Value> {
    let object = anchor
        .as_object()
        .ok_or_else(|| invalid("anchor must be an object {start, end, quote}".to_owned()))?;
    if serde_json::to_vec(anchor).map_or(usize::MAX, |bytes| bytes.len()) > MAX_ANCHOR_BYTES {
        return Err(invalid(format!(
            "anchor is at most {} KiB serialized",
            MAX_ANCHOR_BYTES / 1024
        )));
    }
    object
        .iter()
        .try_for_each(|(key, value)| key_ok(key, value))?;
    if let Some(key) = REQUIRED.iter().find(|key| !object.contains_key(**key)) {
        return Err(invalid(format!("anchor.{key} is required")));
    }
    Ok(canonical(object))
}

fn canonical(object: &Map<String, Value>) -> Value {
    let one = |(key, value): (&String, &Value)| {
        let value = if matches!(key.as_str(), "start" | "end") {
            position(value)
        } else {
            value.clone()
        };
        (key.clone(), value)
    };
    Value::Object(object.iter().map(one).collect())
}

fn position(value: &Value) -> Value {
    let Some(position) = value.as_object() else {
        return Value::Null;
    };
    let one = |(key, value): (&String, &Value)| {
        let value = match key.as_str() {
            "item" | "type" => id_of(value),
            _ => value.clone(),
        };
        (key.clone(), value)
    };
    Value::Object(position.iter().map(one).collect())
}

fn id_of(value: &Value) -> Value {
    match (value.get("client"), value.get("clock")) {
        (Some(client), Some(clock)) => json!({"client": client, "clock": clock}),
        _ => Value::Null,
    }
}

fn key_ok(key: &str, value: &Value) -> Result<()> {
    let Some((_, ok, want)) = KEYS.iter().find(|(name, ..)| *name == key) else {
        return Err(invalid(format!(
            "anchor.{key} is not an anchor key (start, end, quote, blockId, offset)"
        )));
    };
    if ok(value) {
        Ok(())
    } else {
        Err(invalid(format!("anchor.{key} {want}")))
    }
}

fn invalid(message: String) -> Error {
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code: "docs_anchor_invalid",
        message,
        hint: "Send {start, end, quote} with optional blockId and offset, exactly as the editor builds them.",
    }
}

/// Null, or a relative position: `item` or `type` ids, a `tname` naming the page's fragment, an integer `assoc`.
fn position_or_null(value: &Value) -> bool {
    let Some(position) = value.as_object() else {
        return value.is_null();
    };
    let known = position.iter().all(|(key, value)| match key.as_str() {
        "item" | "type" => id_ok(value),
        "tname" => value.is_null() || value.as_str() == Some(FRAGMENT),
        "assoc" => value.as_i64().is_some(),
        _ => false,
    });
    let anchored = ["item", "type", "tname"]
        .iter()
        .any(|key| position.get(*key).is_some_and(|value| !value.is_null()));
    known && anchored
}

fn id_ok(value: &Value) -> bool {
    if value.is_null() {
        return true;
    }
    let client = value
        .get("client")
        .and_then(Value::as_u64)
        .is_some_and(|client| client <= MAX_CLIENT);
    let clock = value
        .get("clock")
        .and_then(Value::as_u64)
        .is_some_and(|clock| u32::try_from(clock).is_ok());
    client && clock
}

fn quote_ok(value: &Value) -> bool {
    value.as_str().is_some_and(|quote| {
        quote.len() <= MAX_QUOTE_BYTES && quote.chars().count() <= MAX_QUOTE_CHARS
    })
}

fn block_id_ok(value: &Value) -> bool {
    value.as_str().is_some_and(|id| {
        (6..=64).contains(&id.len())
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    })
}

fn offset_ok(value: &Value) -> bool {
    value
        .as_u64()
        .is_some_and(|offset| u32::try_from(offset).is_ok())
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use serde_json::{Value, json};

    use super::{MAX_QUOTE_BYTES, MAX_QUOTE_CHARS, check};

    fn at(client: u64, clock: u64) -> Value {
        json!({"type": null, "tname": null, "item": {"client": client, "clock": clock, "x": 1}, "assoc": 0})
    }

    fn code(anchor: &Value) -> String {
        check(anchor).unwrap_err().body().error.message
    }

    #[test]
    fn an_anchor_is_stored_with_ids_cut_to_client_and_clock() {
        let sent = json!({"start": at(7, 3), "end": null, "quote": "hello", "blockId": "b7Kq_x", "offset": 4});
        let stored = check(&sent).unwrap();
        assert_eq!(
            stored,
            json!({"start": {"type": null, "tname": null, "item": {"client": 7, "clock": 3}, "assoc": 0},
                   "end": null, "quote": "hello", "blockId": "b7Kq_x", "offset": 4})
        );
        let root = json!({"start": {"tname": "default", "assoc": -1}, "end": {"type": {"client": 1, "clock": 0}},
                          "quote": ""});
        assert_eq!(check(&root).unwrap(), root);
        let partial = json!({"start": {"type": {"client": 1}}, "end": null, "quote": ""});
        assert!(check(&partial).is_err());
    }

    fn base() -> Value {
        json!({"start": at(1, 1), "end": at(1, 2), "quote": "q"})
    }

    fn with(key: &str, value: Value) -> Value {
        let mut anchor = base();
        anchor
            .as_object_mut()
            .unwrap()
            .insert(key.to_owned(), value);
        anchor
    }

    #[test]
    fn the_shape_and_positions_are_checked() {
        assert_eq!(
            code(&json!([])),
            "anchor must be an object {start, end, quote}"
        );
        assert!(code(&with("color", json!(1))).starts_with("anchor.color is not an anchor key"));
        assert!(code(&with("start", json!(3))).starts_with("anchor.start must be"));
        assert!(code(&with("end", at(9_007_199_254_740_992, 0))).starts_with("anchor.end must be"));
        assert!(check(&with("end", at(9_007_199_254_740_991, u64::from(u32::MAX)))).is_ok());
        assert!(
            code(&with("end", at(1, u64::from(u32::MAX) + 1))).starts_with("anchor.end must be")
        );
        assert!(
            code(&with("start", json!({"tname": "other"}))).starts_with("anchor.start must be")
        );
        assert!(code(&with("start", json!({"assoc": 0}))).starts_with("anchor.start must be"));
        assert!(
            code(&with("start", json!({"tname": "default", "assoc": "x"})))
                .starts_with("anchor.start")
        );
        assert!(
            code(&with("start", json!({"tname": "default", "z": 1}))).starts_with("anchor.start")
        );
        let mut missing = base();
        missing.as_object_mut().unwrap().remove("quote");
        assert_eq!(code(&missing), "anchor.quote is required");
    }

    #[test]
    fn quotes_are_capped_in_characters_and_bytes() {
        assert!(code(&with("quote", json!(5))).starts_with("anchor.quote must be"));
        assert!(check(&with("quote", json!("a".repeat(MAX_QUOTE_CHARS)))).is_ok());
        assert!(
            code(&with("quote", json!("a".repeat(MAX_QUOTE_CHARS + 1))))
                .starts_with("anchor.quote")
        );
        let wide = "😀".repeat(MAX_QUOTE_BYTES / 4 + 1);
        assert!(code(&with("quote", json!(wide))).starts_with("anchor.quote"));
        assert!(check(&with("quote", json!("😀".repeat(MAX_QUOTE_BYTES / 4)))).is_ok());
        assert!(check(&with("quote", json!("é".repeat(MAX_QUOTE_CHARS)))).is_ok());
    }

    #[test]
    fn block_ids_and_offsets_are_checked() {
        assert!(code(&with("blockId", json!("short"))).starts_with("anchor.blockId"));
        assert!(check(&with("blockId", json!("a".repeat(64)))).is_ok());
        assert!(check(&with("blockId", json!("a-b_c1"))).is_ok());
        assert!(code(&with("blockId", json!("a".repeat(65)))).starts_with("anchor.blockId"));
        assert!(code(&with("blockId", json!("abc def"))).starts_with("anchor.blockId"));
        assert!(code(&with("offset", json!(-1))).starts_with("anchor.offset"));
        assert!(check(&with("offset", json!(u32::MAX))).is_ok());
        assert!(code(&with("offset", json!(u64::from(u32::MAX) + 1))).starts_with("anchor.offset"));
    }

    #[test]
    fn a_large_anchor_is_refused_whole() {
        let big = with("quote", json!("x".repeat(1900)));
        let mut huge = big.clone();
        for key in ["s1", "s2", "s3", "s4", "s5"] {
            huge.as_object_mut()
                .unwrap()
                .insert(key.to_owned(), json!("y".repeat(1900)));
        }
        assert_eq!(code(&huge), "anchor is at most 8 KiB serialized");
        assert!(check(&big).is_ok());
        assert_eq!(
            check(&huge).unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        let mut edge = with("pad", json!(""));
        let pad = 8192 - serde_json::to_vec(&edge).unwrap().len();
        edge = with("pad", json!("y".repeat(pad)));
        assert_eq!(serde_json::to_vec(&edge).unwrap().len(), 8192);
        assert!(
            code(&edge).starts_with("anchor.pad is not an anchor key"),
            "{}",
            code(&edge)
        );
    }
}
