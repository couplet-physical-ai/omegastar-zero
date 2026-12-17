//! Unpacking a release archive: `omzero`, and on Linux `web/` and `omzero-tui`.
//! Nothing else, and nothing outside the target directory.

use std::fs::{self, File};
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path};

use flate2::read::GzDecoder;
use tar::{Archive, EntryType};

use crate::UpdateError;

/// The executable every release archive holds.
pub const BINARY: &str = "omzero";

fn archive(path: &Path) -> Result<Archive<GzDecoder<File>>, UpdateError> {
    let file = File::open(path).map_err(UpdateError::io(path))?;
    Ok(Archive::new(GzDecoder::new(file)))
}

fn bad(path: &Path, why: &'static str) -> UpdateError {
    UpdateError::Archive {
        name: path.display().to_string(),
        why,
    }
}

/// Whether an entry path stays inside the target: plain names only, no `..`, no root.
fn inside(path: &Path) -> bool {
    path.components()
        .all(|part| matches!(part, Component::Normal(_) | Component::CurDir))
}

/// Unpacks the archive at `path` into `dir`, which must not exist yet, and makes `omzero` executable.
/// Only files and directories are taken: links and devices fail the whole archive.
pub fn unpack(path: &Path, dir: &Path) -> Result<(), UpdateError> {
    if dir.exists() {
        return Err(bad(dir, "the target directory already exists"));
    }
    fs::create_dir_all(dir).map_err(UpdateError::io(dir))?;
    let mut tar = archive(path)?;
    for entry in tar.entries().map_err(UpdateError::io(path))? {
        let mut entry = entry.map_err(UpdateError::io(path))?;
        let kind = entry.header().entry_type();
        if !matches!(kind, EntryType::Regular | EntryType::Directory) {
            return Err(bad(path, "it holds a link or a special file"));
        }
        let name = entry.path().map_err(UpdateError::io(path))?.into_owned();
        if !inside(&name) {
            return Err(bad(path, "an entry points outside the archive"));
        }
        entry.unpack_in(dir).map_err(UpdateError::io(dir))?;
    }
    let binary = dir.join(BINARY);
    if !binary.is_file() {
        return Err(bad(path, "it has no omzero"));
    }
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o755))
        .map_err(UpdateError::io(&binary))
}

/// The bytes of the file `name` at the top of the archive at `path`.
pub fn read_file(path: &Path, name: &str) -> Result<Vec<u8>, UpdateError> {
    let mut tar = archive(path)?;
    for entry in tar.entries().map_err(UpdateError::io(path))? {
        let mut entry = entry.map_err(UpdateError::io(path))?;
        let found = entry
            .path()
            .map_err(UpdateError::io(path))?
            .components()
            .filter(|part| !matches!(part, Component::CurDir))
            .map(|part| part.as_os_str().to_owned())
            .collect::<Vec<_>>();
        if entry.header().entry_type() == EntryType::Regular && found == [name] {
            let mut bytes = Vec::new();
            entry
                .read_to_end(&mut bytes)
                .map_err(UpdateError::io(path))?;
            return Ok(bytes);
        }
    }
    Err(bad(path, "it has no omzero"))
}

#[cfg(test)]
mod tests {
    use std::fs::{self, File};
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    use flate2::Compression;
    use flate2::write::GzEncoder;
    use tar::{Builder, EntryType, Header};

    use super::{read_file, unpack};
    use crate::UpdateError;

    /// A gzipped tar of `(path, contents)` files, with `links` as symlinks.
    pub(crate) fn tarball(at: &Path, files: &[(&str, &[u8])], links: &[(&str, &str)]) {
        let file = File::create(at).unwrap();
        let mut builder = Builder::new(GzEncoder::new(file, Compression::fast()));
        for (path, data) in files {
            let mut header = Header::new_gnu();
            header.set_size(u64::try_from(data.len()).unwrap());
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, path, *data).unwrap();
        }
        for (path, target) in links {
            let mut header = Header::new_gnu();
            header.set_entry_type(EntryType::Symlink);
            header.set_size(0);
            builder.append_link(&mut header, path, target).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap();
    }

    #[test]
    fn a_release_unpacks_with_an_executable_omzero() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("omzero.tar.gz");
        tarball(
            &archive,
            &[
                ("omzero", b"#!/bin/sh\n"),
                ("omzero-tui", b"tui"),
                ("web/index.html", b"<html>"),
                ("web/assets/app.js", b"js"),
            ],
            &[],
        );
        let to = dir.path().join("release");
        unpack(&archive, &to).unwrap();
        assert_eq!(fs::read(to.join("web/assets/app.js")).unwrap(), b"js");
        let mode = fs::metadata(to.join("omzero"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o755);
        assert!(matches!(
            unpack(&archive, &to),
            Err(UpdateError::Archive { why, .. }) if why.contains("already exists")
        ));
        assert_eq!(read_file(&archive, "omzero").unwrap(), b"#!/bin/sh\n");
        assert!(read_file(&archive, "index.html").is_err());
    }

    #[test]
    fn archives_with_links_or_without_omzero_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let linked = dir.path().join("linked.tar.gz");
        tarball(&linked, &[("omzero", b"x")], &[("web", "/etc")]);
        assert!(matches!(
            unpack(&linked, &dir.path().join("a")),
            Err(UpdateError::Archive { why, .. }) if why.contains("link")
        ));
        let empty = dir.path().join("empty.tar.gz");
        tarball(&empty, &[("README", b"x")], &[]);
        assert!(matches!(
            unpack(&empty, &dir.path().join("b")),
            Err(UpdateError::Archive { why, .. }) if why.contains("no omzero")
        ));
        let junk = dir.path().join("junk.tar.gz");
        fs::write(&junk, b"not gzip").unwrap();
        assert!(unpack(&junk, &dir.path().join("c")).is_err());
        assert!(super::inside(Path::new("./web/a.js")));
        assert!(!super::inside(Path::new("../etc/passwd")));
        assert!(!super::inside(Path::new("/etc/passwd")));
    }
}
