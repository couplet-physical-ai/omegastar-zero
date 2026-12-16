//! What a presence state in an identity-pinned room may carry: a cursor whose anchor and head decode as Yjs
//! relative positions (anything else breaks the editors that render it).

use serde_json::{Map, Value};

const MAX_TNAME_CHARS: usize = 64;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// `cursor` is absent, null, or `{anchor, head}` with both relative positions.
pub fn cursor_ok(cursor: Option<&Value>) -> bool {
    match cursor {
        None | Some(Value::Null) => true,
        Some(Value::Object(o)) => {
            o.get("anchor").is_some_and(relpos_ok) && o.get("head").is_some_and(relpos_ok)
        }
        Some(_) => false,
    }
}

// Yjs `RelativePosition` JSON: optional item/type ids, tname, assoc; at least one of item, type, tname.
fn relpos_ok(v: &Value) -> bool {
    let Value::Object(o) = v else { return false };
    let fields = id_ok(o.get("item"))
        && id_ok(o.get("type"))
        && tname_ok(o.get("tname"))
        && assoc_ok(o.get("assoc"));
    fields && ["item", "type", "tname"].iter().any(|k| present(o, k))
}

fn present(o: &Map<String, Value>, key: &str) -> bool {
    o.get(key).is_some_and(|v| !v.is_null())
}

fn id_ok(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => true,
        Some(Value::Object(o)) => safe_uint(o.get("client")) && safe_uint(o.get("clock")),
        Some(_) => false,
    }
}

fn safe_uint(v: Option<&Value>) -> bool {
    v.and_then(Value::as_u64)
        .is_some_and(|n| n <= MAX_SAFE_INTEGER)
}

fn tname_ok(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s.chars().count() <= MAX_TNAME_CHARS,
        Some(_) => false,
    }
}

fn assoc_ok(v: Option<&Value>) -> bool {
    matches!(v, None | Some(Value::Null | Value::Number(_)))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::cursor_ok;

    #[test]
    fn cursors_need_two_relative_positions() {
        let pos =
            json!({"type": {"client": 1, "clock": 2}, "tname": null, "item": null, "assoc": 0});
        assert!(cursor_ok(None));
        assert!(cursor_ok(Some(&json!(null))));
        assert!(cursor_ok(Some(&json!({"anchor": pos, "head": pos}))));
        assert!(cursor_ok(Some(
            &json!({"anchor": {"tname": "t"}, "head": {"item": {"client": 3, "clock": 0}}})
        )));
        assert!(!cursor_ok(Some(&json!({"anchor": pos}))));
        assert!(!cursor_ok(Some(&json!({"anchor": pos, "head": {}}))));
        assert!(!cursor_ok(Some(
            &json!({"anchor": pos, "head": {"tname": null, "assoc": 0}})
        )));
        assert!(!cursor_ok(Some(
            &json!({"anchor": pos, "head": {"tname": "t", "item": 5}})
        )));
        assert!(!cursor_ok(Some(
            &json!({"anchor": pos, "head": {"tname": "t", "type": {"client": -1, "clock": 0}}})
        )));
        assert!(!cursor_ok(Some(
            &json!({"anchor": pos, "head": {"tname": "x".repeat(65)}})
        )));
        assert!(!cursor_ok(Some(
            &json!({"anchor": pos, "head": {"tname": "t", "assoc": "left"}})
        )));
        assert!(!cursor_ok(Some(
            &json!({"anchor": pos, "head": {"item": {"client": 9_007_199_254_740_992_u64, "clock": 0}}})
        )));
        assert!(!cursor_ok(Some(&json!("cursor"))));
        assert!(!cursor_ok(Some(&json!({"anchor": 1, "head": pos}))));
    }
}
