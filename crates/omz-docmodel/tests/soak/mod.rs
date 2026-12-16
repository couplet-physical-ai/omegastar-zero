//! Long seed soaks for document properties, and a JSON shrinker that turns a failing seed into a minimal case.
#![allow(dead_code, reason = "shared by several test crates; each uses a part")]
use serde_json::{Map, Value};
use std::env;
use std::panic;
use std::panic::AssertUnwindSafe;
use std::time::Instant;

/// A property check on a JSON document: `None` when it holds, else the loss (first line: the JSON path).
pub(crate) type Check<'a> = &'a dyn Fn(&Value) -> Option<String>;

fn env(k: &str, d: u64) -> u64 {
    env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d)
}

/// The `i`-th soak seed from `start` (splitmix64).
pub(crate) fn seed(start: u64, i: u64) -> u64 {
    let mut z = start.wrapping_add(i).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z ^ (z >> 31)
}

/// Runs `lost` for `DM_SOAK_CASES` seeds from `DM_SOAK_START`, stopping after `DM_SOAK_SECS`; prints every failing seed.
pub(crate) fn run(lost: &dyn Fn(u64) -> Option<String>) -> u64 {
    let (n, secs, start) = (
        env("DM_SOAK_CASES", 200_000),
        env("DM_SOAK_SECS", 1080),
        env("DM_SOAK_START", 1),
    );
    let t = Instant::now();
    let (mut ran, mut bad) = (0u64, 0u64);
    for i in (0..n).take_while(|_| t.elapsed().as_secs() < secs) {
        let s = seed(start, i);
        let r = panic::catch_unwind(AssertUnwindSafe(|| lost(s)));
        ran += 1;
        let line = match r {
            Ok(None) => continue,
            Ok(Some(diff)) => format!("SOAK-FAIL seed {s} {}", diff.lines().next().unwrap_or("")),
            Err(_) => format!("SOAK-PANIC seed {s}"),
        };
        bad += 1;
        println!("{line}");
    }
    println!("SOAK-DONE ran {ran} failed {bad} in {:?}", t.elapsed());
    bad
}

/// For each seed in `DM_SEEDS` (comma-separated): the loss, then the smallest document that still fails alike.
pub(crate) fn shrink_seeds(doc: &dyn Fn(u64) -> Value, check: Check<'_>) {
    let seeds = env::var("DM_SEEDS").unwrap_or_default();
    for s in seeds
        .split(',')
        .filter_map(|s| s.trim().parse::<u64>().ok())
    {
        let v = doc(s);
        let Some(lost) = check(&v) else {
            println!("SEED {s}: passes");
            continue;
        };
        let min = shrink(v, check, &lost);
        println!(
            "SEED {s}\n{lost}\nMIN {min}\n{}\n",
            check(&min).unwrap_or_default()
        );
    }
}

/// The last segment of the loss's JSON path (`text`, `content`, ...): shrinking keeps this kind of failure.
fn kind(lost: &str) -> &str {
    let path = lost.lines().next().unwrap_or("").trim_end_matches(':');
    path.rsplit('/').next().unwrap_or("")
}

/// Greedily removes nodes, marks, attrs and characters from `v` while `check` still fails with the same kind.
pub(crate) fn shrink(mut v: Value, check: Check<'_>, lost: &str) -> Value {
    let want = kind(lost).to_string();
    while let Some(c) = candidates(&v)
        .into_iter()
        .find(|c| check(c).is_some_and(|l| kind(&l) == want))
    {
        v = c;
    }
    v
}

fn candidates(v: &Value) -> Vec<Value> {
    match v {
        Value::Object(m) => m
            .iter()
            .flat_map(|(k, child)| in_object(m, k, child))
            .collect(),
        Value::Array(a) => (0..a.len()).flat_map(|i| in_array(a, i)).collect(),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => Vec::new(),
    }
}

fn in_object(m: &Map<String, Value>, k: &str, child: &Value) -> Vec<Value> {
    let with = |c: Value| {
        let mut m = m.clone();
        m.insert(k.to_string(), c);
        Value::Object(m)
    };
    let mut out = Vec::new();
    if k != "type" {
        let mut c = m.clone();
        c.remove(k);
        out.push(Value::Object(c));
    }
    if let Value::String(s) = child {
        out.extend(s.char_indices().map(|(i, _)| {
            let mut t = s.clone();
            t.remove(i);
            with(Value::String(t))
        }));
    }
    out.extend(candidates(child).into_iter().map(with));
    out
}

/// Drop element `i`, splice its children (or grandchildren) in its place, or shrink it.
fn in_array(a: &[Value], i: usize) -> Vec<Value> {
    let mut rest = a.to_vec();
    let removed = rest.remove(i);
    let mut out = vec![Value::Array(rest.clone())];
    let kids = removed
        .get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let grandkids: Vec<Value> = kids
        .iter()
        .filter_map(|k| k.get("content")?.as_array().cloned())
        .flatten()
        .collect();
    for spliced in [kids, grandkids].into_iter().filter(|s| !s.is_empty()) {
        let mut c = rest.clone();
        c.splice(i..i, spliced);
        out.push(Value::Array(c));
    }
    out.extend(candidates(&a[i]).into_iter().map(|c| {
        let mut b = a.to_vec();
        b[i] = c;
        Value::Array(b)
    }));
    out
}
