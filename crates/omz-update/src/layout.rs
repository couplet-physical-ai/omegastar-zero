//! The versioned install: `<root>/versions/<version>+<id>/` per release, `<root>/current` and `<root>/previous`
//! pointing at two of them, and the paths people and the unit use (`/usr/local/bin/omzero`, the web app's directory)
//! as links through `current`. Switching releases is one rename of `current`.

use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process;

use crate::UpdateError;
use crate::sums::sha256;
use crate::unpack::BINARY;

/// Where the installer puts the releases.
pub const DEFAULT_ROOT: &str = "/usr/local/lib/omegastar-zero";
/// The command on the `PATH`, a link to `current/omzero`.
pub const BIN_LINK: &str = "/usr/local/bin/omzero";
/// The progress view, a link to `current/omzero-tui`.
pub const TUI_LINK: &str = "/usr/local/bin/omzero-tui";
/// The web app the server serves, a link to `current/web`.
pub const WEB_LINK: &str = "/usr/local/share/omegastar-zero/web";
/// The progress view's name in a release.
pub const TUI: &str = "omzero-tui";
/// The web app's directory in a release.
pub const WEB: &str = "web";

const VERSIONS: &str = "versions";
const CURRENT: &str = "current";
const PREVIOUS: &str = "previous";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    pub root: PathBuf,
}

/// A release as loose files: the executable, and the progress view and the web app when there are.
#[derive(Debug, Clone, Copy)]
pub struct Loose<'a> {
    pub binary: &'a Path,
    pub tui: Option<&'a Path>,
    pub web: Option<&'a Path>,
}

/// Points `link` at `target` in one step: a new link beside it, renamed over it.
fn relink(link: &Path, target: &Path) -> Result<(), UpdateError> {
    let mut name = link.file_name().map_or_else(OsString::new, OsString::from);
    name.push(format!(".new-{}", process::id()));
    let fresh = link.with_file_name(name);
    match fs::remove_file(&fresh) {
        Err(error) if error.kind() != ErrorKind::NotFound => {
            return Err(UpdateError::io(&fresh)(error));
        }
        Ok(()) | Err(_) => {}
    }
    symlink(target, &fresh).map_err(UpdateError::io(&fresh))?;
    fs::rename(&fresh, link).map_err(UpdateError::io(link))
}

/// Copies the file `from` to `to` with `mode`.
fn copy_file(from: &Path, to: &Path, mode: u32) -> Result<(), UpdateError> {
    fs::copy(from, to).map_err(UpdateError::io(from))?;
    fs::set_permissions(to, fs::Permissions::from_mode(mode)).map_err(UpdateError::io(to))
}

/// Copies the directory `from` into the new directory `to`, every directory 0755 and file 0644.
fn copy_tree(from: &Path, to: &Path) -> Result<(), UpdateError> {
    fs::create_dir_all(to).map_err(UpdateError::io(to))?;
    fs::set_permissions(to, fs::Permissions::from_mode(0o755)).map_err(UpdateError::io(to))?;
    for entry in fs::read_dir(from).map_err(UpdateError::io(from))? {
        let entry = entry.map_err(UpdateError::io(from))?;
        let target = to.join(entry.file_name());
        let kind = entry.file_type().map_err(UpdateError::io(entry.path()))?;
        if kind.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else {
            copy_file(&entry.path(), &target, 0o644)?;
        }
    }
    Ok(())
}

fn remove(path: &Path) -> Result<(), UpdateError> {
    let removed = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(error) => Err(error),
    };
    match removed {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(UpdateError::io(path)(error)),
        Ok(()) | Err(_) => Ok(()),
    }
}

/// `<version>+<first 8 hex of the executable's SHA-256>`: the same release laid out twice gets the same name.
pub fn dir_name(version: &str, binary: &[u8]) -> String {
    let sum = sha256(binary);
    format!("{version}+{}", sum.get(..8).unwrap_or(&sum))
}

impl Layout {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// The installer's layout under [`DEFAULT_ROOT`].
    pub fn standard() -> Self {
        Self::new(DEFAULT_ROOT)
    }

    /// The layout `exe` runs from, when it is `<root>/versions/<dir>/omzero`.
    pub fn of_exe(exe: &Path) -> Option<Self> {
        let version = exe.parent()?;
        let versions = version.parent()?;
        (exe.file_name()? == BINARY && versions.file_name()? == VERSIONS)
            .then(|| Self::new(versions.parent().unwrap_or(versions)))
    }

    pub fn versions(&self) -> PathBuf {
        self.root.join(VERSIONS)
    }

    /// The link to the release that runs.
    pub fn current(&self) -> PathBuf {
        self.root.join(CURRENT)
    }

    /// The link to the release that ran before.
    pub fn previous(&self) -> PathBuf {
        self.root.join(PREVIOUS)
    }

    /// Where downloads wait while they are checked, on the same file system as the versions.
    pub fn staging(&self) -> PathBuf {
        self.root.join("staging")
    }

    fn resolve(&self, link: &Path) -> Option<PathBuf> {
        let target = fs::read_link(link).ok()?;
        let full = if target.is_absolute() {
            target
        } else {
            self.root.join(target)
        };
        full.is_dir().then_some(full)
    }

    /// The release directory `current` points at.
    pub fn current_dir(&self) -> Option<PathBuf> {
        self.resolve(&self.current())
    }

    /// The release directory `previous` points at.
    pub fn previous_dir(&self) -> Option<PathBuf> {
        self.resolve(&self.previous())
    }

    /// The link target for `dir`: relative inside the root, so the root can move.
    fn target(&self, dir: &Path) -> PathBuf {
        dir.strip_prefix(&self.root)
            .map_or_else(|_outside| dir.to_owned(), Path::to_owned)
    }

    /// Points `current` at `dir`.
    pub fn point_current(&self, dir: &Path) -> Result<(), UpdateError> {
        relink(&self.current(), &self.target(dir))
    }

    /// Points `previous` at `dir`.
    pub fn point_previous(&self, dir: &Path) -> Result<(), UpdateError> {
        relink(&self.previous(), &self.target(dir))
    }

    /// Makes `dir` current and the release that was current the previous one.
    pub fn switch(&self, dir: &Path) -> Result<(), UpdateError> {
        let was = self.current_dir();
        if let Some(was) = was.filter(|was| was != dir) {
            self.point_previous(&was)?;
        }
        self.point_current(dir)
    }

    /// Moves the unpacked release `unpacked` into `versions/`, named by [`dir_name`]; answers where it is.
    /// The same release already there is kept and `unpacked` removed.
    pub fn adopt(&self, unpacked: &Path, version: &str) -> Result<PathBuf, UpdateError> {
        let binary = unpacked.join(BINARY);
        let bytes = fs::read(&binary).map_err(UpdateError::io(&binary))?;
        let dir = self.versions().join(dir_name(version, &bytes));
        fs::create_dir_all(self.versions()).map_err(UpdateError::io(self.versions()))?;
        if dir.join(BINARY).is_file() {
            remove(unpacked)?;
            return Ok(dir);
        }
        remove(&dir)?;
        fs::rename(unpacked, &dir).map_err(UpdateError::io(&dir))?;
        Ok(dir)
    }

    /// Copies a release from loose files (`binary`, and the progress view and web app when given) into `versions/`,
    /// as the installer does with what sits next to it and an older install with what it has in place.
    pub fn copy_in(&self, version: &str, files: Loose<'_>) -> Result<PathBuf, UpdateError> {
        let staging = self
            .staging()
            .join(format!("copy-{}-{}", process::id(), version));
        remove(&staging)?;
        fs::create_dir_all(&staging).map_err(UpdateError::io(&staging))?;
        let filled = self.fill(&staging, version, files);
        if filled.is_err() {
            remove(&staging)?;
        }
        filled
    }

    fn fill(
        &self,
        staging: &Path,
        version: &str,
        files: Loose<'_>,
    ) -> Result<PathBuf, UpdateError> {
        copy_file(files.binary, &staging.join(BINARY), 0o755)?;
        if let Some(tui) = files.tui.filter(|tui| tui.is_file()) {
            copy_file(tui, &staging.join(TUI), 0o755)?;
        }
        if let Some(web) = files.web.filter(|web| web.is_dir()) {
            copy_tree(web, &staging.join(WEB))?;
        }
        self.adopt(staging, version)
    }

    /// Makes `link` a link to `current/<name>`, replacing the file or directory there; true when it changed.
    pub fn link(&self, link: &Path, name: &str) -> Result<bool, UpdateError> {
        let target = self.current().join(name);
        if fs::read_link(link).is_ok_and(|now| now == target) {
            return Ok(false);
        }
        if let Some(dir) = link.parent() {
            fs::create_dir_all(dir).map_err(UpdateError::io(dir))?;
        }
        let real_dir = fs::symlink_metadata(link).is_ok_and(|meta| meta.is_dir());
        if real_dir {
            let mut name = link.file_name().map_or_else(OsString::new, OsString::from);
            name.push(format!(".old-{}", process::id()));
            let old = link.with_file_name(name);
            fs::rename(link, &old).map_err(UpdateError::io(link))?;
            relink(link, &target)?;
            remove(&old)?;
        } else {
            relink(link, &target)?;
        }
        Ok(true)
    }

    /// Removes every release but the current and the previous one, and what staging left; answers what went.
    pub fn prune(&self) -> Result<Vec<PathBuf>, UpdateError> {
        let keep = [self.current_dir(), self.previous_dir()];
        let mut gone = Vec::new();
        let entries = match fs::read_dir(self.versions()) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(gone),
            Err(error) => return Err(UpdateError::io(self.versions())(error)),
        };
        for entry in entries {
            let path = entry.map_err(UpdateError::io(self.versions()))?.path();
            if keep.iter().flatten().any(|kept| *kept == path) {
                continue;
            }
            remove(&path)?;
            gone.push(path);
        }
        remove(&self.staging())?;
        Ok(gone)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process;

    use super::{Layout, Loose, dir_name};

    fn release(at: &Path, binary: &str) -> PathBuf {
        fs::create_dir_all(at.join("web")).unwrap();
        fs::write(at.join("omzero"), binary).unwrap();
        fs::write(at.join("web/index.html"), binary).unwrap();
        at.to_owned()
    }

    #[test]
    fn the_layout_is_found_from_the_executable_it_runs() {
        assert_eq!(
            Layout::of_exe(Path::new("/opt/omz/versions/0.2.4+1a2b3c4d/omzero")),
            Some(Layout::new("/opt/omz"))
        );
        assert_eq!(Layout::of_exe(Path::new("/usr/local/bin/omzero")), None);
        assert_eq!(
            Layout::of_exe(Path::new("/opt/omz/versions/0.2.4/omzero-tui")),
            None
        );
        assert_eq!(
            Layout::standard().current(),
            Path::new("/usr/local/lib/omegastar-zero/current")
        );
        assert_eq!(dir_name("0.2.4", b""), "0.2.4+e3b0c442");
    }

    #[test]
    fn switching_moves_current_and_keeps_the_one_before_as_previous() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(dir.path());
        let one = layout
            .adopt(&release(&dir.path().join("u1"), "v1"), "0.2.4")
            .unwrap();
        assert_eq!(one, layout.versions().join(dir_name("0.2.4", b"v1")));
        assert!(!dir.path().join("u1").exists());
        assert_eq!(layout.current_dir(), None);
        layout.switch(&one).unwrap();
        assert_eq!(layout.current_dir(), Some(one.clone()));
        assert_eq!(layout.previous_dir(), None);
        assert_eq!(
            fs::read_link(layout.current()).unwrap(),
            Path::new("versions").join(dir_name("0.2.4", b"v1"))
        );
        let two = layout
            .adopt(&release(&dir.path().join("u2"), "v2"), "0.2.5")
            .unwrap();
        layout.switch(&two).unwrap();
        assert_eq!(layout.current_dir(), Some(two.clone()));
        assert_eq!(layout.previous_dir(), Some(one.clone()));
        layout.switch(&two).unwrap();
        assert_eq!(
            layout.previous_dir(),
            Some(one.clone()),
            "switching to current keeps previous"
        );
        let again = layout
            .adopt(&release(&dir.path().join("u3"), "v2"), "0.2.5")
            .unwrap();
        assert_eq!(again, two, "the same release is not laid out twice");
        assert!(!dir.path().join("u3").exists());
        let three = layout
            .adopt(&release(&dir.path().join("u4"), "v3"), "0.2.6")
            .unwrap();
        layout.switch(&three).unwrap();
        fs::create_dir_all(layout.staging().join("left")).unwrap();
        let gone = layout.prune().unwrap();
        assert_eq!(gone, [one]);
        assert!(!layout.staging().exists());
        assert_eq!(layout.previous_dir(), Some(two));
    }

    #[test]
    fn links_replace_old_files_and_directories_and_follow_current() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(dir.path().join("lib"));
        let bin = dir.path().join("bin/omzero");
        let web = dir.path().join("share/web");
        fs::create_dir_all(dir.path().join("bin")).unwrap();
        fs::write(&bin, "old binary").unwrap();
        fs::create_dir_all(web.join("assets")).unwrap();
        fs::write(web.join("index.html"), "old web").unwrap();
        let tui = dir.path().join("bin/omzero-tui");
        let loose = Loose {
            binary: &bin,
            tui: Some(&tui),
            web: Some(&web),
        };
        let one = layout.copy_in("0.2.3", loose).unwrap();
        assert_eq!(
            fs::read_to_string(one.join("omzero")).unwrap(),
            "old binary"
        );
        assert_eq!(
            fs::read_to_string(one.join("web/index.html")).unwrap(),
            "old web"
        );
        assert!(!one.join("omzero-tui").exists());
        let mode = fs::metadata(one.join("omzero"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o755);
        layout.switch(&one).unwrap();
        assert!(layout.link(&bin, "omzero").unwrap());
        assert!(layout.link(&web, "web").unwrap());
        assert!(!layout.link(&bin, "omzero").unwrap());
        assert_eq!(fs::read_to_string(&bin).unwrap(), "old binary");
        assert_eq!(
            fs::read_to_string(web.join("index.html")).unwrap(),
            "old web"
        );
        let two = layout
            .adopt(&release(&dir.path().join("u2"), "new"), "0.2.4")
            .unwrap();
        layout.switch(&two).unwrap();
        assert_eq!(fs::read_to_string(&bin).unwrap(), "new");
        assert_eq!(fs::read_to_string(web.join("index.html")).unwrap(), "new");
        let leftovers: Vec<_> = fs::read_dir(dir.path().join("share")).unwrap().collect();
        assert_eq!(leftovers.len(), 1, "no old web directory is left behind");
        let missing = dir.path().join("missing");
        let none = Loose {
            binary: &missing,
            tui: None,
            web: None,
        };
        assert!(layout.copy_in("0.2.5", none).is_err());
        assert!(
            !layout
                .staging()
                .join(format!("copy-{}-0.2.5", process::id()))
                .exists()
        );
    }
}
