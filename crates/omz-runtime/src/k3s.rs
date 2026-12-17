//! A namespace of a K3s cluster, driven through the `k3s` command.
//! Each service gets a Deployment (one replica, `Recreate`), a Service, a Secret and volume claims,
//! applied server-side from manifests on standard input.
//! On a K3s node the backend pulls images ahead with K3s's bundled `crictl`,
//! so a rollout waits only for the old pod to stop.

use std::collections::BTreeMap;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use omz_core::config::Access;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use tracing::info;

use crate::command::{Output, args, label, log_text, output, run, tail};
use crate::rollout::{self, EndpointSlice, List, Pod, ReplicaSet, Rollout};
use crate::spec::{Container, Probe, ServiceSpec, Target};
use crate::{Applied, Backend, Endpoint, Health, ImageState, Policy, RuntimeError};

const SHORT: Duration = Duration::from_secs(120);
const PULL: Duration = Duration::from_secs(3600);
/// The annotation holding the spec's fingerprint, on the Deployment and its pod template.
pub const SPEC_ANNOTATION: &str = "omzero.io/spec";
const NAME_LABEL: &str = "omzero.io/service";
const MANAGER_LABEL: &str = "omzero.io/managed-by";
const MANAGER: &str = "omzero";

/// The K3s backend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct K3s {
    program: PathBuf,
    config: PathBuf,
    namespace: String,
    access: Access,
    node_address: IpAddr,
    storage_class: Option<String>,
}

/// Where and how the backend reaches the cluster.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct K3sSettings {
    /// The `k3s` executable.
    pub program: PathBuf,
    /// The cluster's credentials file, such as `/etc/rancher/k3s/k3s.yaml`.
    pub config: PathBuf,
    pub namespace: String,
    pub access: Access,
    pub node_address: IpAddr,
    pub storage_class: Option<String>,
}

/// The parts of a Deployment the backend reads back.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Deployment {
    metadata: Metadata,
    spec: DeploymentSpec,
    status: DeploymentStatus,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Metadata {
    annotations: BTreeMap<String, String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct DeploymentSpec {
    replicas: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct DeploymentStatus {
    ready_replicas: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Service {
    spec: ServiceFields,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ServiceFields {
    #[serde(rename = "clusterIP")]
    cluster_ip: Option<String>,
    ports: Vec<ServicePort>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ServicePort {
    name: String,
    port: u16,
    node_port: Option<u16>,
}

impl K3s {
    pub fn new(settings: K3sSettings) -> Self {
        Self {
            program: settings.program,
            config: settings.config,
            namespace: settings.namespace,
            access: settings.access,
            node_address: settings.node_address,
            storage_class: settings.storage_class,
        }
    }

    pub fn namespace(&self) -> &str {
        &self.namespace
    }

    /// `k3s kubectl <sub> --kubeconfig <config> --namespace <namespace> rest`.
    fn command(&self, sub: &str, rest: &[&str]) -> Vec<String> {
        let mut list = self.cluster_command(&[sub]);
        list.extend(args(["--namespace", &self.namespace]));
        list.extend(args(rest.iter().copied()));
        list
    }

    async fn run(&self, command: &[String], input: Option<&[u8]>) -> Result<String, RuntimeError> {
        run(&self.program, command, input, SHORT).await
    }

    async fn output(
        &self,
        command: &[String],
        input: Option<&[u8]>,
    ) -> Result<Output, RuntimeError> {
        output(&self.program, command, input, SHORT).await
    }

    /// Applies `items` server-side as one list, taking over fields others changed (such as a manual scale).
    #[cfg_attr(test, mutants::skip)]
    async fn apply(&self, items: Vec<Value>) -> Result<(), RuntimeError> {
        let list = json!({"apiVersion": "v1", "kind": "List", "items": items});
        let command = self.command(
            "apply",
            &[
                "--server-side",
                "--field-manager",
                MANAGER,
                "--force-conflicts",
                "-f",
                "-",
            ],
        );
        self.run(&command, Some(list.to_string().as_bytes()))
            .await
            .map(drop)
    }

    /// `k3s kubectl <rest> --kubeconfig <config>`, for objects outside the namespace.
    fn cluster_command(&self, rest: &[&str]) -> Vec<String> {
        let mut list = args(["kubectl"]);
        list.extend(args(rest.iter().copied()));
        list.extend(["--kubeconfig".to_owned(), self.config.display().to_string()]);
        list
    }

    /// Creates the namespace when it is missing. A role confined to the namespace may not read namespaces;
    /// then the namespace is taken to exist.
    #[cfg_attr(test, mutants::skip)]
    async fn ensure_namespace(&self) -> Result<(), RuntimeError> {
        let command = self.cluster_command(&[
            "get",
            "namespace",
            &self.namespace,
            "--ignore-not-found",
            "-o",
            "name",
        ]);
        let out = self.output(&command, None).await?;
        if !out.success() {
            info!(namespace = %self.namespace, error = %tail(&out.stderr), "cannot read the namespace, taking it to exist");
            return Ok(());
        }
        if out.text().is_empty() {
            self.create_namespace().await?;
        }
        Ok(())
    }

    #[cfg_attr(test, mutants::skip)]
    async fn create_namespace(&self) -> Result<(), RuntimeError> {
        info!(namespace = %self.namespace, "creating the namespace");
        let create = self.cluster_command(&[
            "apply",
            "--server-side",
            "--field-manager",
            MANAGER,
            "-f",
            "-",
        ]);
        let manifest = namespace(&self.namespace);
        self.run(&create, Some(manifest.to_string().as_bytes()))
            .await
            .map(drop)
    }

    #[cfg_attr(test, mutants::skip)]
    async fn deployment(&self, name: &str) -> Result<Option<Deployment>, RuntimeError> {
        let command = self.command(
            "get",
            &["deployment", name, "--ignore-not-found", "-o", "json"],
        );
        let text = self.run(&command, None).await?;
        parse_optional(&text, &label(&self.program, &command))
    }

    #[cfg_attr(test, mutants::skip)]
    async fn service(&self, name: &str) -> Result<Service, RuntimeError> {
        let command = self.command("get", &["service", name, "-o", "json"]);
        let text = self.run(&command, None).await?;
        serde_json::from_str(&text).map_err(|source| RuntimeError::Answer {
            command: label(&self.program, &command),
            source,
        })
    }

    /// Where the rollout of the Deployment `name` stands.
    /// It is done once its newest pod generation alone is ready and its Service sends to that generation only.
    /// Then a health check through the Service reaches a new pod.
    /// When the endpoint slices cannot be read, only the pods are checked.
    #[cfg_attr(test, mutants::skip)]
    pub async fn rollout(&self, name: &str) -> Result<Rollout, RuntimeError> {
        let command = self.command(
            "get",
            &["deployment", name, "--ignore-not-found", "-o", "json"],
        );
        let text = self.run(&command, None).await?;
        let deployment: Option<rollout::Deployment> = if text.trim().is_empty() {
            None
        } else {
            Some(self.parse(&command, &text)?)
        };
        let selector = format!("{NAME_LABEL}={name}");
        let sets: List<ReplicaSet> = self.list("replicaset", &selector).await?;
        let pods: List<Pod> = self.list("pod", &selector).await?;
        let slice_selector = format!("kubernetes.io/service-name={name}");
        let slices: Option<List<EndpointSlice>> = match self
            .list("endpointslice", &slice_selector)
            .await
        {
            Ok(slices) => Some(slices),
            Err(error) => {
                info!(service = name, error = %error.chain(), "cannot read the endpoint slices");
                None
            }
        };
        Ok(rollout::state(
            deployment.as_ref(),
            &sets.items,
            &pods.items,
            slices.as_ref().map(|slices| slices.items.as_slice()),
        ))
    }

    #[cfg_attr(test, mutants::skip)]
    async fn list<T: DeserializeOwned>(
        &self,
        kind: &str,
        selector: &str,
    ) -> Result<List<T>, RuntimeError> {
        let command = self.command("get", &[kind, "-l", selector, "-o", "json"]);
        let text = self.run(&command, None).await?;
        self.parse(&command, &text)
    }

    fn parse<T: DeserializeOwned>(
        &self,
        command: &[String],
        text: &str,
    ) -> Result<T, RuntimeError> {
        serde_json::from_str(text).map_err(|source| RuntimeError::Answer {
            command: label(&self.program, command),
            source,
        })
    }

    /// The namespace's own manifest.
    pub fn namespace_manifest(&self) -> Value {
        namespace(&self.namespace)
    }

    /// Every manifest of `spec`: its Secret, claims, Service and Deployment.
    pub fn manifests(&self, spec: &ServiceSpec, fingerprint: &str) -> Vec<Value> {
        let mut items: Vec<Value> = secret(spec, &self.namespace).into_iter().collect();
        items.extend(spec.volumes.iter().map(|volume| {
            claim(
                &volume.name,
                volume.size_gib,
                &self.namespace,
                self.storage_class.as_deref(),
            )
        }));
        items.extend(service(spec, &self.namespace, self.access));
        items.push(deployment(spec, fingerprint, &self.namespace));
        items
    }
}

fn parse_optional(text: &str, command: &str) -> Result<Option<Deployment>, RuntimeError> {
    if text.trim().is_empty() {
        return Ok(None);
    }
    serde_json::from_str(text)
        .map(Some)
        .map_err(|source| RuntimeError::Answer {
            command: command.to_owned(),
            source,
        })
}

pub(crate) fn namespace(name: &str) -> Value {
    json!({
        "apiVersion": "v1",
        "kind": "Namespace",
        "metadata": {"name": name, "labels": {MANAGER_LABEL: MANAGER}},
    })
}

fn labels(name: &str) -> Value {
    json!({NAME_LABEL: name, MANAGER_LABEL: MANAGER})
}

fn metadata(name: &str, namespace: &str) -> Value {
    json!({"name": name, "namespace": namespace, "labels": labels(name)})
}

/// The Secret name of a service.
pub fn secret_name(service: &str) -> String {
    format!("{service}-env")
}

/// The key of a container's secret variable in the service's Secret.
fn secret_key(container: &str, key: &str) -> String {
    format!("{container}.{key}")
}

/// The service's Secret, holding every container's secret environment, or `None` without any.
pub(crate) fn secret(spec: &ServiceSpec, namespace: &str) -> Option<Value> {
    let data: Map<String, Value> = spec
        .containers
        .iter()
        .flat_map(|container| {
            container.secret_env.iter().map(|(key, value)| {
                (
                    secret_key(&container.name, key),
                    Value::String(STANDARD.encode(value.expose())),
                )
            })
        })
        .collect();
    if data.is_empty() {
        return None;
    }
    Some(json!({
        "apiVersion": "v1",
        "kind": "Secret",
        "metadata": {"name": secret_name(&spec.name), "namespace": namespace, "labels": labels(&spec.name)},
        "type": "Opaque",
        "data": data,
    }))
}

pub(crate) fn claim(name: &str, size_gib: u32, namespace: &str, class: Option<&str>) -> Value {
    let mut spec = json!({
        "accessModes": ["ReadWriteOnce"],
        "resources": {"requests": {"storage": format!("{size_gib}Gi")}},
    });
    if let (Some(class), Some(fields)) = (class, spec.as_object_mut()) {
        fields.insert("storageClassName".to_owned(), json!(class));
    }
    json!({
        "apiVersion": "v1",
        "kind": "PersistentVolumeClaim",
        "metadata": metadata(name, namespace),
        "spec": spec,
    })
}

/// The Service in front of the pod, or `None` for a service without ports.
pub(crate) fn service(spec: &ServiceSpec, namespace: &str, access: Access) -> Option<Value> {
    if spec.ports.is_empty() {
        return None;
    }
    let kind = match access {
        Access::ClusterIp => "ClusterIP",
        Access::NodePort => "NodePort",
    };
    let ports: Vec<Value> = spec
        .ports
        .iter()
        .map(|port| json!({"name": port.name, "port": port.port, "targetPort": port.port, "protocol": "TCP"}))
        .collect();
    Some(json!({
        "apiVersion": "v1",
        "kind": "Service",
        "metadata": metadata(&spec.name, namespace),
        "spec": {"type": kind, "selector": {NAME_LABEL: spec.name}, "ports": ports},
    }))
}

fn probe(probe: &Probe) -> Value {
    let action = match probe {
        Probe::Http { port, path } => json!({"httpGet": {"path": path, "port": port}}),
        Probe::Tcp { port } => json!({"tcpSocket": {"port": port}}),
    };
    let mut fields = json!({"periodSeconds": 5, "timeoutSeconds": 3, "failureThreshold": 3});
    if let (Some(fields), Some(action)) = (fields.as_object_mut(), action.as_object()) {
        fields.extend(action.clone());
    }
    fields
}

fn container(service: &str, container: &Container) -> Value {
    let mut env: Vec<Value> = container
        .env
        .iter()
        .map(|(key, value)| json!({"name": key, "value": value}))
        .collect();
    env.extend(container.secret_env.iter().map(|(key, _)| {
        json!({"name": key, "valueFrom": {"secretKeyRef": {
            "name": secret_name(service),
            "key": secret_key(&container.name, key),
        }}})
    }));
    let mut fields = Map::new();
    fields.insert("name".to_owned(), json!(container.name));
    fields.insert("image".to_owned(), json!(container.image));
    fields.insert("imagePullPolicy".to_owned(), json!("IfNotPresent"));
    if !container.args.is_empty() {
        fields.insert("args".to_owned(), json!(container.args));
    }
    if !env.is_empty() {
        fields.insert("env".to_owned(), Value::Array(env));
    }
    if !container.mounts.is_empty() {
        let mounts: Vec<Value> = container
            .mounts
            .iter()
            .map(|mount| json!({"name": mount.volume, "mountPath": mount.path}))
            .collect();
        fields.insert("volumeMounts".to_owned(), Value::Array(mounts));
    }
    if !container.host_ports.is_empty() {
        let ports: Vec<Value> = container
            .host_ports
            .iter()
            .map(|host| {
                json!({
                    "containerPort": host.port,
                    "hostPort": host.port,
                    "protocol": host.protocol.as_str().to_ascii_uppercase(),
                })
            })
            .collect();
        fields.insert("ports".to_owned(), Value::Array(ports));
    }
    if let Some(readiness) = &container.readiness {
        fields.insert("readinessProbe".to_owned(), probe(readiness));
    }
    if let Some(mib) = container.memory_mib {
        fields.insert(
            "resources".to_owned(),
            json!({
                "limits": {"memory": format!("{mib}Mi")},
                "requests": {"memory": format!("{}Mi", (mib / 4).max(1))},
            }),
        );
    }
    Value::Object(fields)
}

/// The Deployment: one replica, replaced rather than rolled so two copies never share the data,
/// without service links so no `<NAME>_PORT` variables reach the containers.
pub(crate) fn deployment(spec: &ServiceSpec, fingerprint: &str, namespace: &str) -> Value {
    let mut pod = Map::new();
    pod.insert("enableServiceLinks".to_owned(), json!(false));
    if let Some(hostname) = &spec.hostname {
        pod.insert("hostname".to_owned(), json!(hostname));
    }
    if !spec.host_aliases.is_empty() {
        let aliases: Vec<Value> = spec
            .host_aliases
            .iter()
            .map(|alias| json!({"ip": alias.ip.to_string(), "hostnames": alias.hostnames}))
            .collect();
        pod.insert("hostAliases".to_owned(), Value::Array(aliases));
    }
    let containers: Vec<Value> = spec
        .containers
        .iter()
        .map(|one| container(&spec.name, one))
        .collect();
    pod.insert("containers".to_owned(), Value::Array(containers));
    if !spec.volumes.is_empty() {
        let volumes: Vec<Value> = spec
            .volumes
            .iter()
            .map(|volume| json!({"name": volume.name, "persistentVolumeClaim": {"claimName": volume.name}}))
            .collect();
        pod.insert("volumes".to_owned(), Value::Array(volumes));
    }
    let mut meta = metadata(&spec.name, namespace);
    if let Some(fields) = meta.as_object_mut() {
        fields.insert(
            "annotations".to_owned(),
            json!({SPEC_ANNOTATION: fingerprint}),
        );
    }
    json!({
        "apiVersion": "apps/v1",
        "kind": "Deployment",
        "metadata": meta,
        "spec": {
            "replicas": 1,
            "strategy": {"type": "Recreate"},
            "selector": {"matchLabels": {NAME_LABEL: spec.name}},
            "template": {
                "metadata": {"labels": labels(&spec.name), "annotations": {SPEC_ANNOTATION: fingerprint}},
                "spec": pod,
            },
        },
    })
}

/// Where the daemon reaches each port of a Service: its cluster IP, or the node address and node port.
fn service_endpoints(
    service: &Service,
    name: &str,
    access: Access,
    node: IpAddr,
) -> Result<Vec<Endpoint>, RuntimeError> {
    let missing = |what| RuntimeError::NoAddress {
        service: name.to_owned(),
        what,
    };
    match access {
        Access::ClusterIp => {
            let ip: IpAddr = service
                .spec
                .cluster_ip
                .as_deref()
                .and_then(|ip| ip.parse().ok())
                .ok_or_else(|| missing("cluster IP"))?;
            Ok(service
                .spec
                .ports
                .iter()
                .map(|port| Endpoint {
                    name: port.name.clone(),
                    addr: SocketAddr::new(ip, port.port),
                })
                .collect())
        }
        Access::NodePort => service
            .spec
            .ports
            .iter()
            .map(|port| {
                port.node_port
                    .map(|node_port| Endpoint {
                        name: port.name.clone(),
                        addr: SocketAddr::new(node, node_port),
                    })
                    .ok_or_else(|| missing("node port"))
            })
            .collect(),
    }
}

/// What a `crictl pull` means: pulled, or left to the node when this machine cannot pull.
fn pulled_state(image: &str, pulled: Result<Output, RuntimeError>) -> ImageState {
    let error = match pulled {
        Ok(out) if out.success() => return ImageState::Pulled,
        Ok(out) => tail(&out.stderr),
        Err(error) => error.chain(),
    };
    info!(image, error = %error, "cannot pull on this machine, the K3s node pulls it");
    ImageState::ByCluster
}

fn health(found: Option<&Deployment>) -> Health {
    match found {
        None => Health::Missing,
        Some(found) if found.spec.replicas == Some(0) => Health::Stopped,
        Some(found) if found.status.ready_replicas.unwrap_or(0) > 0 => Health::Ready,
        Some(_) => Health::Starting,
    }
}

fn keep(found: Option<&Deployment>, fingerprint: &str, policy: Policy) -> bool {
    let Some(found) = found else {
        return false;
    };
    let scaled_up = found.spec.replicas != Some(0);
    match policy {
        Policy::IfStopped => scaled_up,
        Policy::IfChanged => {
            scaled_up
                && found
                    .metadata
                    .annotations
                    .get(SPEC_ANNOTATION)
                    .map(String::as_str)
                    == Some(fingerprint)
        }
        Policy::Always => false,
    }
}

pub(crate) fn exec_command(target: Target<'_>, input: Option<&[u8]>) -> Vec<String> {
    let mut rest = Vec::new();
    if input.is_some() {
        rest.push("-i".to_owned());
    }
    rest.extend([
        format!("deployment/{}", target.service),
        "-c".to_owned(),
        target.container.to_owned(),
        "--".to_owned(),
    ]);
    rest
}

impl Backend for K3s {
    #[cfg_attr(test, mutants::skip)]
    async fn ensure(&self, spec: &ServiceSpec, policy: Policy) -> Result<Applied, RuntimeError> {
        let fingerprint = spec.fingerprint();
        self.ensure_namespace().await?;
        let found = self.deployment(&spec.name).await?;
        if keep(found.as_ref(), &fingerprint, policy) {
            return Ok(Applied::Kept);
        }
        info!(service = %spec.name, namespace = %self.namespace, "applying");
        self.apply(self.manifests(spec, &fingerprint)).await?;
        let unchanged = found
            .as_ref()
            .and_then(|found| found.metadata.annotations.get(SPEC_ANNOTATION))
            .is_some_and(|current| *current == fingerprint);
        if policy == Policy::Always && unchanged {
            let target = format!("deployment/{}", spec.name);
            self.run(&self.command("rollout", &["restart", &target]), None)
                .await?;
        }
        Ok(Applied::Created)
    }

    #[cfg_attr(test, mutants::skip)]
    async fn stop(&self, spec: &ServiceSpec) -> Result<(), RuntimeError> {
        let target = format!("deployment/{}", spec.name);
        self.run(&self.command("scale", &[&target, "--replicas=0"]), None)
            .await
            .map(drop)
    }

    #[cfg_attr(test, mutants::skip)]
    async fn remove(&self, spec: &ServiceSpec) -> Result<(), RuntimeError> {
        let selector = format!("{NAME_LABEL}={}", spec.name);
        let command = self.command(
            "delete",
            &[
                "deployment,service,secret",
                "-l",
                &selector,
                "--ignore-not-found",
            ],
        );
        self.run(&command, None).await.map(drop)
    }

    #[cfg_attr(test, mutants::skip)]
    async fn health(&self, spec: &ServiceSpec) -> Result<Health, RuntimeError> {
        Ok(health(self.deployment(&spec.name).await?.as_ref()))
    }

    #[cfg_attr(test, mutants::skip)]
    async fn exec(
        &self,
        target: Target<'_>,
        argv: &[&str],
        input: Option<&[u8]>,
    ) -> Result<Output, RuntimeError> {
        let rest = exec_command(target, input);
        let mut command =
            self.command("exec", &rest.iter().map(String::as_str).collect::<Vec<_>>());
        command.extend(args(argv.iter().copied()));
        self.output(&command, input).await
    }

    #[cfg_attr(test, mutants::skip)]
    async fn logs(&self, target: Target<'_>, lines: u32) -> String {
        let deployment = format!("deployment/{}", target.service);
        let tail_lines = format!("--tail={lines}");
        let command = self.command("logs", &[&deployment, "-c", target.container, &tail_lines]);
        match self.output(&command, None).await {
            Ok(out) => log_text(&out.stdout, &out.stderr),
            Err(error) => error.chain(),
        }
    }

    /// Pulls with `k3s crictl` when the daemon runs on a K3s node with access to its containerd;
    /// elsewhere the node pulls the image when the pod starts.
    #[cfg_attr(test, mutants::skip)]
    async fn ensure_image(&self, image: &str) -> Result<ImageState, RuntimeError> {
        let inspect = args(["crictl", "inspecti", "--quiet", image]);
        let present = output(&self.program, &inspect, None, SHORT).await;
        if present.is_ok_and(|out| out.success()) {
            return Ok(ImageState::Present);
        }
        info!(image, "pulling on the K3s node");
        let pull = args(["crictl", "pull", image]);
        let pulled = output(&self.program, &pull, None, PULL).await;
        Ok(pulled_state(image, pulled))
    }

    #[cfg_attr(test, mutants::skip)]
    async fn endpoints(&self, spec: &ServiceSpec) -> Result<Vec<Endpoint>, RuntimeError> {
        self.ensure_namespace().await?;
        self.apply(
            service(spec, &self.namespace, self.access)
                .into_iter()
                .collect(),
        )
        .await?;
        let found = self.service(&spec.name).await?;
        service_endpoints(&found, &spec.name, self.access, self.node_address)
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use omz_core::config::{Access, Secret};
    use serde_json::json;

    use super::{
        Deployment, K3s, K3sSettings, Service, claim, deployment, exec_command, health, keep,
        namespace, parse_optional, pulled_state, secret, service, service_endpoints,
    };
    use crate::command::Output;
    use crate::spec::{
        Container, HostAlias, HostPort, Mount, Port, Probe, Protocol, ServiceSpec, Target, Volume,
    };
    use crate::{Health, ImageState, Policy, RuntimeError};

    fn chat() -> ServiceSpec {
        let mut app = Container::new("chat", "registry.example/chat:1");
        app.args = vec!["app:run".to_owned()];
        app.env = vec![("MODE".to_owned(), "x".to_owned())];
        app.secret_env = vec![("KEY".to_owned(), Secret::new("k3y"))];
        app.mounts = vec![Mount {
            volume: "omz-chat-data".to_owned(),
            path: "/data".to_owned(),
        }];
        app.readiness = Some(Probe::Tcp { port: 80 });
        app.memory_mib = Some(4096);
        let mut cache = Container::new("chat-cache", "registry.example/cache:1");
        cache.secret_env = vec![("KEY".to_owned(), Secret::new("other"))];
        cache.readiness = Some(Probe::Http {
            port: 8080,
            path: "/ready".to_owned(),
        });
        ServiceSpec {
            name: "omz-chat".to_owned(),
            hostname: Some("omz-chat".to_owned()),
            containers: vec![app, cache],
            ports: vec![Port {
                name: "http".to_owned(),
                port: 80,
            }],
            volumes: vec![Volume {
                name: "omz-chat-data".to_owned(),
                size_gib: 20,
            }],
            host_aliases: vec![HostAlias {
                ip: "192.0.2.5".parse().unwrap(),
                hostnames: vec!["host.containers.internal".to_owned()],
            }],
        }
    }

    fn backend(access: Access) -> K3s {
        K3s::new(K3sSettings {
            program: PathBuf::from("k3s"),
            config: PathBuf::from("/etc/k.yaml"),
            namespace: "team".to_owned(),
            access,
            node_address: "192.0.2.10".parse().unwrap(),
            storage_class: Some("local-path".to_owned()),
        })
    }

    #[test]
    fn host_ports_take_the_same_port_on_the_node() {
        let mut spec = chat();
        let mut media = Container::new("media", "registry.example/media:1");
        media.host_ports = vec![
            HostPort {
                port: 10000,
                protocol: Protocol::Udp,
            },
            HostPort {
                port: 3478,
                protocol: Protocol::Tcp,
            },
        ];
        spec.containers.push(media);
        let made = deployment(&spec, "fp", "team");
        let pod = &made["spec"]["template"]["spec"];
        assert_eq!(
            pod["containers"][2]["ports"],
            json!([
                {"containerPort": 10000, "hostPort": 10000, "protocol": "UDP"},
                {"containerPort": 3478, "hostPort": 3478, "protocol": "TCP"},
            ])
        );
        assert!(pod["containers"][0].get("ports").is_none());
    }

    #[test]
    fn the_deployment_keeps_entrypoints_and_one_copy() {
        let made = deployment(&chat(), "fp", "team");
        assert_eq!(made["metadata"]["name"], "omz-chat");
        assert_eq!(made["metadata"]["namespace"], "team");
        assert_eq!(made["metadata"]["annotations"]["omzero.io/spec"], "fp");
        let spec = &made["spec"];
        assert_eq!(spec["replicas"], 1);
        assert_eq!(spec["strategy"]["type"], "Recreate");
        assert_eq!(
            spec["selector"]["matchLabels"]["omzero.io/service"],
            "omz-chat"
        );
        let template = &spec["template"];
        assert_eq!(
            template["metadata"]["labels"]["omzero.io/service"],
            "omz-chat"
        );
        assert_eq!(
            template["metadata"]["labels"]["omzero.io/managed-by"],
            "omzero"
        );
        assert_eq!(template["metadata"]["annotations"]["omzero.io/spec"], "fp");
        let pod = &template["spec"];
        assert_eq!(pod["enableServiceLinks"], false);
        assert_eq!(pod["hostname"], "omz-chat");
        assert_eq!(
            pod["hostAliases"],
            json!([{"ip": "192.0.2.5", "hostnames": ["host.containers.internal"]}])
        );
        assert_eq!(
            pod["volumes"],
            json!([{"name": "omz-chat-data", "persistentVolumeClaim": {"claimName": "omz-chat-data"}}])
        );
        assert!(!made.to_string().contains("k3y"));
    }

    #[test]
    fn containers_keep_their_entrypoint_and_read_secrets_from_the_secret() {
        let made = deployment(&chat(), "fp", "team");
        let pod = &made["spec"]["template"]["spec"];
        let app = &pod["containers"][0];
        assert_eq!(app["name"], "chat");
        assert_eq!(app["image"], "registry.example/chat:1");
        assert_eq!(app["imagePullPolicy"], "IfNotPresent");
        assert_eq!(app["args"], json!(["app:run"]));
        assert!(app.get("command").is_none());
        assert_eq!(
            app["env"],
            json!([
                {"name": "MODE", "value": "x"},
                {"name": "KEY", "valueFrom": {"secretKeyRef": {"name": "omz-chat-env", "key": "chat.KEY"}}},
            ])
        );
        assert_eq!(
            app["volumeMounts"],
            json!([{"name": "omz-chat-data", "mountPath": "/data"}])
        );
        assert_eq!(
            app["readinessProbe"],
            json!({"tcpSocket": {"port": 80}, "periodSeconds": 5, "timeoutSeconds": 3, "failureThreshold": 3})
        );
        assert_eq!(
            app["resources"],
            json!({"limits": {"memory": "4096Mi"}, "requests": {"memory": "1024Mi"}})
        );
        let cache = &pod["containers"][1];
        assert_eq!(
            cache["readinessProbe"]["httpGet"],
            json!({"path": "/ready", "port": 8080})
        );
        for missing in ["args", "volumeMounts", "resources"] {
            assert!(cache.get(missing).is_none(), "{missing}");
        }
    }

    #[test]
    fn a_bare_service_has_no_optional_fields() {
        let mut spec = chat();
        spec.hostname = None;
        spec.host_aliases.clear();
        spec.volumes.clear();
        spec.ports.clear();
        spec.containers = vec![Container::new("one", "registry.example/one:1")];
        let made = deployment(&spec, "fp", "team");
        let pod = &made["spec"]["template"]["spec"];
        for missing in ["hostname", "hostAliases", "volumes"] {
            assert!(pod.get(missing).is_none(), "{missing}");
        }
        assert!(pod["containers"][0].get("env").is_none());
        assert!(secret(&spec, "team").is_none());
        assert!(service(&spec, "team", Access::ClusterIp).is_none());
        let mut tiny = Container::new("tiny", "registry.example/tiny:1");
        tiny.memory_mib = Some(2);
        spec.containers = vec![tiny];
        let made = deployment(&spec, "fp", "team");
        assert_eq!(
            made["spec"]["template"]["spec"]["containers"][0]["resources"]["requests"]["memory"],
            "1Mi"
        );
    }

    #[test]
    fn secrets_are_keyed_by_container_and_encoded() {
        let made = secret(&chat(), "team").unwrap();
        assert_eq!(made["kind"], "Secret");
        assert_eq!(made["metadata"]["name"], "omz-chat-env");
        assert_eq!(made["metadata"]["namespace"], "team");
        assert_eq!(made["metadata"]["labels"]["omzero.io/service"], "omz-chat");
        assert_eq!(made["type"], "Opaque");
        assert_eq!(
            made["data"],
            json!({"chat.KEY": "azN5", "chat-cache.KEY": "b3RoZXI="})
        );
    }

    #[test]
    fn claims_and_services_follow_the_settings() {
        let with_class = claim("omz-chat-data", 20, "team", Some("local-path"));
        assert_eq!(with_class["kind"], "PersistentVolumeClaim");
        assert_eq!(
            with_class["spec"],
            json!({"accessModes": ["ReadWriteOnce"], "resources": {"requests": {"storage": "20Gi"}}, "storageClassName": "local-path"})
        );
        assert!(
            claim("x", 1, "team", None)["spec"]
                .get("storageClassName")
                .is_none()
        );
        let cluster = service(&chat(), "team", Access::ClusterIp).unwrap();
        assert_eq!(cluster["spec"]["type"], "ClusterIP");
        assert_eq!(
            cluster["spec"]["selector"],
            json!({"omzero.io/service": "omz-chat"})
        );
        assert_eq!(
            cluster["spec"]["ports"],
            json!([{"name": "http", "port": 80, "targetPort": 80, "protocol": "TCP"}])
        );
        let node = service(&chat(), "team", Access::NodePort).unwrap();
        assert_eq!(node["spec"]["type"], "NodePort");
    }

    #[test]
    fn manifests_list_secret_claims_service_then_deployment() {
        let kinds: Vec<String> = backend(Access::ClusterIp)
            .manifests(&chat(), "fp")
            .iter()
            .map(|item| item["kind"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(
            kinds,
            ["Secret", "PersistentVolumeClaim", "Service", "Deployment"]
        );
        let items = backend(Access::ClusterIp).manifests(&chat(), "fp");
        assert_eq!(items[1]["spec"]["storageClassName"], "local-path");
        let own = backend(Access::ClusterIp).namespace_manifest();
        assert_eq!(own["kind"], "Namespace");
        assert_eq!(own["metadata"]["name"], "team");
    }

    #[test]
    fn commands_name_the_cluster_and_namespace_after_the_subcommand() {
        let k3s = backend(Access::ClusterIp);
        assert_eq!(k3s.namespace(), "team");
        assert_eq!(
            k3s.command("get", &["deployment", "x"]),
            [
                "kubectl",
                "get",
                "--kubeconfig",
                "/etc/k.yaml",
                "--namespace",
                "team",
                "deployment",
                "x"
            ]
        );
        let target = Target {
            service: "omz-chat",
            container: "chat",
        };
        assert_eq!(
            exec_command(target, Some(b"x")),
            ["-i", "deployment/omz-chat", "-c", "chat", "--"]
        );
        assert_eq!(
            exec_command(target, None),
            ["deployment/omz-chat", "-c", "chat", "--"]
        );
        assert_eq!(
            k3s.cluster_command(&["get", "namespace"]),
            ["kubectl", "get", "namespace", "--kubeconfig", "/etc/k.yaml"]
        );
        assert_eq!(namespace("team")["metadata"]["name"], "team");
        assert_eq!(namespace("team")["kind"], "Namespace");
    }

    fn found(text: &str) -> Deployment {
        parse_optional(text, "k3s kubectl get").unwrap().unwrap()
    }

    #[test]
    fn deployments_read_back_into_health_and_keep_decisions() {
        assert!(parse_optional("  ", "k3s kubectl get").unwrap().is_none());
        assert!(parse_optional("{", "k3s kubectl get").is_err());
        let ready = found(
            r#"{"metadata":{"annotations":{"omzero.io/spec":"fp"}},"spec":{"replicas":1},"status":{"readyReplicas":1}}"#,
        );
        let starting = found(r#"{"metadata":{},"spec":{"replicas":1},"status":{}}"#);
        let stopped = found(
            r#"{"metadata":{"annotations":{"omzero.io/spec":"fp"}},"spec":{"replicas":0},"status":{}}"#,
        );
        assert_eq!(health(None), Health::Missing);
        assert_eq!(health(Some(&ready)), Health::Ready);
        assert_eq!(health(Some(&starting)), Health::Starting);
        assert_eq!(health(Some(&stopped)), Health::Stopped);
    }

    #[test]
    fn only_a_running_deployment_with_the_same_spec_is_kept() {
        let ready = found(
            r#"{"metadata":{"annotations":{"omzero.io/spec":"fp"}},"spec":{"replicas":1},"status":{"readyReplicas":1}}"#,
        );
        let starting = found(r#"{"metadata":{},"spec":{"replicas":1},"status":{}}"#);
        let stopped = found(
            r#"{"metadata":{"annotations":{"omzero.io/spec":"fp"}},"spec":{"replicas":0},"status":{}}"#,
        );
        assert!(!keep(None, "fp", Policy::IfStopped));
        assert!(keep(Some(&ready), "fp", Policy::IfStopped));
        assert!(keep(Some(&starting), "fp", Policy::IfStopped));
        assert!(!keep(Some(&stopped), "fp", Policy::IfStopped));
        assert!(keep(Some(&ready), "fp", Policy::IfChanged));
        assert!(!keep(Some(&ready), "other", Policy::IfChanged));
        assert!(!keep(Some(&starting), "fp", Policy::IfChanged));
        assert!(!keep(Some(&stopped), "fp", Policy::IfChanged));
        assert!(!keep(Some(&ready), "fp", Policy::Always));
    }

    #[test]
    fn only_a_successful_pull_counts_as_pulled() {
        let out = |code| Output {
            code: Some(code),
            stdout: Vec::new(),
            stderr: b"permission denied".to_vec(),
        };
        assert_eq!(pulled_state("i:1", Ok(out(0))), ImageState::Pulled);
        assert_eq!(pulled_state("i:1", Ok(out(1))), ImageState::ByCluster);
        let timeout = RuntimeError::Timeout {
            command: "k3s crictl pull".to_owned(),
            seconds: 1,
        };
        assert_eq!(pulled_state("i:1", Err(timeout)), ImageState::ByCluster);
    }

    #[test]
    fn services_give_cluster_or_node_endpoints() {
        let read: Service = serde_json::from_value(json!({"spec": {
            "clusterIP": "10.43.0.12",
            "ports": [{"name": "http", "port": 80, "nodePort": 30080}, {"name": "admin", "port": 9000, "nodePort": 30900}],
        }}))
        .unwrap();
        let node = "192.0.2.10".parse().unwrap();
        let cluster = service_endpoints(&read, "omz-chat", Access::ClusterIp, node).unwrap();
        assert_eq!(
            cluster
                .iter()
                .map(|e| (e.name.as_str(), e.addr.to_string()))
                .collect::<Vec<_>>(),
            [
                ("http", "10.43.0.12:80".to_owned()),
                ("admin", "10.43.0.12:9000".to_owned())
            ]
        );
        let nodes = service_endpoints(&read, "omz-chat", Access::NodePort, node).unwrap();
        assert_eq!(
            nodes.iter().map(|e| e.addr.to_string()).collect::<Vec<_>>(),
            ["192.0.2.10:30080", "192.0.2.10:30900"]
        );
        let bare: Service = serde_json::from_value(
            json!({"spec": {"clusterIP": "None", "ports": [{"name": "http", "port": 80}]}}),
        )
        .unwrap();
        assert!(service_endpoints(&bare, "omz-chat", Access::ClusterIp, node).is_err());
        assert!(service_endpoints(&bare, "omz-chat", Access::NodePort, node).is_err());
    }
}
