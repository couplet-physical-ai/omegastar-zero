// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! DAMAGED-DROP: whole-page writes never delete an inline element the read could not show; an edited block that
//! lost its placeholder is refused by `check_unread_inline` before `write_y` (then nothing is written).
#[cfg(test)]
#[path = "inline_damage/cases.rs"]
mod cases;
#[cfg(test)]
#[path = "inline_damage/fixtures.rs"]
mod fixtures;
#[cfg(test)]
#[path = "inline_damage/hostile.rs"]
mod hostile;
#[cfg(test)]
#[path = "inline_damage/page.rs"]
mod page;
#[cfg(test)]
#[path = "inline_damage/prop.rs"]
mod prop;

use proptest::prelude::*;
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

    proptest! {
        #![proptest_config(ProptestConfig { cases: cases(128), failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn whole_page_writes_keep_or_refuse_unread_inline(seed in any::<u64>()) {
            if let Err(e) = prop::run(seed) {
                prop_assert!(false, "{}", e);
            }
        }
    }
}
