//! Hostile and huge markdown (review 1, findings 10 and 13): every case gives a document `validate` accepts,
//! within a time and peak-memory bound. Each case runs in a child process, so its peak (`VmHWM`) is its own.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::cast_possible_truncation,
    reason = "test arithmetic on small generated sizes"
)]
#[cfg(test)]
mod cpu_time;

use omz_docmodel::{
    Doc, MAX_NODES, MarkdownOpts, Node, from_markdown, from_markdown_onto, to_markdown_with,
    validate,
};
use serde_json::json;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(test)]
fn page(n: usize) -> Doc {
    let para = |i: usize| {
        json!({"type": "paragraph", "attrs": {"blockId": format!("p{i:09}")}, "content": [
            {"type": "text", "text": format!("Paragraph {i} with ")},
            {"type": "text", "text": "bold", "marks": [{"type": "bold"}]}, {"type": "text", "text": " text."}]})
    };
    validate(json!({"type": "doc", "content": (0..n).map(para).collect::<Vec<_>>()}))
        .unwrap_or_else(|e| panic!("{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::fs;
    use std::thread;

    const CASE_ENV: &str = "DOCMODEL_BUDGET_CASE";
    const TEST: &str = "tests::hostile_markdown_stays_within_time_and_memory";

    /// (name, seconds, MB of peak memory above the process at the start of the case). A result of `MAX_NODES` nodes
    /// costs about 250 MB in a debug build; the 60k-block write-back is bounded by the whole process's peak.
    const CASES: &[(&str, u64, u64)] = &[
        ("ragged table 300", 5, 256),
        ("ragged table 1000", 5, 320),
        ("ragged table 2000", 5, 32),
        ("100k-column header", 5, 32),
        ("many padded tables", 5, 320),
        ("1 MB prose", 5, 32),
        ("1 MB short paragraphs", 10, 256),
        ("1 MB list items", 10, 256),
        ("1 MB hard breaks", 10, 192),
        ("1 MB raw html", 5, 128),
        ("1 MB carriers", 5, 96),
        ("1 MB unclosed fences", 5, 96),
        ("1 MB table rows", 10, 256),
        ("1 MB emphasis", 5, 96),
        ("1 MB brackets", 5, 96),
        ("1 MB colons", 5, 32),
        ("long link reference", 5, 64),
        ("60k-block write-back", 5, 1024),
    ];

    fn input(name: &str) -> String {
        let ragged = |n: usize| {
            format!(
                "{}\n{}\n{}",
                "|a".repeat(n),
                "|-".repeat(n),
                "|x\n".repeat(n)
            )
        };
        match name {
            "ragged table 300" => ragged(300),
            "ragged table 1000" => ragged(1000),
            "ragged table 2000" => ragged(2000),
            "100k-column header" => format!("{}\n{}\n", "|a".repeat(100_000), "|-".repeat(100_000)),
            "many padded tables" => format!("{}\n\n", ragged(600)).repeat(100),
            "1 MB prose" => "lorem ipsum dolor sit amet ".repeat(40_000),
            "1 MB short paragraphs" => "a\n\n".repeat(350_000),
            "1 MB list items" => "- a\n".repeat(260_000),
            _ => more(name),
        }
    }

    fn more(name: &str) -> String {
        match name {
            "1 MB hard breaks" => "a\\\n".repeat(350_000),
            "1 MB raw html" => format!("<div>\n{}", "x\n".repeat(500_000)),
            "1 MB carriers" => "<!-- b:aaaaaaaa -->\n".repeat(50_000),
            "1 MB unclosed fences" => ":::panel\n".repeat(110_000),
            "1 MB table rows" => {
                format!(":::table\n{}:::\n", "::tr\n:::td\nx\n:::\n".repeat(55_000))
            }
            "1 MB emphasis" => "*a **b ***c ".repeat(80_000),
            "1 MB brackets" => "[".repeat(1_000_000),
            "1 MB colons" => ":a".repeat(500_000),
            "long link reference" => format!(
                "[a]: https://x.io/{}\n\n{}",
                "a".repeat(100_000),
                "[x][a] ".repeat(100_000)
            ),
            _ => String::new(),
        }
    }

    fn count(n: &Node) -> usize {
        1 + n.content.iter().map(count).sum::<usize>()
    }

    fn proc_kb(key: &str) -> u64 {
        let status = fs::read_to_string("/proc/self/status").unwrap_or_default();
        let line = status
            .lines()
            .find(|l| l.starts_with(key))
            .unwrap_or_default();
        line.split_whitespace()
            .nth(1)
            .and_then(|v| v.parse().ok())
            .unwrap_or(0)
    }

    /// Child side: runs one case and prints `ms peak_kb nodes valid`.
    fn run_case(name: &str) {
        let (work, base): (Box<dyn FnOnce() -> Doc>, u64) = if name == "60k-block write-back" {
            let d = page(60_000);
            let md = to_markdown_with(
                &d,
                &MarkdownOpts {
                    block_ids: true,
                    ..MarkdownOpts::default()
                },
            );
            let edited = md.replacen("Paragraph 30000 ", "Paragraph thirty thousand ", 1);
            (
                Box::new(move || from_markdown_onto(&d, &edited)),
                proc_kb("VmRSS:"),
            )
        } else {
            let md = input(name);
            assert!(!md.is_empty(), "unknown case {name}");
            (Box::new(move || from_markdown(&md)), proc_kb("VmRSS:"))
        };
        let start = cpu_time::Clock::start();
        let d = work();
        let ms = start.elapsed().as_millis();
        let whole = name == "60k-block write-back";
        let peak = proc_kb("VmHWM:").saturating_sub(if whole { 0 } else { base });
        let valid = validate(d.to_json()).is_ok();
        println!("BUDGET {ms} {peak} {} {valid}", count(d.root()));
    }

    /// Parent side: the child's report for `name`, killed past `limit`.
    fn child(name: &str, limit: Duration) -> Vec<u64> {
        let exe = env::current_exe().unwrap_or_else(|e| panic!("{e}"));
        let mut c = Command::new(exe)
            .args(["--exact", TEST, "--nocapture", "--test-threads", "1"])
            .env(CASE_ENV, name)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap_or_else(|e| panic!("{e}"));
        let start = Instant::now();
        while c.try_wait().ok().flatten().is_none() {
            if start.elapsed() > limit {
                c.kill().unwrap_or_default();
                panic!("{name}: still running after {limit:?}");
            }
            thread::sleep(Duration::from_millis(20));
        }
        let out = c.wait_with_output().unwrap_or_else(|e| panic!("{e}"));
        let text = String::from_utf8_lossy(&out.stdout);
        let line = text
            .lines()
            .find_map(|l| l.split("BUDGET ").nth(1))
            .unwrap_or_else(|| panic!("{name}: {text}"));
        line.split_whitespace()
            .map(|v| {
                if v == "true" {
                    1
                } else {
                    v.parse().unwrap_or(0)
                }
            })
            .collect()
    }

    #[test]
    fn hostile_markdown_stays_within_time_and_memory() {
        if let Ok(name) = env::var(CASE_ENV) {
            return run_case(&name);
        }
        for &(name, secs, mb) in CASES {
            let r = child(name, Duration::from_secs(secs * 6 + 60));
            let [ms, peak_kb, nodes, valid] = r[..] else {
                panic!("{name}: {r:?}")
            };
            eprintln!(
                "{name:<24} {ms:>6} ms  peak +{:>5} MB  {nodes:>7} nodes",
                peak_kb / 1024
            );
            assert_eq!(valid, 1, "{name}: validate refused the result");
            assert!(nodes as usize <= MAX_NODES, "{name}: {nodes} nodes");
            assert!(ms <= secs * 1000, "{name}: {ms} ms (bound {secs} s)");
            assert!(
                peak_kb <= mb * 1024,
                "{name}: peak +{} MB (bound {mb} MB)",
                peak_kb / 1024
            );
        }
    }
}
