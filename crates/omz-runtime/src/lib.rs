//! The container runtimes the server runs its bundled services on, behind one interface.
//!
//! A [`ServiceSpec`] says what to run: containers with their image, entrypoint arguments, plain and secret
//! environment, volumes, ports, readiness probe, memory limit and host aliases, grouped so they share one
//! network. A [`Backend`] makes it so:
//!
//! - [`Podman`]: rootful podman on this machine. One container alone, several in a pod.
//!   Secrets reach the container through a 0600 env file that is removed once the container exists.
//! - [`K3s`]: a namespace of a K3s cluster through the `k3s` command.
//!   Each service gets a Deployment (one replica, `Recreate`), a Service, a Secret and volume claims,
//!   applied server-side from standard input.
//!
//! Both label what they create with the spec's [fingerprint](ServiceSpec::fingerprint), so
//! [`Policy::IfChanged`] replaces a service only when its spec, image or a secret changed.

mod command;
mod error;
pub mod images;
mod k3s;
mod podman;
mod spec;

use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

use omz_core::Config;
use omz_core::config::RuntimeKind;

pub use command::Output;
pub use error::RuntimeError;
pub use k3s::{K3s, K3sSettings, SPEC_ANNOTATION, secret_name};
pub use podman::Podman;
pub use spec::{
    Container, HostAlias, HostPort, Mount, Port, Probe, Protocol, ServiceSpec, Target, Volume,
};

/// The Zulip server container of the bundled chat pod, which the chat module runs `manage.py` in.
pub const ZULIP: Target<'static> = Target {
    service: "omz-chat",
    container: "zulip",
};

/// The podman label holding a spec's fingerprint.
pub const SPEC_LABEL: &str = "omzero.spec";
/// The directory under `data_dir` for the podman env files.
const ENV_DIR: &str = "runtime";

/// When [`Backend::ensure`] replaces a service that already runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Policy {
    /// Keep it whenever it runs.
    IfStopped,
    /// Keep it when it runs with the same spec.
    IfChanged,
    /// Always replace it.
    Always,
}

/// What [`Backend::ensure`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Applied {
    Kept,
    Created,
}

/// A service as the runtime sees it, before any check of its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Health {
    /// Nothing exists under its name.
    Missing,
    /// It exists but does not run: stopped containers, or a Deployment scaled to zero.
    Stopped,
    /// K3s: it runs but its readiness probe has not passed.
    Starting,
    /// Every container runs; on K3s, the pod is ready.
    Ready,
}

/// What [`Backend::ensure_image`] found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageState {
    Present,
    Pulled,
    /// The cluster's nodes pull images when pods start.
    ByCluster,
}

/// An address the daemon reaches a port of a service at.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    /// The port's name in the spec.
    pub name: String,
    pub addr: SocketAddr,
}

/// What every runtime does with a service.
pub trait Backend {
    /// Starts `spec` unless `policy` lets the running service stay; pulls missing images first.
    /// Volumes and claims are kept, so a replaced service finds its data.
    fn ensure(
        &self,
        spec: &ServiceSpec,
        policy: Policy,
    ) -> impl Future<Output = Result<Applied, RuntimeError>> + Send;

    /// Stops the service, keeping it so `ensure` can bring it back.
    fn stop(&self, spec: &ServiceSpec) -> impl Future<Output = Result<(), RuntimeError>> + Send;

    /// Removes the service but not its volumes or claims.
    fn remove(&self, spec: &ServiceSpec) -> impl Future<Output = Result<(), RuntimeError>> + Send;

    fn health(
        &self,
        spec: &ServiceSpec,
    ) -> impl Future<Output = Result<Health, RuntimeError>> + Send;

    /// Runs `argv` in a container, with `input` on its standard input. A non-zero exit is not an error.
    fn exec(
        &self,
        target: Target<'_>,
        argv: &[&str],
        input: Option<&[u8]>,
    ) -> impl Future<Output = Result<Output, RuntimeError>> + Send;

    /// The last `lines` lines of a container's output, or why they cannot be read.
    fn logs(&self, target: Target<'_>, lines: u32) -> impl Future<Output = String> + Send;

    /// Makes sure `image` is available, pulling it when the runtime pulls images itself.
    fn ensure_image(
        &self,
        image: &str,
    ) -> impl Future<Output = Result<ImageState, RuntimeError>> + Send;

    /// Where the daemon reaches each port of `spec`; on K3s this creates or updates its Service.
    fn endpoints(
        &self,
        spec: &ServiceSpec,
    ) -> impl Future<Output = Result<Vec<Endpoint>, RuntimeError>> + Send;

    /// Starts again those of `specs` that exist but stopped and that the runtime does not restart by itself.
    fn revive(
        &self,
        specs: &[ServiceSpec],
    ) -> impl Future<Output = Result<(), RuntimeError>> + Send;
}

/// The runtime the configuration chose.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Runtime {
    Podman(Podman),
    K3s(K3s),
}

impl Runtime {
    /// The runtime of `config.runtime`; podman keeps its env files under `data_dir/runtime`.
    pub fn from_config(config: &Config) -> Self {
        let runtime = &config.runtime;
        match runtime.kind {
            RuntimeKind::Podman => Self::Podman(Podman::new(&config.data_dir.join(ENV_DIR))),
            RuntimeKind::K3s => Self::K3s(K3s::new(K3sSettings {
                program: runtime.k3s.clone().unwrap_or_else(|| PathBuf::from("k3s")),
                config: runtime.k3s_config().to_owned(),
                namespace: runtime.namespace().to_owned(),
                access: runtime.access,
                node_address: runtime.node_address.unwrap_or(IpAddr::from([127, 0, 0, 1])),
                storage_class: runtime.storage_class.clone(),
            })),
        }
    }

    /// A podman runtime with a given executable, for tests.
    pub fn podman_at(program: &Path, env_dir: &Path) -> Self {
        Self::Podman(Podman::with_program(program, env_dir))
    }

    pub fn kind(&self) -> RuntimeKind {
        match self {
            Self::Podman(_) => RuntimeKind::Podman,
            Self::K3s(_) => RuntimeKind::K3s,
        }
    }
}

impl Backend for Runtime {
    async fn ensure(&self, spec: &ServiceSpec, policy: Policy) -> Result<Applied, RuntimeError> {
        match self {
            Self::Podman(podman) => podman.ensure(spec, policy).await,
            Self::K3s(k3s) => k3s.ensure(spec, policy).await,
        }
    }

    async fn stop(&self, spec: &ServiceSpec) -> Result<(), RuntimeError> {
        match self {
            Self::Podman(podman) => podman.stop(spec).await,
            Self::K3s(k3s) => k3s.stop(spec).await,
        }
    }

    async fn remove(&self, spec: &ServiceSpec) -> Result<(), RuntimeError> {
        match self {
            Self::Podman(podman) => podman.remove(spec).await,
            Self::K3s(k3s) => k3s.remove(spec).await,
        }
    }

    async fn health(&self, spec: &ServiceSpec) -> Result<Health, RuntimeError> {
        match self {
            Self::Podman(podman) => podman.health(spec).await,
            Self::K3s(k3s) => k3s.health(spec).await,
        }
    }

    async fn exec(
        &self,
        target: Target<'_>,
        argv: &[&str],
        input: Option<&[u8]>,
    ) -> Result<Output, RuntimeError> {
        match self {
            Self::Podman(podman) => podman.exec(target, argv, input).await,
            Self::K3s(k3s) => k3s.exec(target, argv, input).await,
        }
    }

    async fn logs(&self, target: Target<'_>, lines: u32) -> String {
        match self {
            Self::Podman(podman) => podman.logs(target, lines).await,
            Self::K3s(k3s) => k3s.logs(target, lines).await,
        }
    }

    async fn ensure_image(&self, image: &str) -> Result<ImageState, RuntimeError> {
        match self {
            Self::Podman(podman) => podman.ensure_image(image).await,
            Self::K3s(k3s) => k3s.ensure_image(image).await,
        }
    }

    async fn endpoints(&self, spec: &ServiceSpec) -> Result<Vec<Endpoint>, RuntimeError> {
        match self {
            Self::Podman(podman) => podman.endpoints(spec).await,
            Self::K3s(k3s) => k3s.endpoints(spec).await,
        }
    }

    async fn revive(&self, specs: &[ServiceSpec]) -> Result<(), RuntimeError> {
        match self {
            Self::Podman(podman) => podman.revive(specs).await,
            Self::K3s(k3s) => k3s.revive(specs).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};

    use omz_core::Config;
    use omz_core::config::{Access, RuntimeKind};

    use super::{Backend, ImageState, K3s, K3sSettings, Podman, Runtime, ServiceSpec};
    use crate::spec::{Container, Port, Target};

    /// A stand-in for `podman` or `k3s` that records each call's arguments in `calls` and prints `the logs`.
    fn recorder(dir: &Path) -> PathBuf {
        let program = dir.join("runtime");
        let script = format!(
            "#!/bin/sh\necho \"$@\" >> {}\necho the logs\n",
            dir.join("calls").display()
        );
        fs::write(&program, script).unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        program
    }

    fn calls(dir: &Path) -> String {
        fs::read_to_string(dir.join("calls")).unwrap_or_default()
    }

    #[tokio::test]
    async fn each_call_reaches_the_runtime_it_names() {
        let dir = tempfile::tempdir().unwrap();
        let program = recorder(dir.path());
        let podman = Runtime::podman_at(&program, dir.path());
        let target = Target {
            service: "omz-app",
            container: "app",
        };
        podman.stop(&spec()).await.unwrap();
        assert!(calls(dir.path()).contains("stop"), "{}", calls(dir.path()));
        podman.remove(&spec()).await.unwrap();
        assert!(calls(dir.path()).contains("rm"), "{}", calls(dir.path()));
        assert_eq!(podman.logs(target, 5).await.trim(), "the logs");
        let missing = Runtime::podman_at(Path::new("/nonexistent/podman"), dir.path());
        assert!(missing.revive(&[spec()]).await.is_err());
        let k3s = Runtime::K3s(K3s::new(K3sSettings {
            program,
            config: PathBuf::from("/etc/rancher/k3s/k3s.yaml"),
            namespace: "team".to_owned(),
            access: Access::ClusterIp,
            node_address: "127.0.0.1".parse().unwrap(),
            storage_class: None,
        }));
        k3s.stop(&spec()).await.unwrap();
        assert!(
            calls(dir.path()).contains("kubectl scale --kubeconfig /etc/rancher/k3s/k3s.yaml"),
            "{}",
            calls(dir.path())
        );
        assert_eq!(k3s.logs(target, 5).await.trim(), "the logs");
    }

    #[test]
    fn the_config_picks_the_runtime() {
        let mut config = Config {
            data_dir: PathBuf::from("/srv/omz"),
            ..Config::default()
        };
        let podman = Runtime::from_config(&config);
        assert_eq!(
            podman,
            Runtime::Podman(Podman::new(Path::new("/srv/omz/runtime")))
        );
        assert_eq!(podman.kind(), RuntimeKind::Podman);
        config.runtime.kind = RuntimeKind::K3s;
        config.runtime.namespace = Some("team".to_owned());
        let k3s = Runtime::from_config(&config);
        assert_eq!(
            k3s,
            Runtime::K3s(K3s::new(K3sSettings {
                program: PathBuf::from("k3s"),
                config: PathBuf::from("/etc/rancher/k3s/k3s.yaml"),
                namespace: "team".to_owned(),
                access: Access::ClusterIp,
                node_address: "127.0.0.1".parse().unwrap(),
                storage_class: None,
            }))
        );
        assert_eq!(k3s.kind(), RuntimeKind::K3s);
        assert_eq!(
            Runtime::podman_at(Path::new("/bin/podman"), Path::new("/e")),
            Runtime::Podman(Podman::with_program(
                Path::new("/bin/podman"),
                Path::new("/e")
            ))
        );
    }

    fn spec() -> ServiceSpec {
        ServiceSpec {
            name: "omz-app".to_owned(),
            hostname: None,
            host_network: true,
            containers: vec![Container::new("app", "registry.example/app:1")],
            ports: vec![Port {
                name: "http".to_owned(),
                port: 8080,
                host_port: None,
            }],
            volumes: Vec::new(),
            host_aliases: Vec::new(),
        }
    }

    #[tokio::test]
    async fn off_the_node_the_cluster_pulls_images_and_restarts_pods() {
        let mut config = Config::default();
        config.runtime.kind = RuntimeKind::K3s;
        config.runtime.k3s = Some(PathBuf::from("/nonexistent/k3s"));
        let k3s = Runtime::from_config(&config);
        assert_eq!(
            k3s.ensure_image("registry.example/app:1").await.unwrap(),
            ImageState::ByCluster
        );
        k3s.revive(&[spec()]).await.unwrap();
        let podman = Runtime::from_config(&Config::default());
        let endpoints = podman.endpoints(&spec()).await.unwrap();
        assert_eq!(
            endpoints.first().unwrap().addr.to_string(),
            "127.0.0.1:8080"
        );
    }
}
