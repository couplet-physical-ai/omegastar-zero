//! Hostile-size bounds for the Yjs writer and block ops (review 1 findings 11, 12, 16): time and peak memory.
//! One test, so nothing else runs in this process while the peak (Linux `VmHWM`, reset per step) is measured.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::cast_precision_loss,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
#[cfg(test)]
mod cpu_time;

use omz_docmodel::{BlockOp, Doc, FRAGMENT, apply_ops, apply_to_doc, read_y, validate, write_y};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::time::Duration;
use yrs::{Doc as YDoc, Transact, XmlFragmentRef};

#[cfg(test)]
fn para(i: usize) -> Value {
    json!({"type": "paragraph", "attrs": {"blockId": format!("p{i:09}")}, "content": [
        {"type": "text", "text": format!("Paragraph {i} with ")},
        {"type": "text", "text": "bold", "marks": [{"type": "bold"}]}]})
}

#[cfg(test)]
fn page(n: usize) -> Doc {
    validate(json!({"type": "doc", "content": (0..n).map(para).collect::<Vec<_>>()}))
        .unwrap_or_else(|e| panic!("{e}"))
}

#[cfg(test)]
fn ydoc() -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    (y, f)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn rss_kb(key: &str) -> Option<usize> {
        let s = fs::read_to_string("/proc/self/status").ok()?;
        s.lines()
            .find(|l| l.starts_with(key))?
            .split_whitespace()
            .nth(1)?
            .parse()
            .ok()
    }

    /// CPU time (the bound) and wall time (ceiling ten times the bound).
    struct Bounded {
        took: Duration,
        wall: Duration,
    }

    /// Runs `f`; returns its result, the time it took and the peak resident memory it added (MB, when measurable).
    fn measure<T>(label: &str, f: impl FnOnce() -> T) -> (T, Bounded, Option<f64>) {
        let reset = fs::write("/proc/self/clear_refs", "5").is_ok();
        let base = rss_kb("VmRSS:");
        let t = cpu_time::Clock::start();
        let out = f();
        let (took, wall) = (t.elapsed(), t.wall());
        let peak = rss_kb("VmHWM:")
            .zip(base)
            .filter(|_| reset)
            .map(|(p, b)| p.saturating_sub(b) as f64 / 1024.0);
        let mb = peak.map_or("?".into(), |p| format!("{p:.1}"));
        eprintln!("BOUND {label:<48} {took:>10.3?} CPU {wall:>10.3?} wall  peak +{mb} MB");
        (out, Bounded { took, wall }, peak)
    }

    fn ops(v: Value) -> Vec<BlockOp> {
        serde_json::from_value(v).unwrap_or_else(|e| panic!("{e}"))
    }

    /// Generous for a loaded debug build; the quadratic versions took minutes.
    fn assert_time(label: &str, t: Bounded, secs: f64) {
        assert!(
            t.took.as_secs_f64() <= secs,
            "{label}: {:?} CPU > {secs} s",
            t.took
        );
        assert!(
            t.wall.as_secs_f64() <= secs * 10.0,
            "{label}: {:?} wall > {} s",
            t.wall,
            secs * 10.0
        );
    }

    fn assert_peak(label: &str, peak: Option<f64>, mb: f64) {
        if let Some(p) = peak {
            assert!(p <= mb, "{label}: peak +{p:.1} MB > {mb} MB");
        }
    }

    fn big_pages() {
        for n in [20_000usize, 60_000] {
            let doc = page(n);
            let (y, f) = ydoc();
            let label = format!("write_y {n} blocks into an empty page");
            let ((), took, _) = measure(&label, || write_y(&mut y.transact_mut(), &f, &doc));
            assert_time(&label, took, if n <= 20_000 { 3.0 } else { 10.0 });
            let mid = format!("p{:09}", n / 2);
            let edit = ops(
                json!([{"op": "replace_text", "block_id": mid, "find": "with", "replace": "WITH"}]),
            );
            let label = format!("apply_ops one block of {n}");
            let (r, took, _) = measure(&label, || apply_ops(&mut y.transact_mut(), &f, &edit));
            r.unwrap_or_else(|e| panic!("{e}"));
            assert_time(&label, took, if n <= 20_000 { 6.0 } else { 20.0 });
            let missing = ops(
                json!([{"op": "delete", "block_id": "nonexistent-block-id-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}]),
            );
            let label = format!("BlockNotFound on {n} blocks");
            let (r, took, _) =
                measure(&label, || apply_to_doc(&doc, &HashMap::default(), &missing));
            assert!(r.is_err());
            assert_time(&label, took, 1.0);
        }
    }

    fn big_paragraphs() {
        for mb in [1usize, 4] {
            let size = mb << 20;
            let doc = validate(json!({"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "bigpara001"},
            "content": [{"type": "text", "text": "a".repeat(size)}]}]}))
        .unwrap_or_else(|e| panic!("{e}"));
            let (y, f) = ydoc();
            write_y(&mut y.transact_mut(), &f, &doc);
            let edit = ops(
                json!([{"op": "replace_text", "block_id": "bigpara001", "find": "aaaa", "replace": "b"}]),
            );
            let label = format!("apply_to_doc replace_text {mb} MB paragraph");
            let (r, took, peak) =
                measure(&label, || apply_to_doc(&doc, &HashMap::default(), &edit));
            r.unwrap_or_else(|e| panic!("{e}"));
            assert_time(&label, took, 2.0 * mb as f64);
            assert_peak(&label, peak, 12.0 * mb as f64);
            let label = format!("apply_ops replace_text {mb} MB paragraph (Yjs)");
            let (r, took, peak) = measure(&label, || apply_ops(&mut y.transact_mut(), &f, &edit));
            r.unwrap_or_else(|e| panic!("{e}"));
            assert_time(&label, took, 3.0 * mb as f64);
            assert_peak(&label, peak, 40.0 * mb as f64);
            let text = read_y(&y.transact(), &f).blocks()[0].plain_text();
            assert!(text.starts_with("baaa") && text.len() == size - 3);
        }
    }

    #[test]
    fn hostile_sizes_stay_bounded() {
        big_pages();
        big_paragraphs();
    }
}
