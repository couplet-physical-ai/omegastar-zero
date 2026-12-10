//! The supervisor.
//! An image runs as a rootful podman container on the host network.
//! A single binary runs as a systemd unit with a dynamic user.
//! Both restart on their own and start again at boot.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use ring::digest::{SHA256, digest};
use tokio::fs;
use tokio::process::Command;
use tokio::time::{Instant, sleep, timeout};
use tracing::info;

use crate::manifest::{MANIFEST_FILE, Manifest};

const SHORT: Duration = Duration::from_secs(60);
const PULL: Duration = Duration::from_secs(1800);
const DOWNLOAD: Duration = Duration::from_secs(900);
/// Where single binaries live: readable by the units' dynamic users, unlike the server's data directory.
const BINARIES: &str = "/usr/local/lib/omz-services";
const UNITS: &str = "/etc/systemd/system";

/// How a module runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind<'a> {
    Podman { image: &'a str },
    Systemd { binary: &'a str },
}

impl<'a> Kind<'a> {
    pub(crate) fn of(manifest: &'a Manifest) -> Option<Self> {
        match (&manifest.runtime.image, &manifest.runtime.binary) {
            (Some(image), None) => Some(Self::Podman { image }),
            (None, Some(binary)) => Some(Self::Systemd { binary }),
            (Some(_), Some(_)) | (None, None) => None,
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Podman { .. } => "podman",
            Self::Systemd { .. } => "systemd",
        }
    }
}

/// Whether `deploy` fetches the image or binary again when one is already there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Fetch {
    IfMissing,
    Always,
}

pub(crate) fn container(id: &str) -> String {
    format!("omz-svc-{id}")
}

pub(crate) fn unit(id: &str) -> String {
    format!("omz-svc-{id}.service")
}

/// `data_dir/services/<id>/env`.
pub(crate) fn env_path(data_dir: &Path, id: &str) -> PathBuf {
    data_dir.join("services").join(id).join("env")
}

fn binary_path(id: &str) -> PathBuf {
    Path::new(BINARIES).join(id).join(id)
}

/// `KEY=value` lines, as both podman's `--env-file` and systemd's `EnvironmentFile=` read them.
/// Values with a line break are left out, since neither format can hold one.
pub(crate) fn env_text(vars: &[(String, String)]) -> String {
    vars.iter()
        .filter(|(_, v)| !v.contains(['\n', '\r']))
        .flat_map(|(key, value)| [key.as_str(), "=", value.as_str(), "\n"])
        .collect()
}

pub(crate) fn run_args(id: &str, image: &str, env: &Path) -> Vec<String> {
    [
        "run",
        "-d",
        "--name",
        &container(id),
        "--restart",
        "always",
        "--network",
        "host",
        "--label",
        &format!("omegastar-zero.module={id}"),
        "--env-file",
        &env.to_string_lossy(),
        image,
    ]
    .map(str::to_owned)
    .to_vec()
}

pub(crate) fn unit_text(id: &str, name: &str, env: &Path) -> String {
    let binary = binary_path(id);
    format!(
        "[Unit]\n\
         Description=Omegastar Zero service module {name} ({id})\n\
         After=network-online.target omegastar-zero.service\n\
         Wants=network-online.target\n\
         \n\
         [Service]\n\
         EnvironmentFile={}\n\
         Environment=HOME=/var/lib/omz-svc-{id}\n\
         ExecStart={}\n\
         DynamicUser=yes\n\
         StateDirectory=omz-svc-{id}\n\
         WorkingDirectory=/var/lib/omz-svc-{id}\n\
         Restart=always\n\
         RestartSec=2\n\
         \n\
         [Install]\n\
         WantedBy=multi-user.target\n",
        env.display(),
        binary.display(),
    )
}

/// The last lines of a command's output, which may name what went wrong.
fn tail(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let lines: Vec<&str> = text.trim().lines().collect();
    lines
        .iter()
        .skip(lines.len().saturating_sub(10))
        .copied()
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn runtime_error(message: String) -> Error {
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "service_runtime_failed",
        message,
        hint: "Check that podman (images) or systemd (binaries) works on the server, then retry.",
    }
}

/// Runs `program args`, answering its standard output or failing with its last lines.
#[cfg_attr(test, mutants::skip)]
async fn command(program: &str, args: &[&str], limit: Duration) -> Result<String> {
    let label = format!("{program} {}", args.first().copied().unwrap_or_default());
    let run = Command::new(program).args(args).kill_on_drop(true).output();
    let out = timeout(limit, run)
        .await
        .map_err(|elapsed| runtime_error(format!("{label}: {elapsed} after {}s", limit.as_secs())))?
        .map_err(|error| runtime_error(format!("cannot run {label}: {error}")))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
    } else {
        Err(runtime_error(format!(
            "{label} failed: {}",
            tail(&[out.stderr, out.stdout].concat())
        )))
    }
}

#[cfg_attr(test, mutants::skip)]
async fn write_private(path: &Path, text: &str) -> Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)
            .await
            .map_err(|e| runtime_error(format!("cannot create {}: {e}", dir.display())))?;
    }
    fs::write(path, text)
        .await
        .map_err(|e| runtime_error(format!("cannot write {}: {e}", path.display())))?;
    fs::set_permissions(path, PermissionsExt::from_mode(0o600))
        .await
        .map_err(|e| runtime_error(format!("cannot protect {}: {e}", path.display())))
}

/// Writes the environment file, fetches the image or binary and (re)starts the service.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn deploy(
    state: &AppState,
    manifest: &Manifest,
    vars: &[(String, String)],
    fetch: Fetch,
) -> Result<()> {
    let id = &manifest.id;
    let env = env_path(&state.config().data_dir, id);
    write_private(&env, &env_text(vars)).await?;
    match Kind::of(manifest) {
        Some(Kind::Podman { image }) => run_container(id, image, &env, fetch).await?,
        Some(Kind::Systemd { binary }) => {
            install_binary(state, id, binary, manifest.runtime.sha256.as_deref()).await?;
            run_unit(id, &manifest.name, &env).await?;
        }
        None => return Err(runtime_error("the manifest names no runtime".into())),
    }
    info!(module = %id, "service deployed");
    Ok(())
}

#[cfg_attr(test, mutants::skip)]
async fn run_container(id: &str, image: &str, env: &Path, fetch: Fetch) -> Result<()> {
    pull(image, fetch).await?;
    command("podman", &["rm", "-f", "--ignore", &container(id)], SHORT).await?;
    let args = run_args(id, image, env);
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    command("podman", &args, SHORT).await.map(drop)
}

#[cfg_attr(test, mutants::skip)]
async fn run_unit(id: &str, name: &str, env: &Path) -> Result<()> {
    let unit_path = Path::new(UNITS).join(unit(id));
    write_private(&unit_path, &unit_text(id, name, env)).await?;
    command("systemctl", &["daemon-reload"], SHORT).await?;
    command("systemctl", &["enable", &unit(id)], SHORT).await?;
    command("systemctl", &["restart", &unit(id)], SHORT)
        .await
        .map(drop)
}

#[cfg_attr(test, mutants::skip)]
async fn pull(image: &str, fetch: Fetch) -> Result<()> {
    let present = Command::new("podman")
        .args(["image", "exists", image])
        .status()
        .await
        .is_ok_and(|status| status.success());
    let local = image.starts_with("localhost/");
    if !present || (fetch == Fetch::Always && !local) {
        command("podman", &["pull", "-q", image], PULL).await?;
    }
    Ok(())
}

#[cfg_attr(test, mutants::skip)]
async fn install_binary(
    state: &AppState,
    id: &str,
    source: &str,
    sha256: Option<&str>,
) -> Result<()> {
    let bytes = if source.starts_with("https://") || source.starts_with("http://") {
        let response = state
            .http()
            .get(source)
            .timeout(DOWNLOAD)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|e| runtime_error(format!("cannot download {source}: {e}")))?;
        response
            .bytes()
            .await
            .map_err(|e| runtime_error(format!("cannot download {source}: {e}")))?
            .to_vec()
    } else {
        let path = source.strip_prefix("file://").unwrap_or(source);
        fs::read(path)
            .await
            .map_err(|e| runtime_error(format!("cannot read {path}: {e}")))?
    };
    if let Some(expected) = sha256 {
        let actual = hex::encode(digest(&SHA256, &bytes));
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(runtime_error(format!(
                "the binary's SHA-256 is {actual}, not {expected}"
            )));
        }
    }
    let target = binary_path(id);
    let dir = target.parent().unwrap_or(Path::new(BINARIES));
    fs::create_dir_all(dir)
        .await
        .map_err(|e| runtime_error(format!("cannot create {}: {e}", dir.display())))?;
    let partial = target.with_extension("partial");
    fs::write(&partial, &bytes)
        .await
        .map_err(|e| runtime_error(format!("cannot write {}: {e}", partial.display())))?;
    fs::set_permissions(&partial, PermissionsExt::from_mode(0o755))
        .await
        .map_err(|e| runtime_error(format!("cannot mark {} executable: {e}", partial.display())))?;
    fs::rename(&partial, &target)
        .await
        .map_err(|e| runtime_error(format!("cannot move {} in place: {e}", target.display())))
}

/// Starts a stopped service again.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn start(manifest: &Manifest) -> Result<()> {
    let id = &manifest.id;
    match Kind::of(manifest) {
        Some(Kind::Podman { .. }) => command("podman", &["start", &container(id)], SHORT).await,
        Some(Kind::Systemd { .. }) => {
            command("systemctl", &["enable", "--now", &unit(id)], SHORT).await
        }
        None => Ok(String::new()),
    }
    .map(drop)
}

/// Stops the service; it stays stopped across reboots until [`start`].
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn stop(manifest: &Manifest) -> Result<()> {
    let id = &manifest.id;
    match Kind::of(manifest) {
        Some(Kind::Podman { .. }) => {
            command("podman", &["stop", "--ignore", &container(id)], SHORT).await
        }
        Some(Kind::Systemd { .. }) => {
            command("systemctl", &["disable", "--now", &unit(id)], SHORT).await
        }
        None => Ok(String::new()),
    }
    .map(drop)
}

/// Stops the service and deletes its container or unit, binary and environment file.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn remove(state: &AppState, manifest: &Manifest) -> Result<()> {
    let id = &manifest.id;
    match Kind::of(manifest) {
        Some(Kind::Podman { .. }) => {
            command("podman", &["rm", "-f", "--ignore", &container(id)], SHORT).await?;
        }
        Some(Kind::Systemd { .. }) => {
            let unit_path = Path::new(UNITS).join(unit(id));
            if fs::try_exists(&unit_path).await.unwrap_or_default() {
                command("systemctl", &["disable", "--now", &unit(id)], SHORT).await?;
                fs::remove_file(&unit_path).await.map_err(|e| {
                    runtime_error(format!("cannot delete {}: {e}", unit_path.display()))
                })?;
                command("systemctl", &["daemon-reload"], SHORT).await?;
            }
            let dir = Path::new(BINARIES).join(id);
            if fs::try_exists(&dir).await.unwrap_or_default() {
                fs::remove_dir_all(&dir)
                    .await
                    .map_err(|e| runtime_error(format!("cannot delete {}: {e}", dir.display())))?;
            }
        }
        None => {}
    }
    let env = env_path(&state.config().data_dir, id);
    if let Some(dir) = env.parent()
        && fs::try_exists(dir).await.unwrap_or_default()
    {
        fs::remove_dir_all(dir)
            .await
            .map_err(|e| runtime_error(format!("cannot delete {}: {e}", dir.display())))?;
    }
    Ok(())
}

/// The last `lines` lines the service wrote.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn logs(manifest: &Manifest, lines: u32) -> Result<String> {
    let id = &manifest.id;
    let lines = lines.to_string();
    match Kind::of(manifest) {
        Some(Kind::Podman { .. }) => {
            let out = Command::new("podman")
                .args(["logs", "--tail", &lines, &container(id)])
                .kill_on_drop(true)
                .output();
            let out = timeout(SHORT, out)
                .await
                .map_err(|elapsed| runtime_error(format!("podman logs: {elapsed}")))?
                .map_err(|e| runtime_error(format!("cannot run podman logs: {e}")))?;
            Ok([out.stdout, out.stderr]
                .iter()
                .map(|b| String::from_utf8_lossy(b).into_owned())
                .collect::<String>())
        }
        Some(Kind::Systemd { .. }) => {
            command(
                "journalctl",
                &["-u", &unit(id), "-n", &lines, "--no-pager", "-o", "cat"],
                SHORT,
            )
            .await
        }
        None => Ok(String::new()),
    }
}

/// `/omz-module.json` from inside `image`, pulled first when it is not there.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn image_manifest(state: &AppState, image: &str) -> Result<Vec<u8>> {
    pull(image, Fetch::IfMissing).await?;
    let name = format!("omz-manifest-{}", uuid::Uuid::now_v7().simple());
    command("podman", &["create", "--name", &name, image], SHORT).await?;
    let dir = state.config().data_dir.join("services").join(".manifests");
    let target = dir.join(&name);
    let copied = async {
        fs::create_dir_all(&dir)
            .await
            .map_err(|e| runtime_error(format!("cannot create {}: {e}", dir.display())))?;
        let from = format!("{name}:/{MANIFEST_FILE}");
        command("podman", &["cp", &from, &target.to_string_lossy()], SHORT).await?;
        fs::read(&target)
            .await
            .map_err(|e| runtime_error(format!("the image has no /{MANIFEST_FILE}: {e}")))
    }
    .await;
    command("podman", &["rm", "-f", &name], SHORT).await?;
    if fs::try_exists(&target).await.unwrap_or_default() {
        fs::remove_file(&target)
            .await
            .map_err(|e| runtime_error(format!("cannot delete {}: {e}", target.display())))?;
    }
    copied
}

/// Polls `http://127.0.0.1:<port><path>` until it answers 2xx, for at most `limit`.
pub(crate) async fn wait_healthy(
    state: &AppState,
    port: u16,
    path: &str,
    limit: Duration,
) -> Result<()> {
    let url = format!("http://127.0.0.1:{port}{path}");
    let started = Instant::now();
    loop {
        let last = match healthy(state, &url).await {
            Ok(()) => return Ok(()),
            Err(reason) => reason,
        };
        if started.elapsed() >= limit {
            return Err(Error::Domain {
                status: StatusCode::GATEWAY_TIMEOUT,
                code: "service_unhealthy",
                message: format!(
                    "the service did not answer {path} with 2xx within {}s: {last}",
                    limit.as_secs()
                ),
                hint: "Read its logs with services.logs; it must listen on 127.0.0.1:$PORT.",
            });
        }
        sleep(Duration::from_millis(500)).await;
    }
}

/// `Ok` when `url` answers 2xx within five seconds, else why not.
pub(crate) async fn healthy(state: &AppState, url: &str) -> Result<(), String> {
    match state
        .http()
        .get(url)
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        Ok(response) if response.status().is_success() => Ok(()),
        Ok(response) => Err(format!("HTTP {}", response.status())),
        Err(error) => Err(error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::{env_path, env_text, run_args, tail, unit, unit_text};

    #[test]
    fn each_module_has_its_unit_and_env_file() {
        assert_eq!(unit("hello"), "omz-svc-hello.service");
        assert_eq!(
            env_path(Path::new("/var/lib/omz"), "hello"),
            Path::new("/var/lib/omz/services/hello/env")
        );
    }

    #[test]
    fn errors_keep_the_last_ten_lines_of_output() {
        let output = (1..=12)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        let kept = tail(output.as_bytes());
        assert!(kept.starts_with("line 3"), "{kept}");
        assert!(kept.ends_with("line 12"), "{kept}");
    }

    #[test]
    fn env_files_hold_one_variable_per_line_and_skip_line_breaks() {
        let vars = [
            ("PORT".to_owned(), "17500".to_owned()),
            ("BAD".to_owned(), "a\nb".to_owned()),
            ("OMZ_URL".to_owned(), "http://127.0.0.1:7480".to_owned()),
        ];
        assert_eq!(
            env_text(&vars),
            "PORT=17500\nOMZ_URL=http://127.0.0.1:7480\n"
        );
    }

    #[test]
    fn containers_run_on_the_host_network_and_restart() {
        let args = run_args("hello", "localhost/hello:1", Path::new("/var/lib/x/env"));
        assert_eq!(
            args.join(" "),
            "run -d --name omz-svc-hello --restart always --network host \
             --label omegastar-zero.module=hello --env-file /var/lib/x/env localhost/hello:1"
        );
    }

    #[test]
    fn units_run_the_binary_as_a_dynamic_user() {
        let text = unit_text("hello", "Hello", Path::new("/var/lib/x/env"));
        for line in [
            "Description=Omegastar Zero service module Hello (hello)",
            "EnvironmentFile=/var/lib/x/env",
            "ExecStart=/usr/local/lib/omz-services/hello/hello",
            "DynamicUser=yes",
            "StateDirectory=omz-svc-hello",
            "Restart=always",
            "WantedBy=multi-user.target",
        ] {
            assert!(text.lines().any(|l| l == line), "{line}\n{text}");
        }
    }
}
