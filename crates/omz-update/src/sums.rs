//! `SHA256SUMS`, the release's list of asset checksums, and the archive name of each build target.

use std::env::consts::{ARCH, OS};

use sha2::{Digest, Sha256};

use crate::UpdateError;

/// The checksum list every release publishes, in `sha256sum` format.
pub const SUMS: &str = "SHA256SUMS";

/// The expected SHA-256 (lowercase hex) of `name` in a `SHA256SUMS` text.
pub fn expected(sums: &str, name: &str) -> Result<String, UpdateError> {
    sums.lines()
        .find_map(|line| {
            let (sum, file) = line.trim().split_once(char::is_whitespace)?;
            let file = file.trim_start();
            let file = file.strip_prefix('*').unwrap_or(file);
            (sum.len() == 64 && sum.bytes().all(|b| b.is_ascii_hexdigit()) && file == name)
                .then(|| sum.to_ascii_lowercase())
        })
        .ok_or_else(|| UpdateError::NoSum {
            name: name.to_owned(),
        })
}

/// Lowercase hex SHA-256 of `bytes`.
pub fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Fails unless `got` is the checksum `SHA256SUMS` lists for `name`.
pub fn verify(sums: &str, name: &str, got: &str) -> Result<(), UpdateError> {
    let expected = expected(sums, name)?;
    if expected == got {
        Ok(())
    } else {
        Err(UpdateError::Checksum {
            name: name.to_owned(),
            expected,
            got: got.to_owned(),
        })
    }
}

/// The release target of a build for `os` and `arch`, as the archives are named.
pub fn target_of(os: &'static str, arch: &'static str) -> Result<&'static str, UpdateError> {
    match (os, arch) {
        ("linux", "x86_64") => Ok("x86_64-unknown-linux-gnu"),
        ("linux", "aarch64") => Ok("aarch64-unknown-linux-gnu"),
        ("macos", "aarch64") => Ok("aarch64-apple-darwin"),
        ("macos", "x86_64") => Ok("x86_64-apple-darwin"),
        (os, arch) => Err(UpdateError::Target { os, arch }),
    }
}

/// `omzero-<target>.tar.gz` for this build.
pub fn archive_name() -> Result<String, UpdateError> {
    archive_for(OS, ARCH)
}

/// `omzero-<target>.tar.gz` for a build on `os` and `arch`.
pub fn archive_for(os: &'static str, arch: &'static str) -> Result<String, UpdateError> {
    Ok(format!("omzero-{}.tar.gz", target_of(os, arch)?))
}

#[cfg(test)]
mod tests {
    use super::{archive_for, expected, sha256, verify};
    use crate::UpdateError;

    const A: &str = "aa3f1c0e8b5d4e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f";

    #[test]
    fn sums_are_found_by_exact_name_in_either_mode() {
        let sums = format!(
            "{A}  omzero-x86_64-unknown-linux-gnu.tar.gz\n\
             {}  omzero-x86_64-unknown-linux-gnu.tar.gz.sig\n\
             {} *SHA-binary.tgz\n\
             not a line\n",
            "b".repeat(64),
            "C".repeat(64)
        );
        assert_eq!(
            expected(&sums, "omzero-x86_64-unknown-linux-gnu.tar.gz").unwrap(),
            A
        );
        assert_eq!(expected(&sums, "SHA-binary.tgz").unwrap(), "c".repeat(64));
        assert!(matches!(
            expected(&sums, "omzero-aarch64-unknown-linux-gnu.tar.gz"),
            Err(UpdateError::NoSum { name }) if name == "omzero-aarch64-unknown-linux-gnu.tar.gz"
        ));
        assert!(expected(&format!("{}  short", "a".repeat(63)), "short").is_err());
    }

    #[test]
    fn verification_compares_with_the_listed_sum() {
        let sum = sha256(b"archive");
        let sums = format!("{sum}  a.tar.gz\n");
        assert!(verify(&sums, "a.tar.gz", &sum).is_ok());
        let wrong = verify(&sums, "a.tar.gz", &sha256(b"other")).unwrap_err();
        assert!(
            wrong
                .to_string()
                .starts_with("checksum mismatch for a.tar.gz: expected "),
            "{wrong}"
        );
        assert_eq!(
            sha256(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn each_release_target_has_its_archive() {
        assert_eq!(
            archive_for("linux", "x86_64").unwrap(),
            "omzero-x86_64-unknown-linux-gnu.tar.gz"
        );
        assert_eq!(
            archive_for("linux", "aarch64").unwrap(),
            "omzero-aarch64-unknown-linux-gnu.tar.gz"
        );
        assert_eq!(
            archive_for("macos", "aarch64").unwrap(),
            "omzero-aarch64-apple-darwin.tar.gz"
        );
        assert_eq!(
            archive_for("macos", "x86_64").unwrap(),
            "omzero-x86_64-apple-darwin.tar.gz"
        );
        let none = archive_for("windows", "x86_64").unwrap_err();
        assert_eq!(
            none.to_string(),
            "this build runs on windows x86_64, which has no release archive"
        );
    }
}
