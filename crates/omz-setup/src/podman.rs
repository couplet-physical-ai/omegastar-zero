//! Rootful podman: the command line for containers, the API socket for pulls with byte progress.

use std::collections::HashMap;
use std::env::consts::ARCH;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::process::Output;
use std::time::Duration;

use serde::Deserialize;
use tokio::process::Command;
use tokio::time::timeout;
use url::Url;

use crate::SetupError;

const SOCKET: &str = "/run/podman/podman.sock";
const SHORT: Duration = Duration::from_secs(60);
const PULL_STALL: Duration = Duration::from_secs(300);
const CLI_PULL: Duration = Duration::from_secs(3600);

/// Whether this process runs as root, which rootful podman needs.
pub(crate) fn is_root() -> bool {
    fs::metadata("/proc/self").is_ok_and(|meta| meta.uid() == 0)
}

/// The command as shown in errors: the subcommand only, since arguments may hold secrets.
fn label(args: &[&str]) -> String {
    format!("podman {}", args.first().copied().unwrap_or_default())
}

#[cfg_attr(test, mutants::skip)]
async fn output(args: &[&str], limit: Duration) -> Result<Output, SetupError> {
    let run = Command::new("podman")
        .args(args)
        .kill_on_drop(true)
        .output();
    match timeout(limit, run).await {
        Ok(result) => result.map_err(|source| SetupError::Spawn {
            command: label(args),
            source,
        }),
        Err(_elapsed) => Err(SetupError::Timeout {
            command: label(args),
            seconds: limit.as_secs(),
        }),
    }
}

fn tail(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let lines: Vec<&str> = text.trim().lines().collect();
    let skip = lines.len().saturating_sub(12);
    lines.into_iter().skip(skip).collect::<Vec<_>>().join("\n")
}

/// Runs podman and returns its standard output, failing on a non-zero exit.
pub(crate) async fn run(args: &[&str], limit: Duration) -> Result<String, SetupError> {
    let out = output(args, limit).await?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
    } else {
        Err(SetupError::Command {
            command: label(args),
            output: tail(&out.stderr),
        })
    }
}

/// `podman <kind> exists <name>`: exit 0 means yes, 1 means no.
pub(crate) async fn exists(kind: &str, name: &str) -> Result<bool, SetupError> {
    let args = [kind, "exists", name];
    let out = output(&args, SHORT).await?;
    match out.status.code() {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        Some(_) | None => Err(SetupError::Command {
            command: label(&args),
            output: tail(&out.stderr),
        }),
    }
}

pub(crate) async fn running(container: &str) -> bool {
    run(
        &["inspect", "--format", "{{.State.Running}}", container],
        SHORT,
    )
    .await
    .is_ok_and(|state| state == "true")
}

pub(crate) async fn logs(container: &str) -> String {
    match output(&["logs", "--tail", "15", container], SHORT).await {
        Ok(out) => tail(&[out.stdout, out.stderr].concat()),
        Err(error) => error.chain(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    #[serde(default)]
    layers: Vec<Blob>,
    #[serde(default)]
    manifests: Vec<Entry>,
}

#[derive(Debug, Deserialize)]
struct Blob {
    digest: String,
    size: u64,
}

#[derive(Debug, Deserialize)]
struct Entry {
    digest: String,
    platform: Option<Platform>,
}

#[derive(Debug, Deserialize)]
struct Platform {
    architecture: String,
    os: String,
}

/// What a manifest says: the layer sizes of an image, or for a list, the digest of this machine's image.
#[derive(Debug, PartialEq, Eq)]
enum Parsed {
    Layers(HashMap<String, u64>),
    Platform(String),
    Unknown,
}

fn oci_arch(arch: &str) -> &str {
    match arch {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// Layer ids are the first 12 hex digits of the digest, as podman reports them.
fn layer_id(digest: &str) -> String {
    digest
        .trim_start_matches("sha256:")
        .chars()
        .take(12)
        .collect()
}

fn parse_manifest(json: &str, arch: &str) -> Parsed {
    let Ok(manifest) = serde_json::from_str::<Manifest>(json) else {
        return Parsed::Unknown;
    };
    if !manifest.layers.is_empty() {
        return Parsed::Layers(
            manifest
                .layers
                .into_iter()
                .map(|blob| (layer_id(&blob.digest), blob.size))
                .collect(),
        );
    }
    manifest
        .manifests
        .into_iter()
        .find(|entry| {
            entry
                .platform
                .as_ref()
                .is_some_and(|p| p.os == "linux" && p.architecture == oci_arch(arch))
        })
        .map_or(Parsed::Unknown, |entry| Parsed::Platform(entry.digest))
}

/// `docker.io/library/redis:alpine` → `docker.io/library/redis`.
fn repository(reference: &str) -> &str {
    match reference.rsplit_once(':') {
        Some((repo, tag)) if !tag.contains('/') => repo,
        Some(_) | None => reference,
    }
}

/// Compressed layer sizes of the image `reference` for this machine, from the registry. Empty when unknown.
pub(crate) async fn layer_sizes(reference: &str) -> HashMap<String, u64> {
    let inspect = |target: String| async move {
        run(&["manifest", "inspect", &target], SHORT)
            .await
            .map_or(Parsed::Unknown, |json| parse_manifest(&json, ARCH))
    };
    match inspect(reference.to_owned()).await {
        Parsed::Layers(sizes) => sizes,
        Parsed::Platform(digest) => {
            match inspect(format!("{}@{digest}", repository(reference))).await {
                Parsed::Layers(sizes) => sizes,
                Parsed::Platform(_) | Parsed::Unknown => HashMap::new(),
            }
        }
        Parsed::Unknown => HashMap::new(),
    }
}

/// One line of the Docker-compatible pull stream.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct PullEvent {
    #[serde(default)]
    status: String,
    #[serde(default)]
    id: String,
    #[serde(rename = "progressDetail", default)]
    detail: Detail,
    error: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct Detail {
    current: Option<u64>,
    total: Option<u64>,
}

/// Bytes fetched of one image, from its layer sizes and the pull events.
#[derive(Debug, Default)]
pub(crate) struct PullProgress {
    sizes: HashMap<String, u64>,
    fetched: HashMap<String, u64>,
}

impl PullProgress {
    pub(crate) fn new(sizes: HashMap<String, u64>) -> Self {
        Self {
            sizes,
            fetched: HashMap::new(),
        }
    }

    pub(crate) fn total(&self) -> u64 {
        self.sizes.values().sum()
    }

    pub(crate) fn fetched(&self) -> u64 {
        self.fetched
            .iter()
            .map(|(id, bytes)| (*bytes).min(self.sizes.get(id).copied().unwrap_or_default()))
            .sum()
    }

    pub(crate) fn apply(&mut self, event: &PullEvent) {
        match event.status.as_str() {
            "Downloading" => {
                if let (Some(current), Some(total)) = (event.detail.current, event.detail.total) {
                    self.sizes.entry(event.id.clone()).or_insert(total);
                    let seen = self.fetched.entry(event.id.clone()).or_default();
                    *seen = (*seen).max(current);
                }
            }
            "Download complete" | "Already exists" | "Pull complete" => {
                if let Some(size) = self.sizes.get(&event.id) {
                    self.fetched.insert(event.id.clone(), *size);
                }
            }
            _ => {}
        }
    }
}

/// Pulls `reference` through the API socket, passing every event to `on_event`.
/// Fails with [`SetupError::PodmanApi`] before anything was pulled when the socket does not answer.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn pull_api(
    reference: &str,
    mut on_event: impl FnMut(&PullEvent),
) -> Result<(), SetupError> {
    let pull_error = |message: String| SetupError::Pull {
        image: reference.to_owned(),
        message,
    };
    let client = reqwest::Client::builder()
        .unix_socket(SOCKET)
        .read_timeout(PULL_STALL)
        .build()
        .map_err(SetupError::PodmanApi)?;
    let url = Url::parse_with_params(
        "http://podman/v1.41/images/create",
        [("fromImage", reference)],
    )
    .map_err(|error| pull_error(error.to_string()))?;
    let mut response = client
        .post(url)
        .send()
        .await
        .map_err(SetupError::PodmanApi)?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(pull_error(format!("{status}: {}", body.trim())));
    }
    let mut buffer: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| pull_error(error.to_string()))?
    {
        buffer.extend_from_slice(&chunk);
        while let Some(end) = buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = buffer.drain(..=end).collect();
            let Ok(event) = serde_json::from_slice::<PullEvent>(&line) else {
                continue;
            };
            if let Some(message) = event.error {
                return Err(pull_error(message));
            }
            on_event(&event);
        }
    }
    Ok(())
}

pub(crate) async fn pull_cli(reference: &str) -> Result<(), SetupError> {
    run(&["pull", "--quiet", reference], CLI_PULL)
        .await
        .map(drop)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::{
        Parsed, PullEvent, PullProgress, label, layer_id, parse_manifest, repository, tail,
    };

    #[test]
    fn errors_name_only_the_subcommand() {
        assert_eq!(label(&["run", "-e", "SECRET=x"]), "podman run");
        assert_eq!(label(&[]), "podman ");
        let long: Vec<String> = (1..=20).map(|n| format!("line {n}")).collect();
        let kept = tail(long.join("\n").as_bytes());
        assert!(kept.starts_with("line 9\n"), "{kept}");
        assert!(kept.ends_with("line 20"), "{kept}");
    }

    #[test]
    fn image_manifests_give_layer_sizes() {
        let json = r#"{"schemaVersion":2,"config":{"size":5,"digest":"sha256:e43ea683fd34aa"},
          "layers":[{"size":29731993,"digest":"sha256:817807f3c64e0b90b6"},
                    {"size":466,"digest":"sha256:e68d240c2e26ee"}]}"#;
        assert_eq!(
            parse_manifest(json, "x86_64"),
            Parsed::Layers(HashMap::from([
                ("817807f3c64e".to_owned(), 29_731_993),
                ("e68d240c2e26".to_owned(), 466)
            ]))
        );
        assert_eq!(layer_id("sha256:0123456789abcdef"), "0123456789ab");
        assert_eq!(parse_manifest("nope", "x86_64"), Parsed::Unknown);
    }

    #[test]
    fn manifest_lists_point_at_this_machines_image() {
        let json = r#"{"manifests":[
          {"digest":"sha256:arm","platform":{"architecture":"arm64","os":"linux"}},
          {"digest":"sha256:amd","platform":{"architecture":"amd64","os":"linux"}},
          {"digest":"sha256:unk","platform":{"architecture":"unknown","os":"unknown"}}]}"#;
        assert_eq!(
            parse_manifest(json, "x86_64"),
            Parsed::Platform("sha256:amd".into())
        );
        assert_eq!(
            parse_manifest(json, "aarch64"),
            Parsed::Platform("sha256:arm".into())
        );
        assert_eq!(parse_manifest(json, "riscv64"), Parsed::Unknown);
    }

    #[test]
    fn repository_drops_only_the_tag() {
        assert_eq!(
            repository("docker.io/library/redis:alpine"),
            "docker.io/library/redis"
        );
        assert_eq!(
            repository("localhost:5000/omz/app"),
            "localhost:5000/omz/app"
        );
        assert_eq!(
            repository("quay.io/keycloak/keycloak"),
            "quay.io/keycloak/keycloak"
        );
    }

    fn event(line: &str) -> PullEvent {
        serde_json::from_str(line).unwrap()
    }

    #[test]
    fn progress_counts_bytes_of_known_layers() {
        let mut progress = PullProgress::new(HashMap::from([
            ("aaaaaaaaaaaa".to_owned(), 100),
            ("bbbbbbbbbbbb".to_owned(), 900),
        ]));
        assert_eq!(progress.total(), 1000);
        progress.apply(&event(
            r#"{"status":"Pulling fs layer","progressDetail":{},"id":"aaaaaaaaaaaa"}"#,
        ));
        assert_eq!(progress.fetched(), 0);
        progress.apply(&event(
            r#"{"status":"Downloading","progressDetail":{"current":450,"total":900},"id":"bbbbbbbbbbbb"}"#,
        ));
        assert_eq!(progress.fetched(), 450);
        progress.apply(&event(
            r#"{"status":"Downloading","progressDetail":{"current":300,"total":900},"id":"bbbbbbbbbbbb"}"#,
        ));
        assert_eq!(progress.fetched(), 450);
        progress.apply(&event(
            r#"{"status":"Download complete","progressDetail":{},"id":"aaaaaaaaaaaa"}"#,
        ));
        assert_eq!(progress.fetched(), 550);
        progress.apply(&event(
            r#"{"status":"Already exists","progressDetail":{},"id":"bbbbbbbbbbbb"}"#,
        ));
        assert_eq!(progress.fetched(), 1000);
        progress.apply(&event(
            r#"{"status":"Download complete","progressDetail":{},"id":"cccccccccccc"}"#,
        ));
        assert_eq!(progress.fetched(), 1000);
    }

    #[test]
    fn progress_learns_sizes_it_was_not_told() {
        let mut progress = PullProgress::default();
        progress.apply(&event(
            r#"{"status":"Downloading","progressDetail":{"current":5,"total":50},"id":"dddddddddddd"}"#,
        ));
        assert_eq!((progress.fetched(), progress.total()), (5, 50));
        progress.apply(&event(r#"{"status":"Pull complete","id":"dddddddddddd"}"#));
        assert_eq!(progress.fetched(), 50);
    }
}
