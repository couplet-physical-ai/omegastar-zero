//! Runs `interop.mjs` (yjs + @tiptap/y-tiptap) from a scratch copy with `npm ci` done, outside the source tree.
//! `None` without Node, npm or network, unless `DOCMODEL_INTEROP_REQUIRED=1` (then it fails).
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process;
use std::process::Command;
use std::process::Output;

pub(crate) fn interop_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/interop")
}

fn required() -> bool {
    env::var("DOCMODEL_INTEROP_REQUIRED").is_ok_and(|v| v == "1")
}

/// The scratch copy with `node_modules` installed, or `None` (asserting it is not required).
pub(crate) fn workdir() -> Option<PathBuf> {
    let work = setup();
    assert!(
        work.is_some() || !required(),
        "Node interop required but node or node_modules is missing"
    );
    if work.is_none() {
        eprintln!("skipped: Node/npm unavailable or offline (see tests/interop/README.md)");
    }
    work
}

fn setup() -> Option<PathBuf> {
    let work = Path::new(env!("CARGO_TARGET_TMPDIR")).join("docmodel-interop-node");
    fs::create_dir_all(&work).ok()?;
    for f in ["package.json", "package-lock.json", "interop.mjs"] {
        fs::copy(interop_dir().join(f), work.join(f)).ok()?;
    }
    if !work
        .join("node_modules/@tiptap/y-tiptap/package.json")
        .exists()
    {
        let ci = Command::new("timeout")
            .args([
                "300",
                "npm",
                "ci",
                "--no-audit",
                "--no-fund",
                "--loglevel=error",
            ])
            .current_dir(&work)
            .output()
            .ok()?;
        ci.status.success().then_some(())?;
    }
    Some(work)
}

/// `node interop.mjs <mode> <dir>` with the editor's schema, bounded to `secs` seconds.
pub(crate) fn run(work: &Path, mode: &str, dir: &Path, secs: u32) -> Output {
    Command::new("timeout")
        .args([secs.to_string(), "node".into()])
        .arg(work.join("interop.mjs"))
        .env(
            "DOCMODEL_SCHEMA_DIR",
            interop_dir().join("../../../../contract/docs/schema"),
        )
        .arg(mode)
        .arg(dir)
        .output()
        .unwrap_or_else(|e| panic!("run node: {e}"))
}

/// A fresh directory under the target's tmp dir for one batch of `.rust.json` cases.
pub(crate) fn batch_dir(name: &str) -> PathBuf {
    let dir =
        Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("docmodel-{name}-{}", process::id()));
    if dir.exists() {
        fs::remove_dir_all(&dir).unwrap();
    }
    fs::create_dir_all(&dir).unwrap_or_else(|e| panic!("{e}"));
    dir
}
