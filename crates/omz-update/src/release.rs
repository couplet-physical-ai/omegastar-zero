//! Finding the latest release and downloading its assets.
//! They come from GitHub's latest-release API, or from a directory of one release's assets.
//! `OMZ_RELEASE_BASE` names that directory (a mirror, an air-gapped copy or a test), as for the npm installer.

use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

use omz_core::crypto::install_crypto_provider;
use reqwest::StatusCode;
use reqwest::header::{ACCEPT, USER_AGENT};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::fs::{self, File};
use tokio::io::AsyncWriteExt;
use url::Url;
use utoipa::ToSchema;

use crate::version::Version;
use crate::{CURRENT, UpdateError};

/// The project whose releases servers follow.
pub const REPO: &str = "couplet-physical-ai/omegastar-zero";
/// GitHub's latest-release API for [`REPO`].
pub const LATEST_API: &str =
    "https://api.github.com/repos/couplet-physical-ai/omegastar-zero/releases/latest";
/// A directory of one release's assets to update from instead of GitHub, the same variable the npm installer reads.
pub const BASE_ENV: &str = "OMZ_RELEASE_BASE";
/// Another latest-release API in GitHub's format, such as a GitHub Enterprise mirror.
pub const API_ENV: &str = "OMZ_RELEASE_API";
/// The optional asset that says whether servers may update to the release in place.
pub const MANIFEST: &str = "update.json";
/// The desktop app's update manifest, which also names the version.
pub const DESKTOP_MANIFEST: &str = "latest.json";
/// The word that marks a release as manual in its notes: put it on a line of its own.
pub const MANUAL_MARK: &str = "manual_upgrade";

/// How long one small request (the release, a manifest, the checksums) may take.
const SMALL: Duration = Duration::from_secs(30);
/// How long the archive download may take.
const LARGE: Duration = Duration::from_mins(30);

/// Where releases come from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    /// A latest-release API in GitHub's format.
    Api { url: String },
    /// A directory (`https://…` or `file:///…`) holding one release's assets: `update.json` or `latest.json` names
    /// its version.
    Base { url: String },
}

impl Source {
    /// [`BASE_ENV`] first, then [`API_ENV`], else GitHub.
    pub fn from_env(env: impl Fn(&str) -> Option<String>) -> Self {
        let set = |name| env(name).filter(|value: &String| !value.trim().is_empty());
        if let Some(url) = set(BASE_ENV) {
            return Self::Base {
                url: url.trim().trim_end_matches('/').to_owned(),
            };
        }
        Self::Api {
            url: set(API_ENV).map_or_else(|| LATEST_API.to_owned(), |url| url.trim().to_owned()),
        }
    }

    /// The source as people read it.
    pub fn describe(&self) -> String {
        match self {
            Self::Api { url } if url == LATEST_API => "GitHub Releases".to_owned(),
            Self::Api { url } | Self::Base { url } => url.clone(),
        }
    }
}

/// `update.json`: whether servers may update to this release in place.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct Manifest {
    /// The release's version, `X.Y.Z`.
    pub version: String,
    /// The oldest version that may update to this one in place; older servers run the installer.
    pub min_from: Option<String>,
    /// True when this release needs the installer, not an in-app update.
    pub manual: bool,
    /// Where people read the release notes.
    pub notes_url: Option<String>,
}

/// A published release.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Release {
    /// `X.Y.Z`.
    pub version: String,
    /// The release notes as published (Markdown).
    pub notes: String,
    /// Where people read the notes.
    pub notes_url: Option<String>,
    /// When it was published (RFC 3339).
    pub published_at: Option<String>,
    /// Asset name to download URL, as the release lists them.
    pub assets: BTreeMap<String, String>,
    /// The directory every asset is under, for a release that does not list them.
    pub base: Option<String>,
    pub manifest: Option<Manifest>,
}

impl Release {
    /// Where to download the asset `name`.
    pub fn asset_url(&self, name: &str) -> Result<String, UpdateError> {
        self.assets
            .get(name)
            .cloned()
            .or_else(|| self.base.as_ref().map(|base| format!("{base}/{name}")))
            .ok_or_else(|| UpdateError::NoAsset {
                version: self.version.clone(),
                name: name.to_owned(),
            })
    }

    /// The start of the notes: up to `max` characters, cut at a line end when there is one.
    pub fn excerpt(&self, max: usize) -> String {
        let notes = self.notes.trim();
        if notes.chars().count() <= max {
            return notes.to_owned();
        }
        let cut: String = notes.chars().take(max).collect();
        let at_line = cut.rfind('\n').filter(|at| *at > max / 3);
        let kept = at_line.map_or(cut.as_str(), |at| cut.get(..at).unwrap_or(cut.as_str()));
        format!("{}…", kept.trim_end())
    }
}

/// Whether a server on one version may install a release itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "verdict", rename_all = "snake_case")]
pub enum Judgement {
    /// The release is not newer.
    UpToDate,
    /// Newer and fine to install in place.
    Newer,
    /// Newer, but it needs the installer; `reason` says why.
    Manual { reason: String },
}

impl Judgement {
    /// Judges `release` for a server on `current`: only forward, never across a major version, never when the release
    /// says it needs the installer, and never from older than its `min_from`.
    pub fn of(current: &Version, release: &Release) -> Result<Self, UpdateError> {
        let latest: Version = release.version.parse()?;
        if latest <= *current {
            return Ok(Self::UpToDate);
        }
        let manual = |reason: String| Ok(Self::Manual { reason });
        if latest.major != current.major {
            return manual(format!(
                "{latest} is a new major version: update with the installer and read the upgrade notes first"
            ));
        }
        let marked = release.notes.lines().any(|line| {
            line.trim()
                .trim_matches('`')
                .eq_ignore_ascii_case(MANUAL_MARK)
        });
        let Some(manifest) = &release.manifest else {
            return if marked {
                manual(format!(
                    "the notes of {latest} mark it {MANUAL_MARK}: update with the installer"
                ))
            } else {
                Ok(Self::Newer)
            };
        };
        if manifest.manual || marked {
            return manual(format!(
                "{latest} is marked for a manual upgrade: update with the installer"
            ));
        }
        if !manifest.version.is_empty() && manifest.version.parse::<Version>()? != latest {
            return manual(format!(
                "the release {latest} carries an update.json for {}: update with the installer",
                manifest.version
            ));
        }
        if let Some(min) = &manifest.min_from
            && *current < min.parse::<Version>()?
        {
            return manual(format!(
                "{latest} updates in place only from {min} or newer: update with the installer"
            ));
        }
        Ok(Self::Newer)
    }
}

/// The client to download with when there is no other: platform certificates, this build's user agent.
pub fn http_client() -> Result<reqwest::Client, UpdateError> {
    install_crypto_provider();
    reqwest::Client::builder()
        .user_agent(format!("omegastar-zero/{CURRENT}"))
        .connect_timeout(Duration::from_secs(10))
        .build()
        .map_err(|source| UpdateError::Http {
            url: String::new(),
            source,
        })
}

fn file_path(url: &str) -> Result<Option<PathBuf>, UpdateError> {
    if !url.starts_with("file:") {
        return Ok(None);
    }
    let parsed = Url::parse(url).map_err(|source| UpdateError::Url {
        url: url.to_owned(),
        source: Some(source),
    })?;
    // A file URL with a host or a relative path has no local path; there is no cause to carry.
    parsed
        .to_file_path()
        .map(Some)
        .map_err(|()| UpdateError::Url {
            url: url.to_owned(),
            source: None,
        })
}

/// The bytes at `url` (`https://`, `http://` or `file://`).
pub async fn fetch(http: &reqwest::Client, url: &str) -> Result<Vec<u8>, UpdateError> {
    if let Some(path) = file_path(url)? {
        return match fs::read(&path).await {
            Ok(bytes) => Ok(bytes),
            Err(error) if error.kind() == ErrorKind::NotFound => Err(UpdateError::Missing {
                url: url.to_owned(),
            }),
            Err(source) => Err(UpdateError::Io { path, source }),
        };
    }
    let failed = |source| UpdateError::Http {
        url: url.to_owned(),
        source,
    };
    let response = http
        .get(url)
        .header(USER_AGENT, format!("omegastar-zero/{CURRENT}"))
        .header(ACCEPT, "application/vnd.github+json, application/json, */*")
        .timeout(SMALL)
        .send()
        .await
        .map_err(failed)?;
    match response.status() {
        StatusCode::NOT_FOUND => Err(UpdateError::Missing {
            url: url.to_owned(),
        }),
        status if status.is_success() => Ok(response.bytes().await.map_err(failed)?.to_vec()),
        status => Err(UpdateError::Status {
            url: url.to_owned(),
            status: status.as_u16(),
        }),
    }
}

fn json<T: for<'de> Deserialize<'de>>(bytes: &[u8], what: &str) -> Result<T, UpdateError> {
    serde_json::from_slice(bytes).map_err(|source| UpdateError::Json {
        what: what.to_owned(),
        source,
    })
}

/// What GitHub's latest-release API answers, the fields read.
#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
}

/// The desktop app's `latest.json`, the fields read.
#[derive(Debug, Deserialize)]
struct DesktopManifest {
    version: String,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    pub_date: Option<String>,
}

/// The latest release `source` offers.
pub async fn latest(http: &reqwest::Client, source: &Source) -> Result<Release, UpdateError> {
    match source {
        Source::Api { url } => from_api(http, url).await,
        Source::Base { url } => from_base(http, url).await,
    }
}

async fn from_api(http: &reqwest::Client, url: &str) -> Result<Release, UpdateError> {
    let found: GitHubRelease = json(&fetch(http, url).await?, url)?;
    let version = found.tag_name.trim_start_matches('v').to_owned();
    let assets: BTreeMap<String, String> = found
        .assets
        .into_iter()
        .map(|asset| (asset.name, asset.browser_download_url))
        .collect();
    let manifest = match assets.get(MANIFEST) {
        Some(at) => Some(json::<Manifest>(&fetch(http, at).await?, MANIFEST)?),
        None => None,
    };
    Ok(Release {
        notes_url: manifest
            .as_ref()
            .and_then(|m| m.notes_url.clone())
            .or(found.html_url),
        version,
        notes: found.body.unwrap_or_default(),
        published_at: found.published_at,
        assets,
        base: None,
        manifest,
    })
}

async fn from_base(http: &reqwest::Client, base: &str) -> Result<Release, UpdateError> {
    let release = |version: String,
                   notes: Option<String>,
                   published_at,
                   manifest: Option<Manifest>| Release {
        notes_url: manifest.as_ref().and_then(|m| m.notes_url.clone()),
        version,
        notes: notes.unwrap_or_default(),
        published_at,
        assets: BTreeMap::new(),
        base: Some(base.to_owned()),
        manifest,
    };
    match fetch(http, &format!("{base}/{MANIFEST}")).await {
        Ok(bytes) => {
            let manifest: Manifest = json(&bytes, MANIFEST)?;
            if manifest.version.is_empty() {
                return Err(UpdateError::NoVersion {
                    url: base.to_owned(),
                });
            }
            let desktop = desktop_manifest(http, base).await?;
            let notes = desktop.as_ref().and_then(|d| d.notes.clone());
            let date = desktop.and_then(|d| d.pub_date);
            Ok(release(
                manifest.version.clone(),
                notes,
                date,
                Some(manifest),
            ))
        }
        Err(UpdateError::Missing { .. }) => match desktop_manifest(http, base).await? {
            Some(desktop) => Ok(release(
                desktop.version,
                desktop.notes,
                desktop.pub_date,
                None,
            )),
            None => Err(UpdateError::NoVersion {
                url: base.to_owned(),
            }),
        },
        Err(error) => Err(error),
    }
}

async fn desktop_manifest(
    http: &reqwest::Client,
    base: &str,
) -> Result<Option<DesktopManifest>, UpdateError> {
    match fetch(http, &format!("{base}/{DESKTOP_MANIFEST}")).await {
        Ok(bytes) => json(&bytes, DESKTOP_MANIFEST).map(Some),
        Err(UpdateError::Missing { .. }) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Bytes so far and the expected total of a download.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    pub done: u64,
    pub total: Option<u64>,
}

impl Progress {
    /// Whole percent, when the total is known.
    pub fn percent(self) -> Option<u8> {
        let total = self.total.filter(|total| *total > 0)?;
        u8::try_from(self.done.min(total).saturating_mul(100) / total).ok()
    }
}

/// Downloads `url` to the new file `to`, reporting progress, and answers its SHA-256.
pub async fn download(
    http: &reqwest::Client,
    url: &str,
    to: &Path,
    mut progress: impl FnMut(Progress) + Send,
) -> Result<String, UpdateError> {
    if file_path(url)?.is_some() {
        let bytes = fetch(http, url).await?;
        let total = u64::try_from(bytes.len()).ok();
        fs::write(to, &bytes).await.map_err(UpdateError::io(to))?;
        progress(Progress {
            done: total.unwrap_or_default(),
            total,
        });
        return Ok(hex::encode(Sha256::digest(&bytes)));
    }
    let failed = |source| UpdateError::Http {
        url: url.to_owned(),
        source,
    };
    let mut response = http
        .get(url)
        .header(USER_AGENT, format!("omegastar-zero/{CURRENT}"))
        .timeout(LARGE)
        .send()
        .await
        .map_err(failed)?;
    let status = response.status();
    if status == StatusCode::NOT_FOUND {
        return Err(UpdateError::Missing {
            url: url.to_owned(),
        });
    }
    if !status.is_success() {
        return Err(UpdateError::Status {
            url: url.to_owned(),
            status: status.as_u16(),
        });
    }
    let total = response.content_length();
    let mut file = File::create(to).await.map_err(UpdateError::io(to))?;
    let mut hasher = Sha256::new();
    let mut done = 0_u64;
    progress(Progress { done, total });
    while let Some(chunk) = response.chunk().await.map_err(failed)? {
        hasher.update(&chunk);
        file.write_all(&chunk).await.map_err(UpdateError::io(to))?;
        done = done.saturating_add(u64::try_from(chunk.len()).unwrap_or(u64::MAX));
        progress(Progress { done, total });
    }
    file.flush().await.map_err(UpdateError::io(to))?;
    file.sync_all().await.map_err(UpdateError::io(to))?;
    Ok(hex::encode(hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::Path;

    use super::{
        Judgement, Manifest, Progress, Release, Source, download, fetch, http_client, latest,
    };
    use crate::UpdateError;
    use crate::sums::sha256;
    use crate::version::Version;

    fn release(version: &str) -> Release {
        Release {
            version: version.to_owned(),
            notes: String::new(),
            notes_url: None,
            published_at: None,
            assets: BTreeMap::new(),
            base: None,
            manifest: None,
        }
    }

    fn judge(current: &str, release: &Release) -> Judgement {
        Judgement::of(&current.parse::<Version>().unwrap(), release).unwrap()
    }

    fn is_manual(judgement: &Judgement, words: &str) -> bool {
        matches!(judgement, Judgement::Manual { reason } if reason.contains(words))
    }

    #[test]
    fn the_source_is_the_base_then_the_api_then_github() {
        let env = |pairs: &'static [(&str, &str)]| {
            move |name: &str| {
                pairs
                    .iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| (*value).to_owned())
            }
        };
        assert_eq!(
            Source::from_env(env(&[])),
            Source::Api {
                url: super::LATEST_API.to_owned()
            }
        );
        assert_eq!(Source::from_env(env(&[])).describe(), "GitHub Releases");
        assert_eq!(
            Source::from_env(env(&[(
                "OMZ_RELEASE_API",
                "https://ghe.example.com/api/latest"
            )])),
            Source::Api {
                url: "https://ghe.example.com/api/latest".to_owned()
            }
        );
        let base = Source::from_env(env(&[
            ("OMZ_RELEASE_BASE", "file:///srv/release/ "),
            ("OMZ_RELEASE_API", "https://ghe.example.com/api/latest"),
        ]));
        assert_eq!(
            base,
            Source::Base {
                url: "file:///srv/release".to_owned()
            }
        );
        assert_eq!(base.describe(), "file:///srv/release");
        assert_eq!(
            Source::from_env(env(&[("OMZ_RELEASE_BASE", "  ")])),
            Source::from_env(env(&[]))
        );
    }

    #[test]
    fn only_newer_releases_of_the_same_major_without_a_manual_mark_install_in_place() {
        assert_eq!(judge("0.2.4", &release("0.2.4")), Judgement::UpToDate);
        assert_eq!(judge("0.2.4", &release("0.2.3")), Judgement::UpToDate);
        assert_eq!(judge("0.2.4", &release("0.2.5")), Judgement::Newer);
        assert_eq!(judge("0.2.4", &release("0.3.0")), Judgement::Newer);
        assert_eq!(judge("0.2.4-test", &release("0.2.4")), Judgement::Newer);
        assert!(is_manual(
            &judge("0.2.4", &release("1.0.0")),
            "new major version"
        ));
        let mut marked = release("0.2.5");
        marked.notes = "Fixes.\n\n`manual_upgrade`\n".to_owned();
        assert!(is_manual(&judge("0.2.4", &marked), "manual_upgrade"));
        marked.notes = "Not a manual_upgrade: fine".to_owned();
        assert_eq!(judge("0.2.4", &marked), Judgement::Newer);
        assert!(Judgement::of(&"0.2.4".parse().unwrap(), &release("latest")).is_err());
    }

    #[test]
    fn the_manifest_can_ask_for_the_installer() {
        let with = |manifest: Manifest| Release {
            manifest: Some(manifest),
            ..release("0.2.6")
        };
        let plain = Manifest {
            version: "0.2.6".to_owned(),
            ..Manifest::default()
        };
        assert_eq!(judge("0.2.4", &with(plain.clone())), Judgement::Newer);
        let manual = Manifest {
            manual: true,
            ..plain.clone()
        };
        assert!(is_manual(
            &judge("0.2.4", &with(manual)),
            "marked for a manual upgrade"
        ));
        let from = Manifest {
            min_from: Some("0.2.5".to_owned()),
            ..plain.clone()
        };
        assert!(is_manual(
            &judge("0.2.4", &with(from.clone())),
            "only from 0.2.5"
        ));
        assert_eq!(judge("0.2.5", &with(from)), Judgement::Newer);
        let other = Manifest {
            version: "0.2.7".to_owned(),
            ..plain.clone()
        };
        assert!(is_manual(
            &judge("0.2.4", &with(other)),
            "update.json for 0.2.7"
        ));
        let unnamed = Manifest {
            version: String::new(),
            ..plain
        };
        assert_eq!(judge("0.2.4", &with(unnamed)), Judgement::Newer);
    }

    #[test]
    fn assets_come_from_the_list_or_under_the_base() {
        let mut listed = release("0.2.5");
        listed.assets.insert(
            "SHA256SUMS".to_owned(),
            "https://dl.example.com/v0.2.5/SHA256SUMS".to_owned(),
        );
        assert_eq!(
            listed.asset_url("SHA256SUMS").unwrap(),
            "https://dl.example.com/v0.2.5/SHA256SUMS"
        );
        assert!(matches!(
            listed.asset_url("omzero-x.tar.gz"),
            Err(UpdateError::NoAsset { .. })
        ));
        listed.base = Some("file:///srv/rel".to_owned());
        assert_eq!(
            listed.asset_url("omzero-x.tar.gz").unwrap(),
            "file:///srv/rel/omzero-x.tar.gz"
        );
    }

    #[test]
    fn the_excerpt_keeps_short_notes_and_cuts_long_ones_at_a_line() {
        let mut notes = release("0.2.5");
        notes.notes = "  Short notes.\n".to_owned();
        assert_eq!(notes.excerpt(100), "Short notes.");
        notes.notes = format!("{}\n{}", "a".repeat(50), "b".repeat(100));
        assert_eq!(notes.excerpt(80), format!("{}…", "a".repeat(50)));
        notes.notes = "c".repeat(100);
        assert_eq!(notes.excerpt(10), format!("{}…", "c".repeat(10)));
    }

    #[test]
    fn progress_is_a_whole_percent_of_a_known_total() {
        let at = |done, total| Progress { done, total }.percent();
        assert_eq!(at(0, Some(200)), Some(0));
        assert_eq!(at(150, Some(200)), Some(75));
        assert_eq!(at(300, Some(200)), Some(100));
        assert_eq!(at(5, None), None);
        assert_eq!(at(5, Some(0)), None);
    }

    fn write(dir: &Path, name: &str, text: &str) {
        fs::write(dir.join(name), text).unwrap();
    }

    #[tokio::test]
    async fn a_release_directory_names_its_version_in_update_json_or_latest_json() {
        let dir = tempfile::tempdir().unwrap();
        let base = format!("file://{}", dir.path().display());
        let source = Source::Base { url: base.clone() };
        let http = http_client().unwrap();
        assert!(matches!(
            latest(&http, &source).await,
            Err(UpdateError::NoVersion { .. })
        ));
        write(
            dir.path(),
            "latest.json",
            r#"{"version":"0.2.5","notes":"See the notes.","pub_date":"2026-12-20T03:00:00Z"}"#,
        );
        let desktop = latest(&http, &source).await.unwrap();
        assert_eq!(
            (desktop.version.as_str(), desktop.notes.as_str()),
            ("0.2.5", "See the notes.")
        );
        assert_eq!(desktop.manifest, None);
        assert_eq!(
            desktop.asset_url("SHA256SUMS").unwrap(),
            format!("{base}/SHA256SUMS")
        );
        write(
            dir.path(),
            "update.json",
            r#"{"version":"0.2.6","min_from":"0.2.4","manual":false,"notes_url":"https://example.com/notes"}"#,
        );
        let found = latest(&http, &source).await.unwrap();
        assert_eq!(found.version, "0.2.6");
        assert_eq!(
            found.notes_url.as_deref(),
            Some("https://example.com/notes")
        );
        assert_eq!(found.published_at.as_deref(), Some("2026-12-20T03:00:00Z"));
        assert_eq!(
            found.manifest.and_then(|m| m.min_from).as_deref(),
            Some("0.2.4")
        );
        write(dir.path(), "update.json", "{not json");
        assert!(matches!(
            latest(&http, &source).await,
            Err(UpdateError::Json { .. })
        ));
        write(dir.path(), "update.json", r#"{"manual":true}"#);
        assert!(matches!(
            latest(&http, &source).await,
            Err(UpdateError::NoVersion { .. })
        ));
    }

    #[tokio::test]
    async fn file_downloads_are_hashed_and_report_their_size() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "a.tar.gz", "archive");
        let http = http_client().unwrap();
        let url = format!("file://{}/a.tar.gz", dir.path().display());
        let to = dir.path().join("copy");
        let mut seen = Vec::new();
        let sum = download(&http, &url, &to, |p| seen.push(p)).await.unwrap();
        assert_eq!(sum, sha256(b"archive"));
        assert_eq!(fs::read(&to).unwrap(), b"archive");
        assert_eq!(
            seen,
            [Progress {
                done: 7,
                total: Some(7)
            }]
        );
        let missing = format!("file://{}/none", dir.path().display());
        assert!(matches!(
            fetch(&http, &missing).await,
            Err(UpdateError::Missing { .. })
        ));
        assert!(matches!(
            fetch(&http, "file://example.com/release/update.json").await,
            Err(UpdateError::Url { .. })
        ));
    }
}
