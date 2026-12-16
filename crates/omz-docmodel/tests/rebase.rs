//! `rebase_onto` / `rebase_read`: stale whole-page writes applied onto the live page (README "Stale whole-page
//! writes (rebase)"). Hand cases per rule, the pinned rules, generated edit sets, y-tiptap acceptance, the cost bound.
#[cfg(test)]
#[path = "cpu_time/mod.rs"]
mod cpu_time;
#[cfg(test)]
#[path = "docgen/mod.rs"]
mod docgen;
#[cfg(test)]
#[path = "rebase/editgen.rs"]
mod editgen;
#[cfg(test)]
#[path = "rebase/edits.rs"]
mod edits;
#[cfg(test)]
#[path = "rebase/hand.rs"]
mod hand;
#[cfg(test)]
#[path = "rebase/inventory.rs"]
mod inventory;
#[cfg(test)]
#[path = "rebase/moves.rs"]
mod moves;
#[cfg(test)]
#[path = "interop/node.rs"]
mod node;
#[cfg(test)]
#[path = "rebase/pinned.rs"]
mod pinned;
#[cfg(test)]
#[path = "rebase/prop.rs"]
mod prop;
#[cfg(test)]
#[path = "rebase/scale.rs"]
mod scale;
#[cfg(test)]
#[path = "rebase/unread.rs"]
mod unread;
#[cfg(test)]
#[path = "rebase/ydoc.rs"]
mod ydoc;

use omz_docmodel::{MarkdownOpts, from_markdown_onto, rebase_onto, to_markdown_with};
use proptest::prelude::*;
use serde_json::Value;
use std::env;

/// Cases per property run (`DOCMODEL_CASES` raises it for a long run).
#[cfg(test)]
fn cases(default: u32) -> u32 {
    env::var("DOCMODEL_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// Pinned 3 for markdown: mine read back from the agent's markdown, onto an unchanged page, is that merge itself.
    fn markdown_two_way(seed: u64) -> Result<(), String> {
        let c = prop::case(seed, 4);
        let mine = edits::edited(&c.base, &c.agent.ops)?;
        let md = to_markdown_with(
            &mine,
            &MarkdownOpts {
                block_ids: true,
                ..MarkdownOpts::default()
            },
        );
        let merged = from_markdown_onto(&c.base, &md);
        match rebase_onto(&c.base, &merged, &c.base) {
            Ok(d) if d == merged => Ok(()),
            Ok(d) => Err(format!("{} != {}", d.to_json(), merged.to_json())),
            Err(e) => Err(format!("{e:?}")),
        }
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: cases(128), failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn disjoint_edit_sets_rebase_to_the_model(seed in any::<u64>()) {
            if let Err(e) = prop::disjoint(seed) {
                prop_assert!(false, "seed {seed}: {e}");
            }
        }

        #[test]
        fn overlapping_edit_sets_name_exactly_the_overlap(seed in any::<u64>()) {
            if let Err(e) = prop::overlap(seed) {
                prop_assert!(false, "seed {seed}: {e}");
            }
        }

        #[test]
        fn markdown_mine_rebases_onto_a_typed_page(seed in any::<u64>()) {
            if let Err(e) = prop::markdown_onto_typed(seed) {
                prop_assert!(false, "seed {seed}: {e}");
            }
        }

        #[test]
        fn markdown_mine_onto_an_unchanged_page_is_the_two_way_merge(seed in any::<u64>()) {
            if let Err(e) = markdown_two_way(seed) {
                prop_assert!(false, "seed {seed}: {e}");
            }
        }
    }

    #[test]
    fn generator_covers_every_edit_and_conflict_kind() {
        prop::coverage(64).unwrap_or_else(|e| panic!("{e}"));
    }

    /// Every Yjs state a rebase wrote (generated disjoint cases) is taken unchanged by y-tiptap.
    #[test]
    fn y_tiptap_accepts_rebased_states() {
        let Some(work) = node::workdir() else { return };
        let dir = node::batch_dir("rebase-accept");
        let mut n = 0;
        for seed in 0..u64::from(cases(96)) {
            let c = prop::disjoint(seed.wrapping_mul(7919).wrapping_add(11))
                .unwrap_or_else(|e| panic!("{e}"));
            let case: Value = c.page.case();
            fs::write(
                dir.join(format!("rebase-{seed}.rust.json")),
                case.to_string(),
            )
            .unwrap_or_else(|e| panic!("{e}"));
            n += 1;
        }
        let out = node::run(&work, "accept", &dir, 600);
        let report = String::from_utf8_lossy(&out.stdout);
        assert!(
            out.status.success(),
            "y-tiptap refused or altered a rebased state:\n{report}\n{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let parsed: Value =
            serde_json::from_str(&report).unwrap_or_else(|e| panic!("{e}: {report}"));
        assert_eq!(parsed["checked"].as_u64(), Some(n));
        eprintln!("y-tiptap accepted {n} rebased Yjs states");
        if dir.exists() {
            fs::remove_dir_all(&dir).unwrap();
        }
    }
}
