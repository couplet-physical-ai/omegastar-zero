// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Walks of raw JSON that never recurse (`serde_json`'s own drop does): U+0000 anywhere, and nesting past what a
//! valid document needs.
use serde_json::Value;

/// A U+0000 in any string or key of `v`.
pub(super) fn has_nul(v: &Value) -> bool {
    let mut stack = vec![v];
    while let Some(v) = stack.pop() {
        match v {
            Value::String(s) if s.contains('\0') => return true,
            Value::Array(a) => stack.extend(a),
            Value::Object(o) if o.keys().any(|k| k.contains('\0')) => return true,
            Value::Object(o) => stack.extend(o.values()),
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
        }
    }
    false
}

/// True when `v` nests at most `limit` levels (a scalar is one level).
pub(super) fn nests_within(v: &Value, limit: usize) -> bool {
    let mut stack = vec![(v, 1)];
    while let Some((v, d)) = stack.pop() {
        if d > limit {
            return false;
        }
        match v {
            Value::Array(a) => stack.extend(a.iter().map(|x| (x, d + 1))),
            Value::Object(o) => stack.extend(o.values().map(|x| (x, d + 1))),
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
        }
    }
    true
}

/// Drops `v` one container at a time.
pub(super) fn drop_flat(v: Value) {
    let mut stack = vec![v];
    while let Some(v) = stack.pop() {
        match v {
            Value::Array(a) => stack.extend(a),
            Value::Object(o) => stack.extend(o.into_iter().map(|(_, v)| v)),
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn deep_json_is_walked_and_dropped_flat() {
        let mut v = json!("leaf");
        for _ in 0..100_000 {
            v = Value::Array(vec![v]);
        }
        assert!(
            !nests_within(&v, 104)
                && nests_within(&json!([[1]]), 3)
                && !nests_within(&json!([[1]]), 2)
        );
        assert!(
            !has_nul(&v)
                && has_nul(&json!({"a": [1, {"b\u{0}": 2}]}))
                && has_nul(&json!(["x\u{0}"]))
        );
        drop_flat(v);
    }
}
