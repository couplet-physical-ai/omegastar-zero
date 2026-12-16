// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Yjs helpers: a page loaded from a document, and the Yjs items each block id sits on, to check that writing a
//! rebase result leaves the typist's items alone.
#![allow(dead_code, reason = "shared by several test crates; each uses a part")]
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use omz_docmodel::{Doc, FRAGMENT, read_y, write_y};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fmt::Write as _;
use yrs::branch::Branch;
use yrs::types::xml::XmlFragment;
use yrs::{Doc as YDoc, GetString, ReadTxn, StateVector, Transact, Xml, XmlFragmentRef, XmlOut};

pub(crate) struct Page {
    pub y: YDoc,
    pub f: XmlFragmentRef,
}

impl Page {
    pub(crate) fn new() -> Page {
        let y = YDoc::new();
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        Page { y, f }
    }

    pub(crate) fn load(doc: &Doc) -> Page {
        let p = Page::new();
        p.write(doc);
        p
    }

    /// `write_y` in its own transaction (never alive across another one: yrs would deadlock).
    pub(crate) fn write(&self, doc: &Doc) {
        let mut txn = self.y.transact_mut();
        write_y(&mut txn, &self.f, doc);
    }

    pub(crate) fn read(&self) -> Doc {
        let txn = self.y.transact();
        read_y(&txn, &self.f)
    }

    /// Block id → its element's Yjs id and its text runs (id and string), at any depth.
    pub(crate) fn items(&self) -> HashMap<String, String> {
        let txn = self.y.transact();
        let mut out = HashMap::new();
        for c in self.f.children(&txn) {
            walk(&txn, &c, &mut out);
        }
        out
    }

    /// The page as an interop case for y-tiptap's accept batch.
    pub(crate) fn case(&self) -> Value {
        let txn = self.y.transact();
        let update = txn.encode_state_as_update_v1(&StateVector::default());
        let read = read_y(&txn, &self.f);
        json!({"updates": [B64.encode(update)], "expected": read.to_json()})
    }
}

fn walk<T: ReadTxn>(txn: &T, n: &XmlOut, out: &mut HashMap<String, String>) {
    let XmlOut::Element(e) = n else { return };
    let b: &Branch = e.as_ref();
    let mut sig = format!("{:?}", b.id());
    for c in e.children(txn) {
        if let XmlOut::Text(t) = &c {
            let tb: &Branch = t.as_ref();
            write!(sig, "|{:?}{:?}", tb.id(), t.get_string(txn)).unwrap_or_default();
        }
        walk(txn, &c, out);
    }
    if let Some(id) = e.get_attribute(txn, "blockId") {
        out.insert(id.to_string(txn), sig);
    }
}
