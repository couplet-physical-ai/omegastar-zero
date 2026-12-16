//! Byte-level interop with the editor's stack (yjs + @tiptap/y-tiptap 3.3.0): JS → Rust always runs; Rust → JS runs
//! `node tests/interop/interop.mjs check` when Node and `npm ci`-installed `node_modules` exist, else it skips.
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use omz_docmodel::{BlockOp, Doc, FRAGMENT, apply_ops, read_y, validate, write_y};
use serde_json::{Value, json};
use yrs::updates::decoder::Decode;
use yrs::{Doc as YDoc, ReadTxn, StateVector, Transact, Update, XmlFragmentRef};

#[cfg(test)]
#[path = "interop/node.rs"]
mod node;

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const JS_FIXTURES: [(&str, &str); 2] = [
        (
            "every-node",
            include_str!("interop/fixtures/every-node.js.json"),
        ),
        (
            "every-node-edited",
            include_str!("interop/fixtures/every-node-edited.js.json"),
        ),
    ];

    fn case(src: &str) -> Value {
        serde_json::from_str(src).unwrap_or_else(|e| panic!("fixture: {e}"))
    }

    fn load(c: &Value) -> (YDoc, XmlFragmentRef) {
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        for u in c["updates"].as_array().unwrap_or(&Vec::new()) {
            let bytes = B64
                .decode(u.as_str().unwrap_or(""))
                .unwrap_or_else(|e| panic!("b64: {e}"));
            let update = Update::decode_v1(&bytes).unwrap_or_else(|e| panic!("decode: {e}"));
            y.transact_mut()
                .apply_update(update)
                .unwrap_or_else(|e| panic!("apply: {e}"));
        }
        (y, frag)
    }

    #[test]
    fn js_updates_read_exactly() {
        for (name, src) in JS_FIXTURES {
            let c = case(src);
            let (y, frag) = load(&c);
            let expected =
                validate(c["expected"].clone()).unwrap_or_else(|e| panic!("{name}: {e}"));
            assert_eq!(
                read_y(&y.transact(), &frag),
                expected,
                "{name}: Rust reads exactly what y-tiptap wrote"
            );
        }
    }

    fn ops(v: Value) -> Vec<BlockOp> {
        serde_json::from_value(v).unwrap_or_else(|e| panic!("ops: {e}"))
    }

    /// The production path: a doc made by the editor binding, edited by `apply_ops` and `write_y`.
    fn edited_by_rust() -> (Value, Doc) {
        let c = case(JS_FIXTURES[0].1);
        let (y, frag) = load(&c);
        let batch = ops(json!([
            {"op": "replace_text", "block_id": "p1aaaaaaaa", "find": "bold ", "replace": "BOLDER bold "},
            {"op": "insert_after", "block_id": "h1aaaaaaaa", "blocks": [
                {"type": "paragraph", "content": [{"type": "text", "text": "inserted by rust ✓ 😀"}]}]},
            {"op": "set_attrs", "block_id": "p1aaaaaaaa", "attrs": {"textAlign": "right"}},
            {"op": "delete", "block_id": "hr1aaaaaaa"},
            {"op": "replace_text", "block_id": "p6aaaaaaaa", "find": "Name", "replace": "Full name"},
        ]));
        apply_ops(&mut y.transact_mut(), &frag, &batch).unwrap_or_else(|e| panic!("{e}"));
        let mut json = read_y(&y.transact(), &frag).to_json();
        let panel = json["content"]
            .as_array_mut()
            .and_then(|b| b.iter_mut().find(|b| b["type"] == "panel"));
        if let Some(p) = panel {
            p["content"][0]["content"][0]["text"] = json!("Careful now");
        }
        let next = validate(json).unwrap_or_else(|e| panic!("{e}"));
        write_y(&mut y.transact_mut(), &frag, &next);
        let full = y
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let read = read_y(&y.transact(), &frag);
        assert_eq!(read, next);
        let out = json!({"updates": [B64.encode(full)], "expected": read.to_json(), "anchors": c["anchors"].clone()});
        (out, read)
    }

    fn written_from_scratch() -> Value {
        let c = case(JS_FIXTURES[0].1);
        let doc = validate(c["expected"].clone()).unwrap_or_else(|e| panic!("{e}"));
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut y.transact_mut(), &frag, &doc);
        let full = y
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        json!({"updates": [B64.encode(full)], "expected": doc.to_json()})
    }

    #[test]
    fn rust_updates_read_by_y_tiptap() {
        let (edited, doc) = edited_by_rust();
        assert!(doc.find_block("hr1aaaaaaa").is_none());
        let Some(work) = node::workdir() else { return };
        let dir = node::batch_dir("interop");
        let write =
            |name: &str, v: &Value| fs::write(dir.join(format!("{name}.rust.json")), v.to_string());
        write("edited-by-rust", &edited).unwrap_or_else(|e| panic!("{e}"));
        write("written-from-scratch", &written_from_scratch()).unwrap_or_else(|e| panic!("{e}"));
        let out = node::run(&work, "check", &dir, 120);
        let report = String::from_utf8_lossy(&out.stdout);
        assert!(
            out.status.success(),
            "y-tiptap refused Rust's bytes:\n{report}\n{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let parsed: Value =
            serde_json::from_str(&report).unwrap_or_else(|e| panic!("{e}: {report}"));
        assert_eq!(parsed["checked"], json!(2));
        eprintln!("{report}");
        if dir.exists() {
            fs::remove_dir_all(&dir).unwrap();
        }
    }
}
