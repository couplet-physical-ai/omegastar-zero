//! Yjs values as the reader sees them: item ids, the ids derived from them, attribute values as JSON, text
//! formatting as marks.
use crate::ids::derived_block_id;
use crate::model::Mark;
use serde_json::{Map, Value};
use yrs::branch::Branch;
use yrs::types::Attrs;
use yrs::{Any, ID, Out, XmlElementRef};

/// The element's Yjs item id (root types have none: they read as client 0, clock 0).
pub(super) fn item_id(el: &XmlElementRef) -> ID {
    let branch: &Branch = el.as_ref();
    match branch.id() {
        yrs::BranchID::Nested(id) => id,
        yrs::BranchID::Root(_) => ID::new(yrs::ClientID::new(0), 0),
    }
}

/// A block id derived from the element's Yjs item id.
pub(super) fn item_block_id(el: &XmlElementRef) -> String {
    let id = item_id(el);
    derived_block_id(id.client.get(), id.clock)
}

/// Text formatting attributes → marks. `name--hash` keys (overlapping marks) map back to `name`.
pub(super) fn marks_of(attrs: Attrs) -> Vec<Mark> {
    let mut marks: Vec<Mark> = attrs
        .into_iter()
        .filter(|(k, _)| k.as_ref() != "ychange")
        .map(|(k, v)| {
            let attrs = match out_to_json(Out::Any(v)) {
                Some(Value::Object(m)) => m,
                _ => Map::new(),
            };
            Mark {
                kind: mark_name(&k).to_string(),
                attrs,
            }
        })
        .collect();
    marks.sort_by(|a, b| a.kind.cmp(&b.kind));
    marks
}

/// y-prosemirror's `yattr2markname`: strips a `--` + 8 base64 characters suffix.
fn mark_name(key: &str) -> &str {
    let b = key.as_bytes();
    let n = b.len();
    let hashed = n > 10
        && b.get(n - 10..n - 8).unwrap_or_default() == b"--"
        && b.get(n - 8..)
            .unwrap_or_default()
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/' | b'='));
    if hashed {
        key.get(..n - 10).unwrap_or_default()
    } else {
        key
    }
}

/// Most nested arrays and maps a value may have and still read (the schema's deepest, `integerArray`, has one).
const MAX_VALUE_NESTING: usize = 8;

/// A Yjs value as JSON; shared types, non-finite numbers and values nested past `MAX_VALUE_NESTING` have none.
pub(super) fn out_to_json(v: Out) -> Option<Value> {
    match v {
        Out::Any(Any::Undefined) => None,
        Out::Any(a) if shallow(&a) => serde_json::to_value(&a).ok(),
        Out::Any(_)
        | Out::YText(_)
        | Out::YArray(_)
        | Out::YMap(_)
        | Out::YXmlElement(_)
        | Out::YXmlFragment(_)
        | Out::YXmlText(_)
        | Out::YDoc(_)
        | Out::UndefinedRef(_) => None,
    }
}

/// True when `a` nests at most `MAX_VALUE_NESTING` arrays and maps (a heap stack: serde would recurse).
fn shallow(a: &Any) -> bool {
    let mut stack = vec![(a, 0usize)];
    while let Some((v, above)) = stack.pop() {
        let kids: Vec<&Any> = match v {
            Any::Array(xs) => xs.iter().collect(),
            Any::Map(m) => m.values().collect(),
            Any::Null
            | Any::Undefined
            | Any::Bool(_)
            | Any::Number(_)
            | Any::String(_)
            | Any::Buffer(_) => continue,
        };
        if above >= MAX_VALUE_NESTING {
            return false;
        }
        stack.extend(kids.into_iter().map(|k| (k, above + 1)));
    }
    true
}

#[cfg(test)]
mod tests {
    use super::mark_name;

    #[test]
    fn hashed_mark_keys_map_back() {
        assert_eq!(mark_name("comment--AbCd12+/"), "comment");
        assert_eq!(mark_name("bold"), "bold");
        assert_eq!(mark_name("--abcdefgh"), "--abcdefgh");
    }
}
