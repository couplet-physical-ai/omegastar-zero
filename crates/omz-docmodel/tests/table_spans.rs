// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The shared span vector (contract/docs/schema, shared with the editor; the docs server reads it too): `model_reads` is
//! what this crate's Yjs read gives a stored span, derived from the editor's attr-cases.json rule; both are checked.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::cast_possible_truncation,
    reason = "test arithmetic on small generated sizes"
)]
use omz_docmodel::{FRAGMENT, HtmlOpts, read_full, read_y, to_html};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Doc, Number, ReadTxn, StateVector, Transact, Update, Xml, XmlElementPrelim, XmlFragment,
};
use yrs::{XmlElementRef, XmlTextPrelim};

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../../../contract/docs/schema/fixtures/table_spans.json");
    const ATTR_CASES: &str = include_str!("../../../contract/docs/schema/attr-cases.json");
    const MARK: &str = "@@SPAN@@";

    fn float(v: &Value) -> f64 {
        v.as_f64()
            .unwrap_or_else(|| v.as_str().and_then(|s| s.parse().ok()).unwrap_or(f64::NAN))
    }

    fn any(v: &Value) -> Any {
        match v {
            Value::Null => Any::Null,
            Value::Bool(b) => Any::Bool(*b),
            Value::Number(n) => Any::Number(
                n.as_i64()
                    .map_or_else(|| Number::Float(float(v)), Number::Int),
            ),
            Value::String(s) => Any::String(s.as_str().into()),
            Value::Array(items) => Any::Array(items.iter().map(any).collect()),
            Value::Object(m) => Any::Map(Arc::new(
                m.iter()
                    .map(|(k, v)| (k.clone(), any(v)))
                    .collect::<HashMap<_, _>>(),
            )),
        }
    }

    /// The value's Yjs `Any` bytes; a one-key wrapper picks a tag yrs never writes itself (f64, f32, bigint, ...).
    fn raw(v: &Value) -> Vec<u8> {
        let wrapped = v
            .as_object()
            .filter(|o| o.len() == 1)
            .and_then(|o| o.iter().next());
        match wrapped.map(|(k, x)| (k.as_str(), x)) {
            Some(("f64", x)) => [&[123u8][..], &float(x).to_be_bytes()].concat(),
            Some(("f32", x)) => [&[124u8][..], &(float(x) as f32).to_be_bytes()].concat(),
            Some(("bigint", x)) => {
                [&[122u8][..], &x.as_i64().unwrap_or_default().to_be_bytes()].concat()
            }
            Some(("undefined", _)) => vec![127],
            Some(("buffer", x)) => {
                let bytes: Vec<u8> = x
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_u64)
                    .map(|b| b as u8)
                    .collect();
                encoded(&Any::Buffer(bytes.into()))
            }
            _ => encoded(&any(v)),
        }
    }

    fn encoded(a: &Any) -> Vec<u8> {
        let mut out = Vec::new();
        a.encode(&mut out);
        out
    }

    /// A page holding one table cell, and the update that sets the cell's `attr` to the fixture value's exact bytes.
    fn page_with(attr: &str, value: &Value) -> (Vec<u8>, Vec<u8>) {
        let doc = Doc::with_client_id(7);
        let frag = doc.get_or_insert_xml_fragment(FRAGMENT);
        let cell: XmlElementRef = {
            let mut txn = doc.transact_mut();
            let table = frag.push_back(&mut txn, XmlElementPrelim::empty("table"));
            let row = table.push_back(&mut txn, XmlElementPrelim::empty("tableRow"));
            let cell = row.push_back(&mut txn, XmlElementPrelim::empty("tableCell"));
            let para = cell.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            para.push_back(&mut txn, XmlTextPrelim::new("x"));
            cell
        };
        let made = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let before = doc.transact().state_vector();
        cell.insert_attribute(&mut doc.transact_mut(), attr, MARK);
        let set = doc.transact().encode_state_as_update_v1(&before);
        let mark = encoded(&Any::from(MARK));
        let at = set
            .windows(mark.len())
            .position(|w| w == mark)
            .unwrap_or_else(|| panic!("no mark"));
        (
            made,
            [&set[..at], &raw(value)[..], &set[at + mark.len()..]].concat(),
        )
    }

    /// What the read gives the cell's `attr`, and whether the read reported damage.
    fn reads(updates: [&[u8]; 2], attr: &str) -> (Value, bool) {
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment(FRAGMENT);
        {
            let mut txn = doc.transact_mut();
            for u in updates {
                let u = Update::decode_v1(u).unwrap_or_else(|e| panic!("{e}"));
                txn.apply_update(u).unwrap_or_else(|e| panic!("{e}"));
            }
        }
        let txn = doc.transact();
        let page = read_y(&txn, &frag).to_json();
        let cell = page["content"][0]["content"][0]["content"][0].clone();
        assert_eq!(cell["type"], "tableCell", "{page}");
        let damage = read_full(&txn, &frag).damage;
        (
            cell["attrs"][attr].clone(),
            damage.elements > 0 || !damage.lossy.is_empty(),
        )
    }

    #[test]
    fn the_model_reads_every_stored_span_as_the_shared_vector_says() {
        let rows = vector();
        assert_eq!(rows.len(), 35, "the vector as copied");
        let mut wrong = Vec::new();
        for row in &rows {
            let attr = row["attr"].as_str().unwrap_or_default();
            let (made, set) = page_with(attr, &row["value"]);
            let (got, damaged) = reads([&made, &set], attr);
            assert!(
                !damaged,
                "a stored span never makes the cell unreadable: {row}"
            );
            if got != row["model_reads"] {
                wrong.push(format!(
                    "{} {} reads {got}, vector says {}",
                    attr, row["value"], row["model_reads"]
                ));
            }
        }
        assert!(
            wrong.is_empty(),
            "{} rows:\n{}",
            wrong.len(),
            wrong.join("\n")
        );
    }

    fn vector() -> Vec<Value> {
        let v: Value = serde_json::from_str(FIXTURE).unwrap_or_else(|e| panic!("{e}"));
        v["cases"].as_array().cloned().unwrap_or_default()
    }

    /// The vector's `model_reads` and the editor's attr-cases.json `clean` agree on every tableCell span value both carry.
    #[test]
    fn model_reads_is_the_editor_attr_cases_rule() {
        let cases: Vec<Value> = serde_json::from_str(ATTR_CASES).unwrap_or_else(|e| panic!("{e}"));
        let editor = |attr: &str, value: &Value| {
            let row = |c: &&Value| {
                c["node"] == "tableCell"
                    && c["attr"] == attr
                    && c["value"] == *value
                    && c["with"].is_null()
            };
            cases.iter().find(row).map(|c| c["clean"].clone())
        };
        let mut both = 0;
        for row in vector() {
            let attr = row["attr"].as_str().unwrap_or_default();
            if let Some(clean) = editor(attr, &row["value"]) {
                assert_eq!(row["model_reads"], clean, "{row}");
                both += 1;
            }
        }
        assert!(
            both >= 4,
            "the vector and attr-cases.json share {both} cases"
        );
    }

    /// A stored colspan of 1e8 reads, and exports, as 1000: the number the editor's rule gives it.
    #[test]
    fn a_stored_span_of_1e8_exports_as_the_editor_shows_it() {
        let (made, set) = page_with("colspan", &serde_json::json!(100_000_000));
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment(FRAGMENT);
        for u in [&made, &set] {
            let u = Update::decode_v1(u).unwrap_or_else(|e| panic!("{e}"));
            doc.transact_mut()
                .apply_update(u)
                .unwrap_or_else(|e| panic!("{e}"));
        }
        let html = to_html(&read_y(&doc.transact(), &frag), &HtmlOpts::default());
        assert!(html.contains("colspan=\"1000\""), "{html}");
    }

    /// yrs 0.28 decodes a JS bigint (Any tag 122) as an ordinary integer, so the model cannot read it as the editor does
    /// (`Number.isInteger(5n)` is false); the room refuses bigint values instead. Red once yrs keeps them apart.
    #[test]
    fn yrs_cannot_tell_a_bigint_from_an_integer() {
        let (made, set) = page_with("colspan", &serde_json::json!({"bigint": 5}));
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment(FRAGMENT);
        for u in [&made, &set] {
            let u = Update::decode_v1(u).unwrap_or_else(|e| panic!("{e}"));
            doc.transact_mut()
                .apply_update(u)
                .unwrap_or_else(|e| panic!("{e}"));
        }
        let txn = doc.transact();
        let cell = frag
            .successors(&txn)
            .filter_map(yrs::XmlOut::into_xml_element)
            .find(|e| e.tag().as_ref() == "tableCell");
        let got = cell.and_then(|c| c.get_attribute(&txn, "colspan"));
        assert_eq!(got, Some(yrs::Out::Any(Any::Number(Number::Int(5)))));
    }

    /// The crate never writes a `BigInt`: every integer it puts into Yjs is a safe JS integer (yrs writes those as
    /// varints); a JSON write's largest integer (2^53 − 1, a file size) included.
    #[test]
    fn the_model_never_writes_a_bigint() {
        let p = serde_json::json!({"type": "paragraph", "attrs": {"indent": 8}, "content": [{"type": "text", "text": "x"}]});
        let file = serde_json::json!({"type": "file", "attrs": {"size": 9_007_199_254_740_991u64, "name": "f",
        "blobId": "019a8f2e-7c1d-7a3b-9c2e-0123456789ab"}});
        let d = omz_docmodel::validate(serde_json::json!({"type": "doc", "content": [p, file]}))
            .unwrap_or_else(|e| panic!("{e}"));
        let doc = Doc::new();
        let frag = doc.get_or_insert_xml_fragment(FRAGMENT);
        omz_docmodel::write_y(&mut doc.transact_mut(), &frag, &d);
        let txn = doc.transact();
        let unsafe_int = |v: yrs::Out| matches!(v, yrs::Out::Any(Any::Number(Number::Int(n))) if n.unsigned_abs() > (1 << 53) - 1);
        let els: Vec<XmlElementRef> = frag
            .successors(&txn)
            .filter_map(yrs::XmlOut::into_xml_element)
            .collect();
        assert!(els.len() >= 2, "both blocks written");
        assert!(
            !els.iter()
                .any(|e| e.attributes(&txn).any(|(_, v)| unsafe_int(v))),
            "an integer yrs writes as a BigInt"
        );
    }
}
