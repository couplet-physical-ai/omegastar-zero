//! What a service is, independent of the runtime that runs it.

use std::net::IpAddr;

use omz_core::config::Secret;
use serde::{Serialize, Serializer};
use sha2::{Digest, Sha256};

/// A group of containers that share one network namespace and start and stop together:
/// a podman pod (or a lone container) or a K3s Deployment with one replica.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ServiceSpec {
    /// The pod, Deployment, Service and Secret name, such as `omz-chat`.
    pub name: String,
    /// The hostname the containers see; the runtime's default when unset.
    pub hostname: Option<String>,
    /// Podman only: share the host's network instead of a pod network. K3s always uses the pod network.
    pub host_network: bool,
    pub containers: Vec<Container>,
    /// The ports other programs reach the service on.
    pub ports: Vec<Port>,
    /// Named volumes or claims that outlive the containers.
    pub volumes: Vec<Volume>,
    /// Extra `/etc/hosts` entries.
    pub host_aliases: Vec<HostAlias>,
}

/// One container of a service.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Container {
    /// Short name, unique in the service: the K3s container name; podman names it `omz-<name>`.
    pub name: String,
    pub image: String,
    /// Arguments to the image's entrypoint, which is kept.
    pub args: Vec<String>,
    /// Environment that may show up in the runtime's view of the container.
    pub env: Vec<(String, String)>,
    /// Environment kept out of command lines and manifests: a 0600 env file or a K3s Secret.
    #[serde(serialize_with = "digests")]
    pub secret_env: Vec<(String, Secret)>,
    pub mounts: Vec<Mount>,
    pub readiness: Option<Probe>,
    /// Memory limit in MiB.
    pub memory_mib: Option<u32>,
    /// Podman only: the open-file limit, soft and hard.
    pub nofile: Option<(u64, u64)>,
    /// Ports the container takes on every address of the host, such as media over UDP that no proxy carries.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub host_ports: Vec<HostPort>,
}

/// A port published on every address of the host, outside any proxy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct HostPort {
    /// The same number inside the container and on the host.
    pub port: u16,
    pub protocol: Protocol,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    Tcp,
    Udp,
}

impl Protocol {
    /// `tcp` or `udp`, as podman writes it.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tcp => "tcp",
            Self::Udp => "udp",
        }
    }
}

/// A volume mounted into a container.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Mount {
    pub volume: String,
    pub path: String,
}

/// Storage that outlives the containers: a podman named volume or a K3s volume claim.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Volume {
    pub name: String,
    /// What the claim asks for, in GiB; podman volumes grow as needed.
    pub size_gib: u32,
}

/// A port of the service.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Port {
    /// Lowercase name, such as `http`.
    pub name: String,
    /// The port the container listens on, and the K3s Service port.
    pub port: u16,
    /// Podman pod network only: the loopback port the pod publishes it on.
    pub host_port: Option<u16>,
}

/// How the runtime tells a container is ready.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub enum Probe {
    Http { port: u16, path: String },
    Tcp { port: u16 },
}

/// An extra `/etc/hosts` line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HostAlias {
    pub ip: IpAddr,
    pub hostnames: Vec<String>,
}

/// A container of a running service, for `exec` and `logs`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Target<'a> {
    /// The service name.
    pub service: &'a str,
    /// The container's short name.
    pub container: &'a str,
}

/// Serializes secret values as their SHA-256, so a fingerprint changes when one does without holding it.
fn digests<S: Serializer>(pairs: &[(String, Secret)], serializer: S) -> Result<S::Ok, S::Error> {
    let hashed: Vec<(&str, String)> = pairs
        .iter()
        .map(|(key, value)| {
            (
                key.as_str(),
                hex::encode(Sha256::digest(value.expose().as_bytes())),
            )
        })
        .collect();
    hashed.serialize(serializer)
}

impl ServiceSpec {
    /// A digest of everything in the spec, secrets included through their own digests.
    /// Runtimes label what they create with it, to tell whether a running service matches.
    pub fn fingerprint(&self) -> String {
        let text = serde_json::to_string(self).unwrap_or_default();
        hex::encode(Sha256::digest(text.as_bytes()))
    }

    /// Every image the service runs.
    pub fn images(&self) -> impl Iterator<Item = &str> {
        self.containers
            .iter()
            .map(|container| container.image.as_str())
    }
}

impl Container {
    /// A container with only a name and an image.
    pub fn new(name: &str, image: &str) -> Self {
        Self {
            name: name.to_owned(),
            image: image.to_owned(),
            args: Vec::new(),
            env: Vec::new(),
            secret_env: Vec::new(),
            mounts: Vec::new(),
            readiness: None,
            memory_mib: None,
            nofile: None,
            host_ports: Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use omz_core::config::Secret;

    use super::{Container, HostPort, Protocol, ServiceSpec};

    fn spec(secret: &str) -> ServiceSpec {
        let mut container = Container::new("app", "registry.example/app:1");
        container.secret_env = vec![("TOKEN".to_owned(), Secret::new(secret))];
        ServiceSpec {
            name: "omz-app".to_owned(),
            hostname: None,
            host_network: false,
            containers: vec![container],
            ports: Vec::new(),
            volumes: Vec::new(),
            host_aliases: Vec::new(),
        }
    }

    #[test]
    fn the_fingerprint_follows_every_field_but_never_holds_a_secret() {
        let one = spec("hunter2");
        let print = one.fingerprint();
        assert_eq!(print.len(), 64);
        assert_eq!(print, spec("hunter2").fingerprint());
        assert_ne!(print, spec("hunter3").fingerprint());
        let mut moved = spec("hunter2");
        moved.hostname = Some("omz-app".to_owned());
        assert_ne!(print, moved.fingerprint());
        let text = serde_json::to_string(&one).unwrap();
        assert!(!text.contains("hunter2"), "{text}");
        assert_eq!(one.images().collect::<Vec<_>>(), ["registry.example/app:1"]);
    }

    #[test]
    fn host_ports_change_the_fingerprint_only_when_set() {
        let plain = spec("hunter2");
        let text = serde_json::to_string(&plain).unwrap();
        assert!(!text.contains("host_ports"), "{text}");
        let mut media = spec("hunter2");
        if let Some(container) = media.containers.first_mut() {
            container.host_ports = vec![HostPort {
                port: 10000,
                protocol: Protocol::Udp,
            }];
        }
        assert_ne!(plain.fingerprint(), media.fingerprint());
        let text = serde_json::to_string(&media).unwrap();
        assert!(
            text.contains(r#""host_ports":[{"port":10000,"protocol":"udp"}]"#),
            "{text}"
        );
        assert_eq!(Protocol::Tcp.as_str(), "tcp");
        assert_eq!(Protocol::Udp.as_str(), "udp");
    }
}
