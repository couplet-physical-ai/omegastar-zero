//! The supervisor.
//! On podman, an image runs as a rootful podman container on the host network.
//! On K3s, it runs as a Deployment in the server's namespace, through `omz-runtime`.
//! A single binary runs as a systemd unit with a dynamic user, on either runtime.
//! All of them restart on their own and start again at boot.

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{PoisonError, RwLock};
use std::time::Duration;

use axum::http::StatusCode;
use omz_core::config::{RuntimeKind, Secret};
use omz_core::{AppState, Error, Result};
use omz_runtime::{
    Backend, Container, HostAlias, Policy, Port, Probe, Runtime, RuntimeError, ServiceSpec, Target,
};
use ring::digest::{SHA256, digest};
use tokio::fs;
use tokio::process::Command;
use tokio::time::{Instant, sleep, timeout};
use tracing::{info, warn};

use crate::manifest::{MANIFEST_FILE, Manifest};

const SHORT: Duration = Duration::from_secs(60);
const PULL: Duration = Duration::from_secs(1800);
const DOWNLOAD: Duration = Duration::from_secs(900);
/// Where single binaries live: readable by the units' dynamic users, unlike the server's data directory.
const BINARIES: &str = "/usr/local/lib/omz-services";
const UNITS: &str = "/etc/systemd/system";
/// The name a K3s module pod resolves to the daemon's address, as podman containers do.
pub(crate) const DAEMON_HOST: &str = "host.containers.internal";
/// The container's name inside a module's K3s Deployment.
const K3S_CONTAINER: &str = "module";

/// How a module runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind<'a> {
    Podman { image: &'a str },
    K3s { image: &'a str },
    Systemd { binary: &'a str },
}

impl<'a> Kind<'a> {
    /// An image runs on the server's container runtime; a binary always runs as a systemd unit.
    pub(crate) fn of(manifest: &'a Manifest, runtime: RuntimeKind) -> Option<Self> {
        match (&manifest.runtime.image, &manifest.runtime.binary, runtime) {
            (Some(image), None, RuntimeKind::Podman) => Some(Self::Podman { image }),
            (Some(image), None, RuntimeKind::K3s) => Some(Self::K3s { image }),
            (None, Some(binary), _) => Some(Self::Systemd { binary }),
            (Some(_), Some(_), _) | (None, None, _) => None,
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Podman { .. } => "podman",
            Self::K3s { .. } => "k3s",
            Self::Systemd { .. } => "systemd",
        }
    }
}

/// Where each module on K3s answers, as its Service said; looked up again after a restart.
static ADDRESSES: RwLock<BTreeMap<String, SocketAddr>> = RwLock::new(BTreeMap::new());

/// The Deployment, Service and Secret name of module `id` on K3s: `omz-svc-<id>`, with `-` for `_`.
pub(crate) fn k3s_name(id: &str) -> String {
    format!("omz-svc-{}", id.replace('_', "-"))
}

/// A module on K3s: what its spec needs besides its variables.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct K3sModule<'a> {
    pub(crate) id: &'a str,
    pub(crate) image: &'a str,
    pub(crate) port: u16,
    /// The path that answers 2xx once the module is up.
    pub(crate) health: &'a str,
}

impl<'a> K3sModule<'a> {
    fn of(manifest: &'a Manifest, image: &'a str, port: u16) -> Self {
        Self {
            id: &manifest.id,
            image,
            port,
            health: &manifest.runtime.health,
        }
    }
}

/// The module's service: one container with every variable in the service's Secret, ready when its health
/// path answers. `daemon` is the daemon's address, which the pod reaches as [`DAEMON_HOST`].
pub(crate) fn k3s_spec(
    module: &K3sModule<'_>,
    vars: &[(String, String)],
    daemon: Option<IpAddr>,
) -> ServiceSpec {
    let mut container = Container::new(K3S_CONTAINER, module.image);
    container.secret_env = vars
        .iter()
        .map(|(key, value)| (key.clone(), Secret::new(value)))
        .collect();
    container.readiness = Some(Probe::Http {
        port: module.port,
        path: module.health.to_owned(),
    });
    ServiceSpec {
        name: k3s_name(module.id),
        hostname: None,
        host_network: false,
        containers: vec![container],
        ports: vec![Port {
            name: "http".to_owned(),
            port: module.port,
            host_port: None,
        }],
        volumes: Vec::new(),
        host_aliases: daemon
            .map(|ip| HostAlias {
                ip,
                hostnames: vec![DAEMON_HOST.to_owned()],
            })
            .into_iter()
            .collect(),
    }
}

/// The K3s service without its variables: enough to stop it, remove it, read its logs or find its address.
fn k3s_shape(manifest: &Manifest, image: &str, port: u16) -> ServiceSpec {
    k3s_spec(&K3sModule::of(manifest, image, port), &[], None)
}

fn k3s_error(error: &RuntimeError) -> Error {
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "service_runtime_failed",
        message: error.chain(),
        hint: "Check that k3s kubectl reaches the namespace in [runtime], then retry.",
    }
}

/// Where the server reaches the module: `127.0.0.1:<port>`, or on K3s the address of its Service.
pub(crate) async fn address(
    state: &AppState,
    manifest: &Manifest,
    port: u16,
) -> Result<SocketAddr> {
    let Some(Kind::K3s { image }) = Kind::of(manifest, state.config().runtime.kind) else {
        return Ok(SocketAddr::from((Ipv4Addr::LOCALHOST, port)));
    };
    match remembered(&manifest.id) {
        Some(addr) => Ok(addr),
        None => look_up(state, &k3s_shape(manifest, image, port), &manifest.id).await,
    }
}

/// Asks the runtime where the module's `http` port answers and remembers it.
#[cfg_attr(test, mutants::skip)]
async fn look_up(state: &AppState, spec: &ServiceSpec, id: &str) -> Result<SocketAddr> {
    let endpoints = Runtime::from_config(state.config())
        .endpoints(spec)
        .await
        .map_err(|error| k3s_error(&error))?;
    let addr = http_addr(&endpoints)
        .ok_or_else(|| runtime_error(format!("the runtime gave {id} no address")))?;
    remember(id, addr);
    Ok(addr)
}

fn remembered(id: &str) -> Option<SocketAddr> {
    ADDRESSES
        .read()
        .unwrap_or_else(PoisonError::into_inner)
        .get(id)
        .copied()
}

fn remember(id: &str, addr: SocketAddr) {
    ADDRESSES
        .write()
        .unwrap_or_else(PoisonError::into_inner)
        .insert(id.to_owned(), addr);
}

/// The address of the port named `http`.
fn http_addr(endpoints: &[omz_runtime::Endpoint]) -> Option<SocketAddr> {
    endpoints
        .iter()
        .find(|endpoint| endpoint.name == "http")
        .map(|endpoint| endpoint.addr)
}

fn forget(id: &str) {
    ADDRESSES
        .write()
        .unwrap_or_else(PoisonError::into_inner)
        .remove(id);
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
/// On K3s the variables go to the service's Secret instead, and the Deployment is replaced.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn deploy(
    state: &AppState,
    manifest: &Manifest,
    port: u16,
    vars: &[(String, String)],
    fetch: Fetch,
) -> Result<()> {
    match Kind::of(manifest, state.config().runtime.kind) {
        Some(Kind::K3s { image }) => {
            run_k3s(state, &K3sModule::of(manifest, image, port), vars, fetch).await?;
        }
        kind => deploy_on_host(state, manifest, kind, vars, fetch).await?,
    }
    info!(module = %manifest.id, "service deployed");
    Ok(())
}

/// Writes the environment file, then runs the podman container or the systemd unit.
#[cfg_attr(test, mutants::skip)]
async fn deploy_on_host(
    state: &AppState,
    manifest: &Manifest,
    kind: Option<Kind<'_>>,
    vars: &[(String, String)],
    fetch: Fetch,
) -> Result<()> {
    let id = &manifest.id;
    let env = env_path(&state.config().data_dir, id);
    write_private(&env, &env_text(vars)).await?;
    match kind {
        Some(Kind::Podman { image }) => run_container(id, image, &env, fetch).await,
        Some(Kind::Systemd { binary }) => {
            install_binary(state, id, binary, manifest.runtime.sha256.as_deref()).await?;
            run_unit(id, &manifest.name, &env).await
        }
        Some(Kind::K3s { .. }) | None => Err(runtime_error("the manifest names no runtime".into())),
    }
}

/// Applies the module's Deployment, Service and Secret, then records where the Service answers.
/// An update replaces the pod even when nothing changed, so it starts from the image again.
#[cfg_attr(test, mutants::skip)]
async fn run_k3s(
    state: &AppState,
    module: &K3sModule<'_>,
    vars: &[(String, String)],
    fetch: Fetch,
) -> Result<()> {
    let daemon = state.config().runtime.daemon_address.ok_or_else(|| Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "no_daemon_address",
        message: "a module on K3s reaches the server at the daemon's address, which is not known".into(),
        hint: "Set [runtime] daemon_address in server.toml to an address the pods reach, then restart.",
    })?;
    let spec = k3s_spec(module, vars, Some(daemon));
    let runtime = Runtime::from_config(state.config());
    runtime
        .ensure_image(module.image)
        .await
        .map_err(|error| k3s_error(&error))?;
    let policy = match fetch {
        Fetch::IfMissing => Policy::IfStopped,
        Fetch::Always => Policy::Always,
    };
    runtime
        .ensure(&spec, policy)
        .await
        .map_err(|error| k3s_error(&error))?;
    forget(module.id);
    look_up(state, &spec, module.id).await.map(drop)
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

/// Starts a stopped service again. A module on K3s starts through [`deploy`] instead, which has its variables.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn start(state: &AppState, manifest: &Manifest) -> Result<()> {
    let id = &manifest.id;
    match Kind::of(manifest, state.config().runtime.kind) {
        Some(Kind::Podman { .. }) => command("podman", &["start", &container(id)], SHORT).await,
        Some(Kind::Systemd { .. }) => {
            command("systemctl", &["enable", "--now", &unit(id)], SHORT).await
        }
        Some(Kind::K3s { .. }) | None => Ok(String::new()),
    }
    .map(drop)
}

/// Stops the service; it stays stopped across reboots until [`start`].
/// On K3s its Deployment is scaled to zero.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn stop(state: &AppState, manifest: &Manifest, port: u16) -> Result<()> {
    let id = &manifest.id;
    match Kind::of(manifest, state.config().runtime.kind) {
        Some(Kind::Podman { .. }) => {
            command("podman", &["stop", "--ignore", &container(id)], SHORT).await
        }
        Some(Kind::K3s { image }) => Runtime::from_config(state.config())
            .stop(&k3s_shape(manifest, image, port))
            .await
            .map(|()| String::new())
            .map_err(|error| k3s_error(&error)),
        Some(Kind::Systemd { .. }) => {
            command("systemctl", &["disable", "--now", &unit(id)], SHORT).await
        }
        None => Ok(String::new()),
    }
    .map(drop)
}

/// Stops the service and deletes its container or unit, binary and environment file.
/// On K3s it deletes the Deployment, Service and Secret.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn remove(state: &AppState, manifest: &Manifest, port: u16) -> Result<()> {
    let id = &manifest.id;
    match Kind::of(manifest, state.config().runtime.kind) {
        Some(Kind::Podman { .. }) => {
            command("podman", &["rm", "-f", "--ignore", &container(id)], SHORT).await?;
        }
        Some(Kind::K3s { image }) => {
            Runtime::from_config(state.config())
                .remove(&k3s_shape(manifest, image, port))
                .await
                .map_err(|error| k3s_error(&error))?;
            forget(id);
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
pub(crate) async fn logs(state: &AppState, manifest: &Manifest, lines: u32) -> Result<String> {
    let id = &manifest.id;
    let kind = Kind::of(manifest, state.config().runtime.kind);
    if let Some(Kind::K3s { .. }) = kind {
        let service = k3s_name(id);
        let target = Target {
            service: &service,
            container: K3S_CONTAINER,
        };
        return Ok(Runtime::from_config(state.config())
            .logs(target, lines)
            .await);
    }
    let lines = lines.to_string();
    match kind {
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
        Some(Kind::K3s { .. }) | None => Ok(String::new()),
    }
}

/// `/omz-module.json` from inside `image`, pulled first when it is not there.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn image_manifest(state: &AppState, image: &str) -> Result<Vec<u8>> {
    if state.config().runtime.kind == RuntimeKind::K3s {
        return k3s_image_manifest(state, image).await;
    }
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

/// `/omz-module.json` from inside `image` on a K3s node: the node pulls the image, `k3s ctr` mounts it
/// read-only and unmounts it again.
#[cfg_attr(test, mutants::skip)]
async fn k3s_image_manifest(state: &AppState, image: &str) -> Result<Vec<u8>> {
    let config = state.config();
    Runtime::from_config(config)
        .ensure_image(image)
        .await
        .map_err(|error| k3s_error(&error))?;
    let program = config
        .runtime
        .k3s
        .clone()
        .unwrap_or_else(|| PathBuf::from("k3s"));
    let program = program.to_string_lossy();
    let dir = config
        .data_dir
        .join("services")
        .join(".manifests")
        .join(format!("omz-manifest-{}", uuid::Uuid::now_v7().simple()));
    fs::create_dir_all(&dir)
        .await
        .map_err(|e| runtime_error(format!("cannot create {}: {e}", dir.display())))?;
    let target = dir.to_string_lossy();
    let read = read_mounted(&program, image, &dir).await;
    let unmounted = command(&program, &ctr_unmount(&target), SHORT).await;
    if let Err(error) = fs::remove_dir(&dir).await {
        warn!(%error, dir = %dir.display(), "cannot delete the manifest mount point");
    }
    let manifest = read?;
    unmounted.map(|_| manifest)
}

#[cfg_attr(test, mutants::skip)]
async fn read_mounted(program: &str, image: &str, dir: &Path) -> Result<Vec<u8>> {
    command(program, &ctr_mount(image, &dir.to_string_lossy()), PULL).await?;
    fs::read(dir.join(MANIFEST_FILE))
        .await
        .map_err(|e| runtime_error(format!("the image has no /{MANIFEST_FILE}: {e}")))
}

/// `k3s ctr` in the namespace where K3s keeps its images, mounting `image` read-only at `target`.
fn ctr_mount<'a>(image: &'a str, target: &'a str) -> [&'a str; 7] {
    [
        "ctr",
        "--namespace",
        "k8s.io",
        "images",
        "mount",
        image,
        target,
    ]
}

/// Unmounts `target` and removes the snapshot [`ctr_mount`] made.
fn ctr_unmount(target: &str) -> [&str; 7] {
    [
        "ctr",
        "--namespace",
        "k8s.io",
        "images",
        "unmount",
        "--rm",
        target,
    ]
}

/// Polls `http://<addr><path>` until it answers 2xx, for at most `limit`.
pub(crate) async fn wait_healthy(
    state: &AppState,
    addr: SocketAddr,
    path: &str,
    limit: Duration,
) -> Result<()> {
    let url = format!("http://{addr}{path}");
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
                hint: "Read its logs with services.logs; it must listen on $HOST:$PORT.",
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
    use std::net::SocketAddr;
    use std::path::Path;

    use omz_core::config::RuntimeKind;
    use omz_runtime::{Endpoint, Probe};
    use serde_json::json;

    use super::{
        DAEMON_HOST, K3sModule, Kind, ctr_mount, ctr_unmount, env_path, env_text, forget,
        http_addr, k3s_name, k3s_spec, remember, remembered, run_args, tail, unit, unit_text,
    };
    use crate::manifest::Manifest;

    fn manifest(runtime: &serde_json::Value) -> Manifest {
        Manifest::parse(
            json!({"id": "open_procure", "name": "P", "version": "1", "runtime": runtime})
                .to_string()
                .as_bytes(),
        )
        .unwrap()
    }

    #[test]
    fn images_run_on_the_configured_runtime_and_binaries_as_units() {
        let image = manifest(&json!({"image": "localhost/p:1"}));
        assert_eq!(
            Kind::of(&image, RuntimeKind::Podman),
            Some(Kind::Podman {
                image: "localhost/p:1"
            })
        );
        let on_k3s = Kind::of(&image, RuntimeKind::K3s).unwrap();
        assert_eq!(
            on_k3s,
            Kind::K3s {
                image: "localhost/p:1"
            }
        );
        assert_eq!(on_k3s.name(), "k3s");
        let binary = manifest(&json!({"binary": "https://example.com/p"}));
        for runtime in [RuntimeKind::Podman, RuntimeKind::K3s] {
            let kind = Kind::of(&binary, runtime).unwrap();
            assert_eq!(kind.name(), "systemd");
        }
        assert_eq!(
            Kind::of(&image, RuntimeKind::Podman).unwrap().name(),
            "podman"
        );
    }

    const PROCURE: K3sModule<'static> = K3sModule {
        id: "open_procure",
        image: "registry.example/p:1",
        port: 17500,
        health: "/health",
    };

    #[test]
    fn a_k3s_module_keeps_its_variables_secret() {
        let vars = [
            ("PORT".to_owned(), "17500".to_owned()),
            ("OMZ_MODULE_TOKEN".to_owned(), "omz_secret".to_owned()),
        ];
        let spec = k3s_spec(&PROCURE, &vars, None);
        assert_eq!(spec.name, "omz-svc-open-procure");
        assert_eq!(k3s_name("hello"), "omz-svc-hello");
        assert!(!spec.host_network);
        let container = &spec.containers[0];
        assert_eq!(
            (container.name.as_str(), container.image.as_str()),
            ("module", "registry.example/p:1")
        );
        assert_eq!(container.env, Vec::<(String, String)>::new());
        let secret: Vec<(&str, &str)> = container
            .secret_env
            .iter()
            .map(|(key, value)| (key.as_str(), value.expose()))
            .collect();
        assert_eq!(
            secret,
            [("PORT", "17500"), ("OMZ_MODULE_TOKEN", "omz_secret")]
        );
        let shape = k3s_spec(&PROCURE, &[], None);
        assert_eq!(shape.containers[0].secret_env.len(), 0);
    }

    #[test]
    fn a_k3s_module_is_ready_on_its_port_and_reaches_the_daemon_by_name() {
        let daemon = "192.0.2.5".parse().unwrap();
        let spec = k3s_spec(&PROCURE, &[], Some(daemon));
        assert_eq!(
            spec.containers[0].readiness,
            Some(Probe::Http {
                port: 17500,
                path: "/health".to_owned()
            })
        );
        let ports: Vec<(&str, u16)> = spec
            .ports
            .iter()
            .map(|p| (p.name.as_str(), p.port))
            .collect();
        assert_eq!(ports, [("http", 17500)]);
        let aliases: Vec<_> = spec
            .host_aliases
            .iter()
            .map(|a| (a.ip, a.hostnames.clone()))
            .collect();
        assert_eq!(aliases, [(daemon, vec![DAEMON_HOST.to_owned()])]);
        assert_eq!(k3s_spec(&PROCURE, &[], None).host_aliases.len(), 0);
    }

    #[test]
    fn images_on_k3s_are_read_through_a_read_only_mount_that_is_removed() {
        assert_eq!(
            ctr_mount("x/p:1", "/m").join(" "),
            "ctr --namespace k8s.io images mount x/p:1 /m"
        );
        assert_eq!(
            ctr_unmount("/m").join(" "),
            "ctr --namespace k8s.io images unmount --rm /m"
        );
    }

    #[test]
    fn the_http_port_is_where_a_module_answers_and_is_remembered_until_forgotten() {
        let addr: SocketAddr = "10.43.0.9:17500".parse().unwrap();
        let other = Endpoint {
            name: "metrics".to_owned(),
            addr: "10.43.0.9:9000".parse().unwrap(),
        };
        let http = Endpoint {
            name: "http".to_owned(),
            addr,
        };
        assert_eq!(http_addr(&[other.clone(), http]), Some(addr));
        assert_eq!(http_addr(&[other]), None);
        remember("remembered_one", addr);
        assert_eq!(remembered("remembered_one"), Some(addr));
        assert_eq!(remembered("remembered_two"), None);
        forget("remembered_one");
        assert_eq!(remembered("remembered_one"), None);
    }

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
