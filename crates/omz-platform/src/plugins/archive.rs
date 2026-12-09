use std::collections::BTreeSet;
use std::fmt::Display;
use std::io::{Cursor, Read};

use flate2::read::GzDecoder;
use omz_core::Error;
use tar::EntryType;

use super::model::MANIFEST_FILE;
use crate::error::invalid_spec;

const MAX_FILES: usize = 1000;
const MAX_RATIO: u64 = 100;

/// One file of a bundle: its path inside the bundle and its bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct File {
    pub(crate) path: String,
    pub(crate) bytes: Vec<u8>,
}

/// The files of a `.zip` or `.tar.gz` bundle (told apart by their first bytes), at most `max_bytes` decoded.
/// One folder that wraps every file is stripped unless the manifest sits at the root.
pub(crate) fn unpack(body: &[u8], max_bytes: u64) -> Result<Vec<File>, Error> {
    let mut budget = Budget {
        files: 0,
        bytes: 0,
        max_bytes,
    };
    let files = if body.starts_with(b"PK\x03\x04") {
        zip_files(body, &mut budget)?
    } else if body.starts_with(&[0x1f, 0x8b]) {
        tar_files(body, &mut budget)?
    } else {
        return Err(invalid_spec("bundle", "is neither a .zip nor a .tar.gz"));
    };
    let body_len = u64::try_from(body.len()).unwrap_or(u64::MAX);
    if budget.bytes > MAX_RATIO.saturating_mul(body_len) {
        return Err(invalid_spec(
            "bundle",
            "decodes to more than 100 times its size",
        ));
    }
    unwrap_folder(files)
}

fn corrupt(error: &dyn Display) -> Error {
    invalid_spec("bundle", &format!("cannot be read: {error}"))
}

fn bad(path: &str, reason: &str) -> Error {
    invalid_spec(&format!("bundle/{path}"), reason)
}

struct Budget {
    files: usize,
    bytes: u64,
    max_bytes: u64,
}

impl Budget {
    fn read(&mut self, reader: impl Read, path: &str, declared: u64) -> Result<File, Error> {
        self.files += 1;
        if self.files > MAX_FILES {
            return Err(invalid_spec("bundle", "has more than 1000 files"));
        }
        if declared > self.max_bytes.saturating_sub(self.bytes) {
            return Err(invalid_spec(
                "bundle",
                "decodes to more than the plugins.max_bundle_mb setting allows",
            ));
        }
        check_path(path)?;
        let mut bytes = Vec::new();
        reader
            .take(declared.saturating_add(1))
            .read_to_end(&mut bytes)
            .map_err(|e| corrupt(&e))?;
        if u64::try_from(bytes.len()).ok() != Some(declared) {
            return Err(bad(path, "has a different size than its header says"));
        }
        self.bytes += declared;
        Ok(File {
            path: path.to_owned(),
            bytes,
        })
    }
}

/// `^[A-Za-z0-9._/-]{1,200}$`, relative, without empty, `.` or `..` segments.
fn check_path(path: &str) -> Result<(), Error> {
    let chars_ok = path
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "._/-".contains(c));
    let segments_ok = path
        .split('/')
        .all(|s| !s.is_empty() && s != "." && s != "..");
    if chars_ok && segments_ok && (1..=200).contains(&path.len()) {
        Ok(())
    } else {
        Err(bad(
            path,
            "paths are relative, ^[A-Za-z0-9._/-]{1,200}$, without empty, . or .. segments",
        ))
    }
}

fn zip_files(body: &[u8], budget: &mut Budget) -> Result<Vec<File>, Error> {
    let mut archive = zip::ZipArchive::new(Cursor::new(body)).map_err(|e| corrupt(&e))?;
    let mut out = Vec::new();
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|e| corrupt(&e))?;
        if entry.is_dir() {
            continue;
        }
        let path = entry.name().map_err(|e| corrupt(&e))?.into_owned();
        if entry.is_symlink() {
            return Err(bad(&path, "is a symlink"));
        }
        let size = entry.size();
        out.push(budget.read(entry, &path, size)?);
    }
    Ok(out)
}

fn tar_files(body: &[u8], budget: &mut Budget) -> Result<Vec<File>, Error> {
    let mut archive = tar::Archive::new(GzDecoder::new(body));
    let mut out = Vec::new();
    for entry in archive.entries().map_err(|e| corrupt(&e))? {
        let entry = entry.map_err(|e| corrupt(&e))?;
        let path = String::from_utf8_lossy(&entry.path_bytes()).into_owned();
        let kind = entry.header().entry_type();
        if kind == EntryType::Directory || kind == EntryType::XGlobalHeader {
            continue;
        }
        if kind != EntryType::Regular && kind != EntryType::Continuous {
            return Err(bad(&path, "is not a regular file"));
        }
        let size = entry.size();
        out.push(budget.read(entry, &path, size)?);
    }
    Ok(out)
}

fn unwrap_folder(mut files: Vec<File>) -> Result<Vec<File>, Error> {
    let at_root = files.iter().any(|f| f.path == MANIFEST_FILE);
    let folder = files
        .first()
        .and_then(|f| f.path.split_once('/'))
        .map(|(folder, _)| format!("{folder}/"));
    if let Some(folder) = folder
        .filter(|folder| !at_root && files.iter().all(|f| f.path.starts_with(folder.as_str())))
    {
        for file in &mut files {
            file.path = file.path.trim_start_matches(folder.as_str()).to_owned();
        }
    }
    let mut seen = BTreeSet::new();
    match files.iter().find(|f| !seen.insert(f.path.as_str())) {
        Some(twice) => Err(bad(&twice.path, "appears twice")),
        None => Ok(files),
    }
}

/// The `Content-Type` to serve a bundle file with, by its extension.
pub(crate) fn content_type(path: &str) -> &'static str {
    let extension = path.rsplit_once('.').map_or("", |(_, ext)| ext);
    match extension {
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "html" => "text/html; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Cursor, Write};

    use flate2::Compression;
    use flate2::write::GzEncoder;
    use zip::write::SimpleFileOptions;

    use super::{content_type, unpack};

    fn tgz(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
        for (path, bytes) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(u64::try_from(bytes.len()).unwrap());
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, path, *bytes).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn zip(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (path, bytes) in files {
            writer
                .start_file(*path, SimpleFileOptions::default())
                .unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn paths(body: &[u8]) -> Vec<String> {
        unpack(body, 1 << 20)
            .unwrap()
            .into_iter()
            .map(|f| f.path)
            .collect()
    }

    fn refusal(body: &[u8], max: u64) -> String {
        unpack(body, max).unwrap_err().body().error.message
    }

    #[test]
    fn both_formats_unpack_and_lose_one_wrapping_folder() {
        let files: [(&str, &[u8]); 2] = [
            ("dist/remoteEntry.js", b"entry"),
            ("dist/assets/a.js", b"a"),
        ];
        assert_eq!(paths(&tgz(&files)), ["remoteEntry.js", "assets/a.js"]);
        assert_eq!(paths(&zip(&files)), ["remoteEntry.js", "assets/a.js"]);
        let rooted: [(&str, &[u8]); 2] =
            [("omegastar-plugin.json", b"{}"), ("x/remoteEntry.js", b"e")];
        assert_eq!(
            paths(&zip(&rooted)),
            ["omegastar-plugin.json", "x/remoteEntry.js"]
        );
        let mixed: [(&str, &[u8]); 2] = [("a/x.js", b"x"), ("b/y.js", b"y")];
        assert_eq!(paths(&tgz(&mixed)), ["a/x.js", "b/y.js"]);
        let bytes = unpack(&tgz(&files), 10).unwrap();
        assert_eq!(bytes[0].bytes, b"entry");
    }

    #[test]
    fn bad_bundles_are_refused() {
        assert_eq!(
            refusal(b"plain text", 100),
            "bundle: is neither a .zip nor a .tar.gz"
        );
        let big: [(&str, &[u8]); 1] = [("a.js", &[b'x'; 64])];
        assert!(refusal(&tgz(&big), 63).contains("max_bundle_mb"));
        assert!(unpack(&tgz(&big), 64).is_ok());
        let dotted: [(&str, &[u8]); 1] = [("a/../b.js", b"x")];
        assert!(refusal(&zip(&dotted), 100).starts_with("bundle/a/../b.js: paths are relative"));
        let twice: [(&str, &[u8]); 2] = [("a.js", b"x"), ("a.js", b"y")];
        assert_eq!(refusal(&tgz(&twice), 100), "bundle/a.js: appears twice");
        let zeros = vec![0; 100_000];
        let bomb: [(&str, &[u8]); 1] = [("a.js", &zeros)];
        assert_eq!(
            refusal(&zip(&bomb), 1 << 20),
            "bundle: decodes to more than 100 times its size"
        );
        let mut cut = tgz(&big);
        cut.truncate(20);
        assert!(refusal(&cut, 100).starts_with("bundle: cannot be read"));
    }

    #[test]
    fn folders_are_skipped_links_refused_and_files_counted() {
        let mut builder = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
        let mut folder = tar::Header::new_gnu();
        folder.set_entry_type(tar::EntryType::Directory);
        folder.set_size(0);
        folder.set_mode(0o755);
        folder.set_cksum();
        builder
            .append_data(&mut folder, "assets/", [].as_slice())
            .unwrap();
        let mut file = tar::Header::new_gnu();
        file.set_size(1);
        file.set_mode(0o644);
        file.set_cksum();
        builder
            .append_data(&mut file, "assets/a.js", b"a".as_slice())
            .unwrap();
        let mut link = tar::Header::new_gnu();
        link.set_entry_type(tar::EntryType::Symlink);
        link.set_size(0);
        link.set_cksum();
        builder
            .append_link(&mut link, "b.js", "assets/a.js")
            .unwrap();
        let linked = builder.into_inner().unwrap().finish().unwrap();
        assert_eq!(refusal(&linked, 100), "bundle/b.js: is not a regular file");
        let names: Vec<String> = (0..1001).map(|i| format!("f{i}.js")).collect();
        let many: Vec<(&str, &[u8])> = names
            .iter()
            .map(|n| (n.as_str(), b"x".as_slice()))
            .collect();
        assert_eq!(unpack(&tgz(&many[..1000]), 1 << 20).unwrap().len(), 1000);
        assert_eq!(
            refusal(&tgz(&many), 1 << 20),
            "bundle: has more than 1000 files"
        );
        let folders = tgz(&[("assets/a.js", b"a")]);
        assert_eq!(paths(&folders), ["a.js"]);
    }

    #[test]
    fn content_types_follow_extensions() {
        let cases = [
            ("remoteEntry.js", "text/javascript; charset=utf-8"),
            ("a.css", "text/css; charset=utf-8"),
            ("a.js.map", "application/json"),
            ("logo.svg", "image/svg+xml"),
            ("font.woff2", "font/woff2"),
            ("font.woff", "font/woff"),
            ("index.html", "text/html; charset=utf-8"),
            ("a.png", "image/png"),
            ("a.jpg", "image/jpeg"),
            ("a.jpeg", "image/jpeg"),
            ("a.webp", "image/webp"),
            ("LICENSE.txt", "text/plain; charset=utf-8"),
            ("README", "application/octet-stream"),
        ];
        for (path, want) in cases {
            assert_eq!(content_type(path), want, "{path}");
        }
    }
}
