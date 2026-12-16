//! Rootful podman on this machine: a lone container per one-container service, a pod otherwise.
//! Secret environment goes through a 0600 env file that is removed once the container exists.

use std::future::{Future, ready};
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::fs;
use tokio::io::AsyncWriteExt;
use tracing::info;

use crate::command::{Output, args, log_text, output, run, tail};
use crate::spec::{Container, Port, ServiceSpec, Target};
use crate::{Applied, Backend, Endpoint, Health, ImageState, Policy, RuntimeError, SPEC_LABEL};

const SHORT: Duration = Duration::from_secs(120);
const PULL: Duration = Duration::from_secs(3600);
const LOOPBACK: [u8; 4] = [127, 0, 0, 1];

/// The podman backend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Podman {
    program: PathBuf,
    env_dir: PathBuf,
}

impl Podman {
    /// Podman from the `PATH`, writing env files under `env_dir`.
    pub fn new(env_dir: &Path) -> Self {
        Self::with_program(Path::new("podman"), env_dir)
    }

    /// A given `podman` executable, for tests.
    pub fn with_program(program: &Path, env_dir: &Path) -> Self {
        Self {
            program: program.to_owned(),
            env_dir: env_dir.to_owned(),
        }
    }

    /// The podman name of a container: `omz-<short name>`.
    pub fn container_name(short: &str) -> String {
        format!("omz-{short}")
    }

    async fn run(&self, args: &[String]) -> Result<String, RuntimeError> {
        run(&self.program, args, None, SHORT).await
    }

    async fn output(
        &self,
        args: &[String],
        input: Option<&[u8]>,
        limit: Duration,
    ) -> Result<Output, RuntimeError> {
        output(&self.program, args, input, limit).await
    }

    /// `podman <kind> exists <name>`: exit 0 means yes, 1 means no.
    #[cfg_attr(test, mutants::skip)]
    async fn exists(&self, kind: &str, name: &str) -> Result<bool, RuntimeError> {
        let command = args([kind, "exists", name]);
        let out = self.output(&command, None, SHORT).await?;
        match out.code {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            Some(_) | None => Err(RuntimeError::Failed {
                command: format!("podman {kind} exists"),
                output: tail(&out.stderr),
            }),
        }
    }

    #[cfg_attr(test, mutants::skip)]
    async fn running(&self, name: &str) -> bool {
        self.run(&args(["inspect", "--format", "{{.State.Running}}", name]))
            .await
            .is_ok_and(|state| state == "true")
    }

    #[cfg_attr(test, mutants::skip)]
    async fn all_running(&self, spec: &ServiceSpec) -> bool {
        for container in &spec.containers {
            if !self.running(&Self::container_name(&container.name)).await {
                return false;
            }
        }
        !spec.containers.is_empty()
    }

    #[cfg_attr(test, mutants::skip)]
    async fn label(&self, spec: &ServiceSpec) -> Option<String> {
        self.run(&label_query(spec))
            .await
            .ok()
            .filter(|label| !label.is_empty() && label != "<no value>")
    }

    #[cfg_attr(test, mutants::skip)]
    async fn keep(&self, spec: &ServiceSpec, fingerprint: &str, policy: Policy) -> bool {
        match policy {
            Policy::IfStopped => self.all_running(spec).await,
            Policy::IfChanged => {
                self.all_running(spec).await
                    && self.label(spec).await.as_deref() == Some(fingerprint)
            }
            Policy::Always => false,
        }
    }

    /// Writes the container's secret environment to a 0600 file, or returns `None` when it has none.
    #[cfg_attr(test, mutants::skip)]
    async fn env_file(&self, container: &Container) -> Result<Option<PathBuf>, RuntimeError> {
        let Some(text) = env_file_text(container)? else {
            return Ok(None);
        };
        let failed = |path: &Path| {
            let path = path.to_owned();
            move |source| RuntimeError::File { path, source }
        };
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.env_dir)
            .await
            .map_err(failed(&self.env_dir))?;
        let path = self
            .env_dir
            .join(format!("{}.env", Self::container_name(&container.name)));
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&path)
            .await
            .map_err(failed(&path))?;
        file.write_all(text.as_bytes())
            .await
            .map_err(failed(&path))?;
        file.flush().await.map_err(failed(&path))?;
        Ok(Some(path))
    }

    /// Creates one container, its secrets read from an env file that is gone again afterwards.
    #[cfg_attr(test, mutants::skip)]
    async fn create(
        &self,
        spec: &ServiceSpec,
        container: &Container,
        fingerprint: &str,
    ) -> Result<(), RuntimeError> {
        let env_file = self.env_file(container).await?;
        let created = self
            .run(&run_args(spec, container, fingerprint, env_file.as_deref()))
            .await;
        if let Some(path) = env_file {
            fs::remove_file(&path)
                .await
                .map_err(|source| RuntimeError::File { path, source })?;
        }
        created.map(drop)
    }
}

impl Podman {
    #[cfg_attr(test, mutants::skip)]
    async fn ensure_volumes(&self, spec: &ServiceSpec) -> Result<(), RuntimeError> {
        for volume in &spec.volumes {
            if !self.exists("volume", &volume.name).await? {
                self.run(&args(["volume", "create", &volume.name])).await?;
            }
        }
        Ok(())
    }

    #[cfg_attr(test, mutants::skip)]
    async fn start(&self, spec: &ServiceSpec, fingerprint: &str) -> Result<(), RuntimeError> {
        if is_pod(spec) {
            self.run(&pod_args(spec, fingerprint)).await?;
        }
        for container in &spec.containers {
            self.create(spec, container, fingerprint).await?;
        }
        Ok(())
    }
}

/// Whether `spec` runs as a pod rather than a lone container.
fn is_pod(spec: &ServiceSpec) -> bool {
    spec.containers.len() > 1
}

fn add_hosts(spec: &ServiceSpec) -> Vec<String> {
    spec.host_aliases
        .iter()
        .flat_map(|alias| {
            alias
                .hostnames
                .iter()
                .flat_map(move |name| ["--add-host".to_owned(), format!("{name}:{}", alias.ip)])
        })
        .collect()
}

fn publish(ports: &[Port]) -> Vec<String> {
    ports
        .iter()
        .filter_map(|port| {
            port.host_port
                .map(|host| ["-p".to_owned(), format!("127.0.0.1:{host}:{}", port.port)])
        })
        .flatten()
        .collect()
}

/// `-p <port>:<port>/<protocol>` on every host address for each container's host ports.
fn publish_on_host(spec: &ServiceSpec) -> Vec<String> {
    spec.containers
        .iter()
        .flat_map(|container| &container.host_ports)
        .flat_map(|host| {
            [
                "-p".to_owned(),
                format!("{0}:{0}/{1}", host.port, host.protocol.as_str()),
            ]
        })
        .collect()
}

/// The network, hostname, ports and host entries of a pod or lone container.
fn network_args(spec: &ServiceSpec) -> Vec<String> {
    let mut list = Vec::new();
    if spec.host_network {
        list.extend(args(["--network", "host"]));
    } else {
        if let Some(hostname) = &spec.hostname {
            list.extend(["--hostname".to_owned(), hostname.clone()]);
        }
        list.extend(publish(&spec.ports));
        list.extend(publish_on_host(spec));
    }
    list.extend(add_hosts(spec));
    list
}

/// `podman pod create` for a multi-container service.
pub(crate) fn pod_args(spec: &ServiceSpec, fingerprint: &str) -> Vec<String> {
    let mut list = args(["pod", "create", "--name", &spec.name]);
    list.extend(["--label".to_owned(), format!("{SPEC_LABEL}={fingerprint}")]);
    list.extend(network_args(spec));
    list
}

/// `podman run` for one container of `spec`, in its pod or alone.
pub(crate) fn run_args(
    spec: &ServiceSpec,
    container: &Container,
    fingerprint: &str,
    env_file: Option<&Path>,
) -> Vec<String> {
    let name = Podman::container_name(&container.name);
    let mut list = args(["run", "-d", "--name", &name, "--restart", "always"]);
    if is_pod(spec) {
        list.extend(args(["--pod", &spec.name]));
    } else {
        list.extend(["--label".to_owned(), format!("{SPEC_LABEL}={fingerprint}")]);
        list.extend(network_args(spec));
    }
    if let Some(mib) = container.memory_mib {
        list.extend(["--memory".to_owned(), format!("{mib}m")]);
    }
    if let Some((soft, hard)) = container.nofile {
        list.extend(["--ulimit".to_owned(), format!("nofile={soft}:{hard}")]);
    }
    for mount in &container.mounts {
        list.extend(["-v".to_owned(), format!("{}:{}", mount.volume, mount.path)]);
    }
    for (key, value) in &container.env {
        list.extend(["-e".to_owned(), format!("{key}={value}")]);
    }
    if let Some(path) = env_file {
        list.extend(["--env-file".to_owned(), path.display().to_string()]);
    }
    list.push(container.image.clone());
    list.extend(container.args.iter().cloned());
    list
}

/// The env file of a container's secrets, one `KEY=value` per line, or `None` without secrets.
pub(crate) fn env_file_text(container: &Container) -> Result<Option<String>, RuntimeError> {
    if container.secret_env.is_empty() {
        return Ok(None);
    }
    let mut text = String::new();
    for (key, value) in &container.secret_env {
        let value = value.expose();
        if value.contains(['\n', '\r']) || key.contains(['\n', '\r', '=']) {
            return Err(RuntimeError::EnvValue { key: key.clone() });
        }
        text.push_str(key);
        text.push('=');
        text.push_str(value);
        text.push('\n');
    }
    Ok(Some(text))
}

/// Reads the fingerprint label of the pod or lone container.
pub(crate) fn label_query(spec: &ServiceSpec) -> Vec<String> {
    if is_pod(spec) {
        let format = format!("{{{{index .Labels \"{SPEC_LABEL}\"}}}}");
        args(["pod", "inspect", "--format", &format, &spec.name])
    } else {
        let format = format!("{{{{index .Config.Labels \"{SPEC_LABEL}\"}}}}");
        let name = spec
            .containers
            .first()
            .map(|container| Podman::container_name(&container.name))
            .unwrap_or_default();
        args(["inspect", "--format", &format, &name])
    }
}

/// Removes the pod or the lone containers, leaving the volumes.
pub(crate) fn remove_args(spec: &ServiceSpec) -> Vec<Vec<String>> {
    if is_pod(spec) {
        vec![args(["pod", "rm", "--force", "--ignore", &spec.name])]
    } else {
        spec.containers
            .iter()
            .map(|container| {
                let name = Podman::container_name(&container.name);
                args(["rm", "--force", "--ignore", &name])
            })
            .collect()
    }
}

pub(crate) fn stop_args(spec: &ServiceSpec) -> Vec<String> {
    if is_pod(spec) {
        args(["pod", "stop", "--ignore", &spec.name])
    } else {
        let mut list = args(["stop", "--ignore"]);
        list.extend(
            spec.containers
                .iter()
                .map(|container| Podman::container_name(&container.name)),
        );
        list
    }
}

/// `podman start` for a stopped service: its pod, or its containers.
pub(crate) fn start_args(spec: &ServiceSpec) -> Vec<String> {
    if is_pod(spec) {
        return args(["pod", "start", &spec.name]);
    }
    let mut list = args(["start"]);
    list.extend(
        spec.containers
            .iter()
            .map(|container| Podman::container_name(&container.name)),
    );
    list
}

pub(crate) fn exec_args(target: Target<'_>, argv: &[&str], input: Option<&[u8]>) -> Vec<String> {
    let mut list = args(["exec"]);
    if input.is_some() {
        list.push("-i".to_owned());
    }
    list.push(Podman::container_name(target.container));
    list.extend(args(argv.iter().copied()));
    list
}

/// Where the daemon reaches each port: the loopback, on the host network or the published port.
pub(crate) fn podman_endpoints(spec: &ServiceSpec) -> Vec<Endpoint> {
    spec.ports
        .iter()
        .filter_map(|port| {
            let local = if spec.host_network {
                Some(port.port)
            } else {
                port.host_port
            };
            local.map(|local| Endpoint {
                name: port.name.clone(),
                addr: (LOOPBACK, local).into(),
            })
        })
        .collect()
}

impl Backend for Podman {
    #[cfg_attr(test, mutants::skip)]
    async fn ensure(&self, spec: &ServiceSpec, policy: Policy) -> Result<Applied, RuntimeError> {
        let fingerprint = spec.fingerprint();
        if self.keep(spec, &fingerprint, policy).await {
            return Ok(Applied::Kept);
        }
        for image in spec.images() {
            self.ensure_image(image).await?;
        }
        self.remove(spec).await?;
        self.ensure_volumes(spec).await?;
        info!(service = %spec.name, "starting");
        self.start(spec, &fingerprint).await?;
        Ok(Applied::Created)
    }

    #[cfg_attr(test, mutants::skip)]
    async fn stop(&self, spec: &ServiceSpec) -> Result<(), RuntimeError> {
        self.run(&stop_args(spec)).await.map(drop)
    }

    #[cfg_attr(test, mutants::skip)]
    async fn remove(&self, spec: &ServiceSpec) -> Result<(), RuntimeError> {
        for command in remove_args(spec) {
            self.run(&command).await?;
        }
        Ok(())
    }

    #[cfg_attr(test, mutants::skip)]
    async fn health(&self, spec: &ServiceSpec) -> Result<Health, RuntimeError> {
        let Some(first) = spec.containers.first() else {
            return Ok(Health::Missing);
        };
        if !self
            .exists("container", &Self::container_name(&first.name))
            .await?
        {
            return Ok(Health::Missing);
        }
        if self.all_running(spec).await {
            Ok(Health::Ready)
        } else {
            Ok(Health::Stopped)
        }
    }

    #[cfg_attr(test, mutants::skip)]
    async fn exec(
        &self,
        target: Target<'_>,
        argv: &[&str],
        input: Option<&[u8]>,
    ) -> Result<Output, RuntimeError> {
        self.output(&exec_args(target, argv, input), input, SHORT)
            .await
    }

    #[cfg_attr(test, mutants::skip)]
    async fn logs(&self, target: Target<'_>, lines: u32) -> String {
        let name = Self::container_name(target.container);
        let command = args(["logs", "--tail", &lines.to_string(), &name]);
        match self.output(&command, None, SHORT).await {
            Ok(out) => log_text(&out.stdout, &out.stderr),
            Err(error) => error.chain(),
        }
    }

    #[cfg_attr(test, mutants::skip)]
    async fn ensure_image(&self, image: &str) -> Result<ImageState, RuntimeError> {
        if self.exists("image", image).await? {
            return Ok(ImageState::Present);
        }
        info!(image, "pulling");
        run(&self.program, &args(["pull", "--quiet", image]), None, PULL).await?;
        Ok(ImageState::Pulled)
    }

    fn endpoints(
        &self,
        spec: &ServiceSpec,
    ) -> impl Future<Output = Result<Vec<Endpoint>, RuntimeError>> + Send {
        ready(Ok(podman_endpoints(spec)))
    }

    #[cfg_attr(test, mutants::skip)]
    async fn revive(&self, specs: &[ServiceSpec]) -> Result<(), RuntimeError> {
        for spec in specs {
            if self.health(spec).await? == Health::Stopped {
                info!(service = %spec.name, "starting again");
                self.run(&start_args(spec)).await?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use omz_core::config::Secret;

    use super::{
        env_file_text, exec_args, label_query, pod_args, podman_endpoints, remove_args, run_args,
        start_args, stop_args,
    };
    use crate::spec::{
        Container, HostAlias, HostPort, Mount, Port, Protocol, ServiceSpec, Target, Volume,
    };

    fn lone() -> ServiceSpec {
        let mut container = Container::new("vault", "registry.example/vault:1");
        container.env = vec![("ROCKET_PORT".to_owned(), "8280".to_owned())];
        container.secret_env = vec![("ADMIN_TOKEN".to_owned(), Secret::new("tok"))];
        container.mounts = vec![Mount {
            volume: "omz-vault-data".to_owned(),
            path: "/data".to_owned(),
        }];
        container.memory_mib = Some(512);
        container.args = vec!["serve".to_owned()];
        ServiceSpec {
            name: "omz-vault".to_owned(),
            hostname: None,
            host_network: true,
            containers: vec![container],
            ports: vec![Port {
                name: "http".to_owned(),
                port: 8280,
                host_port: None,
            }],
            volumes: vec![Volume {
                name: "omz-vault-data".to_owned(),
                size_gib: 5,
            }],
            host_aliases: Vec::new(),
        }
    }

    fn pod() -> ServiceSpec {
        let mut app = Container::new("chat", "registry.example/chat:1");
        app.nofile = Some((1_000_000, 1_048_576));
        ServiceSpec {
            name: "omz-chat".to_owned(),
            hostname: Some("omz-chat".to_owned()),
            host_network: false,
            containers: vec![
                Container::new("chat-cache", "registry.example/cache:1"),
                app,
            ],
            ports: vec![
                Port {
                    name: "http".to_owned(),
                    port: 80,
                    host_port: Some(8380),
                },
                Port {
                    name: "internal".to_owned(),
                    port: 81,
                    host_port: None,
                },
            ],
            volumes: Vec::new(),
            host_aliases: vec![HostAlias {
                ip: "192.0.2.5".parse().unwrap(),
                hostnames: vec!["bouncer.internal".to_owned()],
            }],
        }
    }

    #[test]
    fn a_lone_container_carries_the_label_network_and_env_file() {
        let spec = lone();
        let container = spec.containers.first().unwrap();
        let command = run_args(&spec, container, "fp", Some(Path::new("/d/omz-vault.env")));
        assert_eq!(
            command,
            [
                "run",
                "-d",
                "--name",
                "omz-vault",
                "--restart",
                "always",
                "--label",
                "omzero.spec=fp",
                "--network",
                "host",
                "--memory",
                "512m",
                "-v",
                "omz-vault-data:/data",
                "-e",
                "ROCKET_PORT=8280",
                "--env-file",
                "/d/omz-vault.env",
                "registry.example/vault:1",
                "serve",
            ]
        );
        assert!(command.iter().all(|arg| !arg.contains("tok")));
        assert_eq!(
            label_query(&spec),
            [
                "inspect",
                "--format",
                "{{index .Config.Labels \"omzero.spec\"}}",
                "omz-vault"
            ]
        );
        assert_eq!(
            remove_args(&spec),
            [["rm", "--force", "--ignore", "omz-vault"]]
        );
        assert_eq!(stop_args(&spec), ["stop", "--ignore", "omz-vault"]);
        assert_eq!(start_args(&spec), ["start", "omz-vault"]);
    }

    #[test]
    fn a_pod_holds_the_network_and_its_containers_join_it() {
        let spec = pod();
        assert_eq!(
            pod_args(&spec, "fp"),
            [
                "pod",
                "create",
                "--name",
                "omz-chat",
                "--label",
                "omzero.spec=fp",
                "--hostname",
                "omz-chat",
                "-p",
                "127.0.0.1:8380:80",
                "--add-host",
                "bouncer.internal:192.0.2.5",
            ]
        );
        let app = &spec.containers[1];
        assert_eq!(
            run_args(&spec, app, "fp", None),
            [
                "run",
                "-d",
                "--name",
                "omz-chat",
                "--restart",
                "always",
                "--pod",
                "omz-chat",
                "--ulimit",
                "nofile=1000000:1048576",
                "registry.example/chat:1",
            ]
        );
        assert_eq!(
            label_query(&spec),
            [
                "pod",
                "inspect",
                "--format",
                "{{index .Labels \"omzero.spec\"}}",
                "omz-chat"
            ]
        );
        assert_eq!(
            remove_args(&spec),
            [["pod", "rm", "--force", "--ignore", "omz-chat"]]
        );
        assert_eq!(stop_args(&spec), ["pod", "stop", "--ignore", "omz-chat"]);
        assert_eq!(start_args(&spec), ["pod", "start", "omz-chat"]);
    }

    #[test]
    fn host_ports_are_published_on_every_address() {
        let mut spec = pod();
        spec.host_aliases.clear();
        let mut media = Container::new("media", "registry.example/media:1");
        media.host_ports = vec![HostPort {
            port: 10000,
            protocol: Protocol::Udp,
        }];
        spec.containers.push(media);
        assert_eq!(
            pod_args(&spec, "fp"),
            [
                "pod",
                "create",
                "--name",
                "omz-chat",
                "--label",
                "omzero.spec=fp",
                "--hostname",
                "omz-chat",
                "-p",
                "127.0.0.1:8380:80",
                "-p",
                "10000:10000/udp",
            ]
        );
        let mut alone = lone();
        alone.host_network = false;
        if let Some(container) = alone.containers.first_mut() {
            container.host_ports = vec![HostPort {
                port: 3478,
                protocol: Protocol::Tcp,
            }];
        }
        let command = run_args(&alone, alone.containers.first().unwrap(), "fp", None);
        assert!(
            command
                .windows(2)
                .any(|pair| pair == ["-p", "3478:3478/tcp"]),
            "{command:?}"
        );
        let mut on_host = lone();
        if let Some(container) = on_host.containers.first_mut() {
            container.host_ports = vec![HostPort {
                port: 3478,
                protocol: Protocol::Tcp,
            }];
        }
        let command = run_args(&on_host, on_host.containers.first().unwrap(), "fp", None);
        assert!(
            !command.contains(&"3478:3478/tcp".to_owned()),
            "{command:?}"
        );
    }

    #[test]
    fn a_host_network_pod_has_no_hostname_or_published_ports() {
        let mut spec = pod();
        spec.host_network = true;
        spec.host_aliases.clear();
        assert_eq!(
            pod_args(&spec, "fp"),
            [
                "pod",
                "create",
                "--name",
                "omz-chat",
                "--label",
                "omzero.spec=fp",
                "--network",
                "host"
            ]
        );
    }

    #[test]
    fn secrets_go_to_an_env_file_that_refuses_line_breaks() {
        let spec = lone();
        let container = spec.containers.first().unwrap();
        assert_eq!(
            env_file_text(container).unwrap().as_deref(),
            Some("ADMIN_TOKEN=tok\n")
        );
        assert_eq!(env_file_text(&Container::new("x", "y")).unwrap(), None);
        for (key, value) in [
            ("A", "one\ntwo"),
            ("A", "one\rtwo"),
            ("A=B", "v"),
            ("A\n", "v"),
        ] {
            let mut bad = Container::new("x", "y");
            bad.secret_env = vec![(key.to_owned(), Secret::new(value))];
            assert!(env_file_text(&bad).is_err(), "{key:?}");
        }
    }

    #[test]
    fn exec_is_interactive_only_with_input() {
        let target = Target {
            service: "omz-chat",
            container: "chat",
        };
        assert_eq!(
            exec_args(target, &["sh", "-c", "cat"], Some(b"x")),
            ["exec", "-i", "omz-chat", "sh", "-c", "cat"]
        );
        assert_eq!(
            exec_args(target, &["true"], None),
            ["exec", "omz-chat", "true"]
        );
    }

    #[test]
    fn endpoints_are_on_the_loopback() {
        let endpoints = podman_endpoints(&pod());
        assert_eq!(endpoints.len(), 1);
        assert_eq!(
            endpoints.first().unwrap().addr.to_string(),
            "127.0.0.1:8380"
        );
        let mut on_host = pod();
        on_host.host_network = true;
        let host = podman_endpoints(&on_host);
        assert_eq!(
            host.iter().map(|e| e.addr.to_string()).collect::<Vec<_>>(),
            ["127.0.0.1:80", "127.0.0.1:81"]
        );
        assert_eq!(host.first().unwrap().name, "http");
    }
}
