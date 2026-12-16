// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The editor's fixtures this crate tests against are the ones its goldens were rendered from: each matches its
//! `.sha256` file (`sha256sum -c` format: `<64 hex>  <file name>`).
use sha2::{Digest, Sha256};
use std::fmt::Write as _;

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURES: &[(&str, &str, &str)] = &[
        (
            "every-node.json",
            include_str!("../../../contract/docs/schema/fixtures/every-node.json"),
            include_str!("../../../contract/docs/schema/fixtures/every-node.json.sha256"),
        ),
        (
            "unknown-node.json",
            include_str!("../../../contract/docs/schema/fixtures/unknown-node.json"),
            include_str!("../../../contract/docs/schema/fixtures/unknown-node.json.sha256"),
        ),
        (
            "image-sized.json",
            include_str!("../../../contract/docs/schema/fixtures/image-sized.json"),
            include_str!("../../../contract/docs/schema/fixtures/image-sized.json.sha256"),
        ),
    ];

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().fold(String::new(), |mut out, b| {
            write!(out, "{b:02x}").unwrap_or_default();
            out
        })
    }

    #[test]
    fn fixtures_match_their_sha256_files() {
        for (name, body, sum) in FIXTURES {
            let line = sum
                .lines()
                .next()
                .unwrap_or_else(|| panic!("{name}.sha256 is empty"));
            let (want, file) = line
                .split_once("  ")
                .unwrap_or_else(|| panic!("{name}.sha256: not sha256sum format"));
            assert_eq!(file, *name, "{name}.sha256 names another file");
            assert_eq!(want.len(), 64, "{name}.sha256: not a sha256");
            assert_eq!(
                hex(&Sha256::digest(body.as_bytes())),
                want,
                "{name} changed: regenerate the goldens with it"
            );
        }
    }
}
