//! Rootful podman: the command line for containers, the API socket for pulls with byte progress.

use std::collections::HashMap;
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
#[cfg_attr(test, mutants::skip)]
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
#[cfg_attr(test, mutants::skip)]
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
#[cfg_attr(test, mutants::skip)]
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

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn running(container: &str) -> bool {
    run(
        &["inspect", "--format", "{{.State.Running}}", container],
        SHORT,
    )
    .await
    .is_ok_and(|state| state == "true")
}

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn logs(container: &str) -> String {
    match output(&["logs", "--tail", "15", container], SHORT).await {
        Ok(out) => tail(&[out.stdout, out.stderr].concat()),
        Err(error) => error.chain(),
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

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn pull_cli(reference: &str) -> Result<(), SetupError> {
    run(&["pull", "--quiet", reference], CLI_PULL)
        .await
        .map(drop)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::{PullEvent, PullProgress, label, tail};

    #[test]
    fn errors_name_only_the_subcommand() {
        assert_eq!(label(&["run", "-e", "SECRET=x"]), "podman run");
        assert_eq!(label(&[]), "podman ");
        let long: Vec<String> = (1..=20).map(|n| format!("line {n}")).collect();
        let kept = tail(long.join("\n").as_bytes());
        assert!(kept.starts_with("line 9\n"), "{kept}");
        assert!(kept.ends_with("line 20"), "{kept}");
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
