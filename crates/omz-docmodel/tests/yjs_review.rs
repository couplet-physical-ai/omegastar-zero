// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The Yjs writer against review 1: reviewer repros, `read_y(write_y(edit(d))) == edit(d)` over generated documents
//! for every block op and whole-document write, and y-tiptap taking every resulting Yjs state unchanged.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::cast_possible_truncation,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
#[cfg(test)]
#[path = "yjs_review/generate.rs"]
mod generate;
#[cfg(test)]
#[path = "yjs_review/harness.rs"]
mod harness;
#[cfg(test)]
#[path = "interop/node.rs"]
mod node;
#[cfg(test)]
#[path = "yjs_review/opsgen.rs"]
mod opsgen;
#[cfg(test)]
#[path = "yjs_review/oracle.rs"]
mod oracle;
#[cfg(test)]
#[path = "yjs_review/regress.rs"]
mod regress;
#[cfg(test)]
#[path = "yjs_review/regress_budget.rs"]
mod regress_budget;
#[cfg(test)]
#[path = "yjs_review/regress_deep.rs"]
mod regress_deep;
#[cfg(test)]
#[path = "yjs_review/regress_holder.rs"]
mod regress_holder;
#[cfg(test)]
#[path = "yjs_review/regress_ids.rs"]
mod regress_ids;
#[cfg(test)]
#[path = "yjs_review/restructure.rs"]
mod restructure;
#[cfg(test)]
#[path = "yjs_review/unread.rs"]
mod unread;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use proptest::prelude::*;
use serde_json::{Value, json};
use std::env;
use std::fs;
use yrs::{ReadTxn, StateVector, Transact};

/// Cases per property run (`DOCMODEL_CASES` raises it for a long run).
#[cfg(test)]
fn cases(default: u32) -> u32 {
    env::var("DOCMODEL_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

/// A Yjs state as an interop case: the full update and the document Rust reads from it.
#[cfg(test)]
pub fn interop_case(y: &yrs::Doc, frag: &yrs::XmlFragmentRef) -> Value {
    let update = y
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let read = omz_docmodel::read_y(&y.transact(), frag);
    json!({"updates": [B64.encode(update)], "expected": read.to_json()})
}

/// A Yjs state y-tiptap must take unchanged, with no JSON to compare (Rust reads only part of the page).
#[cfg(test)]
pub fn state_case(y: &yrs::Doc) -> Value {
    let update = y
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    json!({"updates": [B64.encode(update)], "expected": Value::Null})
}

/// `interop_case`, comparing JSON only when the whole page is readable (deeper content is kept, not read).
#[cfg(test)]
pub fn kept_case(y: &yrs::Doc, frag: &yrs::XmlFragmentRef, readable: bool) -> Value {
    let mut v = interop_case(y, frag);
    if !readable {
        v["expected"] = Value::Null;
    }
    v
}

/// Runs y-tiptap over `states` (name, case) as one batch: every state must be taken unchanged.
#[cfg(test)]
pub fn accept_states(batch: &str, states: Vec<(String, Value)>) {
    let Some(work) = node::workdir() else { return };
    let dir = node::batch_dir(batch);
    for (name, v) in &states {
        fs::write(dir.join(format!("{name}.rust.json")), v.to_string())
            .unwrap_or_else(|e| panic!("{e}"));
    }
    let out = node::run(&work, "accept", &dir, 600);
    let report = String::from_utf8_lossy(&out.stdout);
    assert!(
        out.status.success(),
        "y-tiptap refused or altered Rust's Yjs:\n{report}\n{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let parsed: Value = serde_json::from_str(&report).unwrap_or_else(|e| panic!("{e}: {report}"));
    assert_eq!(parsed["checked"].as_u64(), Some(states.len() as u64));
    eprintln!("y-tiptap accepted {} Yjs states ({batch})", states.len());
    if dir.exists() {
        fs::remove_dir_all(&dir).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    proptest! {
        #![proptest_config(ProptestConfig { cases: cases(192), failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn edits_read_back_as_the_model(seed in any::<u64>(), edit in 0..harness::EDITS.len()) {
            if let Err(e) = harness::run(seed, edit) {
                prop_assert!(false, "{}", e);
            }
        }

        #[test]
        fn unread_content_survives_every_edit(seed in any::<u64>(), edit in 0..unread::EDITS) {
            if let Err(e) = unread::run(seed, edit) {
                prop_assert!(false, "{}", e);
            }
        }
    }

    #[test]
    fn y_tiptap_accepts_every_generated_state() {
        let n = u64::from(cases(240));
        let mut states: Vec<(String, Value)> = regress::interop_states();
        for seed in 0..n {
            let edit = (seed % harness::EDITS.len() as u64) as usize;
            let case = harness::run(seed.wrapping_mul(7919).wrapping_add(13), edit)
                .unwrap_or_else(|e| panic!("{e}"));
            if let Some(c) = case {
                states.push((
                    format!("gen-{seed}-{}", harness::EDITS[edit]),
                    interop_case(&c.y, &c.frag),
                ));
            }
        }
        accept_states("accept", states);
    }
}
