use std::net::{AddrParseError, IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::{env, fmt, fs, io};

use serde::Deserialize;

use crate::acme::Acme;
use toml::de;

pub const DEFAULT_PATH: &str = "/etc/omegastar-zero/server.toml";
const DEFAULT_DATA_DIR: &str = "/var/lib/omegastar-zero";

/// The daemon's configuration: `server.toml` first, then `OMZ_*` environment overrides.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub listen: SocketAddr,
    /// PEM certificate chain; when unset with `tls_key`, a self-signed pair lives in `data_dir/tls`.
    pub tls_cert: Option<PathBuf>,
    pub tls_key: Option<PathBuf>,
    pub database_url: Option<Secret>,
    pub setup_token: Option<Secret>,
    /// Public DNS name; unset means the server is reached by IP with a pinned certificate.
    pub domain: Option<String>,
    pub data_dir: PathBuf,
    /// Built web app to serve at `/`; unset serves the API only.
    pub web_dir: Option<PathBuf>,
    pub keycloak: Service,
    pub vault: Service,
    pub zulip: Service,
    pub acme: Acme,
    /// Where the bundled services run: podman on this machine, or a namespace of a K3s cluster.
    pub runtime: Runtime,
    /// The push bouncer Zulip calls, which the daemon serves.
    pub bouncer: Bouncer,
    /// How service modules and engines reach the daemon.
    pub services: Services,
}

/// Which container runtime runs the bundled services.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeKind {
    /// Rootful podman on the daemon's machine.
    #[default]
    Podman,
    /// A namespace of a K3s cluster, managed through the `k3s` executable.
    K3s,
}

/// The K3s cluster's credentials file when `k3s_config` is unset.
pub const K3S_CONFIG: &str = "/etc/rancher/k3s/k3s.yaml";
/// K3s's default pod network, which Zulip trusts as proxies when `pod_network` is unset.
pub const K3S_POD_NETWORK: &str = "10.42.0.0/16";
/// Keycloak's readiness URL on podman, on its management port.
pub const KEYCLOAK_HEALTH_URL: &str = "http://127.0.0.1:9180/kc/health/ready";
/// The push bouncer's port.
pub const BOUNCER_PORT: u16 = 7445;
/// The port of the daemon's plain HTTP listener for service modules and engines, when `internal_port` is unset.
pub const INTERNAL_PORT: u16 = 7480;
/// The podman bridge gateway, which containers reach as `host.containers.internal`.
const PODMAN_GATEWAY: [u8; 4] = [10, 88, 0, 1];

/// How the daemon reaches the services in the K3s namespace.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    /// The Services' cluster IPs: the daemon runs in the cluster or on a node that routes the service network.
    #[default]
    ClusterIp,
    /// Node ports on `node_address`, for a daemon outside the cluster; restrict the ports with a firewall.
    NodePort,
}

/// The `[runtime]` section.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Runtime {
    pub kind: RuntimeKind,
    /// K3s: the cluster's credentials file, [`K3S_CONFIG`] when unset.
    pub k3s_config: Option<PathBuf>,
    /// K3s: the namespace the services live in, `omz` when unset.
    pub namespace: Option<String>,
    /// K3s: how the daemon reaches the services.
    pub access: Access,
    /// K3s with `access = "node_port"`: the node address the daemon dials, `127.0.0.1` when unset.
    pub node_address: Option<IpAddr>,
    /// K3s: the daemon's address as pods see it, for Zulip's trusted proxies and the bouncer.
    /// Unset means the machine's first non-virtual IPv4 address.
    pub daemon_address: Option<IpAddr>,
    /// K3s: the pod network, which Zulip trusts as proxies; K3s's default `10.42.0.0/16` when unset.
    pub pod_network: Option<String>,
    /// K3s: the storage class of the volume claims; unset uses the cluster default, `local-path` on K3s.
    pub storage_class: Option<String>,
    /// K3s: the `k3s` executable, `k3s` on the `PATH` when unset.
    pub k3s: Option<PathBuf>,
    /// Keycloak's readiness URL, on its management port; derived from the runtime when unset.
    pub keycloak_health_url: Option<String>,
}

/// The `[bouncer]` section: the push bouncer Zulip calls.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Bouncer {
    /// The address the daemon serves the bouncer on; derived from the runtime when unset.
    pub listen: Option<SocketAddr>,
    /// The bouncer's URL as Zulip reaches it; derived from the runtime when unset.
    pub url: Option<String>,
}

/// The `[services]` section: where service modules and engines reach the daemon.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Services {
    /// The port of the daemon's plain HTTP listener on the loopback, and on K3s also on `daemon_address`.
    /// [`INTERNAL_PORT`] when unset.
    pub internal_port: u16,
}

impl Default for Services {
    fn default() -> Self {
        Self {
            internal_port: INTERNAL_PORT,
        }
    }
}

/// A bundled service reached over the local network, with its admin credentials.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Service {
    pub url: Option<String>,
    pub admin_user: Option<String>,
    pub admin_password: Option<Secret>,
}

/// A credential that never shows up in `Debug` output or logs.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(transparent)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(***)")
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("cannot read {path}")]
    Read {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("invalid config file {path}")]
    Parse {
        path: PathBuf,
        #[source]
        source: de::Error,
    },
    #[error("invalid {var}")]
    Env {
        var: &'static str,
        #[source]
        source: AddrParseError,
    },
    #[error("invalid {var}: {reason}")]
    EnvValue {
        var: &'static str,
        reason: &'static str,
    },
}

impl Default for Config {
    fn default() -> Self {
        Self {
            listen: SocketAddr::from(([0, 0, 0, 0], 7443)),
            tls_cert: None,
            tls_key: None,
            database_url: None,
            setup_token: None,
            domain: None,
            data_dir: PathBuf::from(DEFAULT_DATA_DIR),
            web_dir: None,
            keycloak: Service::default(),
            vault: Service::default(),
            zulip: Service::default(),
            acme: Acme::default(),
            runtime: Runtime::default(),
            bouncer: Bouncer::default(),
            services: Services::default(),
        }
    }
}

impl Config {
    /// Reads `path` (a missing file means all defaults) and applies the process environment.
    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        Self::load_with(path, |var| env::var(var).ok())
    }

    /// Like [`Config::load`], reading overrides from `env` instead of the process environment.
    pub fn load_with(
        path: &Path,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, ConfigError> {
        let text = match fs::read_to_string(path) {
            Ok(text) => text,
            Err(source) if source.kind() == io::ErrorKind::NotFound => String::new(),
            Err(source) => {
                return Err(ConfigError::Read {
                    path: path.to_owned(),
                    source,
                });
            }
        };
        let mut config: Self = toml::from_str(&text).map_err(|source| ConfigError::Parse {
            path: path.to_owned(),
            source,
        })?;
        config.apply_env(env)?;
        Ok(config)
    }

    fn apply_env(&mut self, env: impl Fn(&str) -> Option<String>) -> Result<(), ConfigError> {
        if let Some(listen) = env("OMZ_LISTEN") {
            self.listen = listen.parse().map_err(|source| ConfigError::Env {
                var: "OMZ_LISTEN",
                source,
            })?;
        }
        set_path(&mut self.tls_cert, env("OMZ_TLS_CERT"));
        set_path(&mut self.tls_key, env("OMZ_TLS_KEY"));
        set_secret(&mut self.database_url, env("OMZ_DATABASE_URL"));
        set_secret(&mut self.setup_token, env("OMZ_SETUP_TOKEN"));
        set(&mut self.domain, env("OMZ_DOMAIN"));
        if let Some(dir) = env("OMZ_DATA_DIR") {
            self.data_dir = PathBuf::from(dir);
        }
        set_path(&mut self.web_dir, env("OMZ_WEB_DIR"));
        self.keycloak.apply_env("KEYCLOAK", &env);
        self.vault.apply_env("VAULT", &env);
        self.zulip.apply_env("ZULIP", &env);
        self.acme.apply_env(&env);
        self.runtime.apply_env(&env)?;
        Ok(())
    }
}

impl Runtime {
    fn apply_env(&mut self, env: &impl Fn(&str) -> Option<String>) -> Result<(), ConfigError> {
        if let Some(kind) = env("OMZ_RUNTIME") {
            self.kind = match kind.trim() {
                "podman" => RuntimeKind::Podman,
                "k3s" => RuntimeKind::K3s,
                _ => {
                    return Err(ConfigError::EnvValue {
                        var: "OMZ_RUNTIME",
                        reason: "use podman or k3s",
                    });
                }
            };
        }
        set_path(&mut self.k3s_config, env("OMZ_K3S_CONFIG"));
        set(&mut self.namespace, env("OMZ_NAMESPACE"));
        Ok(())
    }

    /// The K3s namespace, `omz` when unset.
    pub fn namespace(&self) -> &str {
        self.namespace.as_deref().unwrap_or("omz")
    }

    /// The pod network, [`K3S_POD_NETWORK`] when unset.
    pub fn pod_network(&self) -> &str {
        self.pod_network.as_deref().unwrap_or(K3S_POD_NETWORK)
    }

    /// The K3s credentials file, [`K3S_CONFIG`] when unset.
    pub fn k3s_config(&self) -> &Path {
        self.k3s_config
            .as_deref()
            .unwrap_or_else(|| Path::new(K3S_CONFIG))
    }
}

impl Config {
    /// Keycloak's readiness URL: `[runtime] keycloak_health_url`, else [`KEYCLOAK_HEALTH_URL`].
    pub fn keycloak_health_url(&self) -> String {
        self.runtime
            .keycloak_health_url
            .clone()
            .unwrap_or_else(|| KEYCLOAK_HEALTH_URL.to_owned())
    }

    /// Where the push bouncer listens: `[bouncer] listen`, else the podman bridge gateway,
    /// or on K3s the daemon's address. Without one, every address.
    pub fn bouncer_listen(&self) -> SocketAddr {
        self.bouncer.listen.unwrap_or_else(|| {
            let ip = match self.runtime.kind {
                RuntimeKind::Podman => IpAddr::from(PODMAN_GATEWAY),
                RuntimeKind::K3s => self
                    .runtime
                    .daemon_address
                    .unwrap_or(IpAddr::from([0, 0, 0, 0])),
            };
            SocketAddr::new(ip, BOUNCER_PORT)
        })
    }

    /// The push bouncer's URL as Zulip reaches it: `[bouncer] url`, else `host.containers.internal`, which podman
    /// provides and the K3s chat pod gets as a host alias for the daemon's address.
    pub fn bouncer_url(&self) -> String {
        self.bouncer
            .url
            .clone()
            .unwrap_or_else(|| format!("http://host.containers.internal:{BOUNCER_PORT}"))
    }
}

impl Service {
    fn apply_env(&mut self, name: &str, env: &impl Fn(&str) -> Option<String>) {
        set(&mut self.url, env(&format!("OMZ_{name}_URL")));
        set(&mut self.admin_user, env(&format!("OMZ_{name}_ADMIN_USER")));
        set_secret(
            &mut self.admin_password,
            env(&format!("OMZ_{name}_ADMIN_PASSWORD")),
        );
    }
}

fn set(field: &mut Option<String>, value: Option<String>) {
    if value.is_some() {
        *field = value;
    }
}

fn set_path(field: &mut Option<PathBuf>, value: Option<String>) {
    if let Some(value) = value {
        *field = Some(PathBuf::from(value));
    }
}

fn set_secret(field: &mut Option<Secret>, value: Option<String>) {
    if let Some(value) = value {
        *field = Some(Secret(value));
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::io::Write;
    use std::path::{Path, PathBuf};

    use super::{Access, Config, ConfigError, RuntimeKind, Secret};

    fn file(text: &str) -> tempfile::NamedTempFile {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(text.as_bytes()).unwrap();
        file
    }

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |key| map.get(key).cloned()
    }

    #[test]
    fn missing_file_gives_defaults() {
        let config = Config::load(Path::new("/nonexistent/omz/server.toml")).unwrap();
        assert_eq!(config, Config::default());
    }

    #[test]
    fn file_values_are_read() {
        let file = file(
            r#"
            listen = "127.0.0.1:9000"
            database_url = "postgres://db/omz"
            domain = "work.example.com"
            data_dir = "/srv/omz"
            [keycloak]
            url = "http://127.0.0.1:8080"
            admin_user = "admin"
            admin_password = "pw"
            "#,
        );
        let config = Config::load(file.path()).unwrap();
        assert_eq!(config.listen.to_string(), "127.0.0.1:9000");
        assert_eq!(config.database_url, Some(Secret::new("postgres://db/omz")));
        assert_eq!(config.domain.as_deref(), Some("work.example.com"));
        assert_eq!(config.data_dir, PathBuf::from("/srv/omz"));
        assert_eq!(
            config.keycloak.url.as_deref(),
            Some("http://127.0.0.1:8080")
        );
        assert_eq!(config.keycloak.admin_user.as_deref(), Some("admin"));
        assert_eq!(
            config.keycloak.admin_password.as_ref().map(Secret::expose),
            Some("pw")
        );
    }

    #[test]
    fn env_overrides_file() {
        let file = file("listen = \"127.0.0.1:9000\"\ndomain = \"a.example.com\"\n");
        let config = Config::load_with(
            file.path(),
            env(&[
                ("OMZ_LISTEN", "127.0.0.1:9100"),
                ("OMZ_TLS_CERT", "/c.pem"),
                ("OMZ_TLS_KEY", "/k.pem"),
                ("OMZ_DATABASE_URL", "postgres://env/omz"),
                ("OMZ_SETUP_TOKEN", "tok"),
                ("OMZ_DOMAIN", "b.example.com"),
                ("OMZ_DATA_DIR", "/data/omz"),
                ("OMZ_WEB_DIR", "/web"),
                ("OMZ_VAULT_URL", "http://vault"),
                ("OMZ_ZULIP_ADMIN_USER", "zadmin"),
                ("OMZ_KEYCLOAK_ADMIN_PASSWORD", "kpw"),
            ]),
        )
        .unwrap();
        assert_eq!(config.listen.to_string(), "127.0.0.1:9100");
        assert_eq!(config.tls_cert, Some(PathBuf::from("/c.pem")));
        assert_eq!(config.tls_key, Some(PathBuf::from("/k.pem")));
        assert_eq!(config.database_url, Some(Secret::new("postgres://env/omz")));
        assert_eq!(config.setup_token, Some(Secret::new("tok")));
        assert_eq!(config.domain.as_deref(), Some("b.example.com"));
        assert_eq!(config.data_dir, PathBuf::from("/data/omz"));
        assert_eq!(config.web_dir, Some(PathBuf::from("/web")));
        assert_eq!(config.vault.url.as_deref(), Some("http://vault"));
        assert_eq!(config.zulip.admin_user.as_deref(), Some("zadmin"));
        assert_eq!(config.keycloak.admin_password, Some(Secret::new("kpw")));
    }

    #[test]
    fn unset_env_keeps_file_values() {
        let file = file("domain = \"a.example.com\"\n[zulip]\nurl = \"http://z\"\n");
        let config = Config::load_with(file.path(), env(&[])).unwrap();
        assert_eq!(config.domain.as_deref(), Some("a.example.com"));
        assert_eq!(config.zulip.url.as_deref(), Some("http://z"));
    }

    #[test]
    fn bad_values_are_errors() {
        for text in ["listen = 7\n", "unknown_key = 1\n"] {
            let bad = file(text);
            assert!(
                matches!(Config::load(bad.path()), Err(ConfigError::Parse { .. })),
                "{text}"
            );
        }
        let empty = file("");
        assert!(matches!(
            Config::load_with(empty.path(), env(&[("OMZ_LISTEN", "nope")])),
            Err(ConfigError::Env {
                var: "OMZ_LISTEN",
                ..
            })
        ));
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(
            Config::load(dir.path()),
            Err(ConfigError::Read { .. })
        ));
    }

    #[test]
    fn runtime_and_bouncer_are_read_and_overridden() {
        let file = file(
            r#"
            [runtime]
            kind = "k3s"
            k3s_config = "/srv/k3s.yaml"
            access = "node_port"
            node_address = "192.0.2.10"
            daemon_address = "192.0.2.5"
            pod_network = "10.244.0.0/16"
            storage_class = "local-path"
            k3s = "/usr/local/bin/k3s"
            keycloak_health_url = "http://192.0.2.10:30900/kc/health/ready"
            [bouncer]
            listen = "192.0.2.5:7445"
            url = "http://192.0.2.5:7445"
            "#,
        );
        let config = Config::load_with(file.path(), env(&[])).unwrap();
        let runtime = &config.runtime;
        assert_eq!(runtime.kind, RuntimeKind::K3s);
        assert_eq!(runtime.k3s_config(), Path::new("/srv/k3s.yaml"));
        assert_eq!(runtime.access, Access::NodePort);
        assert_eq!(runtime.namespace(), "omz");
        assert_eq!(runtime.node_address, Some("192.0.2.10".parse().unwrap()));
        assert_eq!(runtime.daemon_address, Some("192.0.2.5".parse().unwrap()));
        assert_eq!(runtime.pod_network.as_deref(), Some("10.244.0.0/16"));
        assert_eq!(runtime.storage_class.as_deref(), Some("local-path"));
        assert_eq!(runtime.k3s, Some(PathBuf::from("/usr/local/bin/k3s")));
        assert_eq!(
            runtime.keycloak_health_url.as_deref(),
            Some("http://192.0.2.10:30900/kc/health/ready")
        );
        assert_eq!(
            config.bouncer.listen,
            Some("192.0.2.5:7445".parse().unwrap())
        );
        assert_eq!(config.bouncer.url.as_deref(), Some("http://192.0.2.5:7445"));
    }

    #[test]
    fn the_runtime_has_env_overrides_and_podman_defaults() {
        let file = file("[runtime]\nkind = \"k3s\"\n");
        let overridden = Config::load_with(
            file.path(),
            env(&[
                ("OMZ_RUNTIME", "podman"),
                ("OMZ_K3S_CONFIG", "/k"),
                ("OMZ_NAMESPACE", "team"),
            ]),
        )
        .unwrap();
        assert_eq!(overridden.runtime.kind, RuntimeKind::Podman);
        assert_eq!(overridden.runtime.k3s_config(), Path::new("/k"));
        assert_eq!(overridden.runtime.namespace(), "team");
        let back = Config::load_with(file.path(), env(&[("OMZ_RUNTIME", " k3s ")])).unwrap();
        assert_eq!(back.runtime.kind, RuntimeKind::K3s);
        assert_eq!(back.runtime.k3s_config(), Path::new(super::K3S_CONFIG));
        assert_eq!(Config::default().runtime.kind, RuntimeKind::Podman);
        assert_eq!(Config::default().runtime.access, Access::ClusterIp);
    }

    #[test]
    fn derived_urls_and_addresses_follow_the_runtime() {
        let mut config = Config::default();
        assert_eq!(
            config.keycloak_health_url(),
            "http://127.0.0.1:9180/kc/health/ready"
        );
        assert_eq!(config.bouncer_listen().to_string(), "10.88.0.1:7445");
        assert_eq!(config.bouncer_url(), "http://host.containers.internal:7445");
        assert_eq!(config.runtime.pod_network(), "10.42.0.0/16");
        config.runtime.kind = RuntimeKind::K3s;
        assert_eq!(config.bouncer_listen().to_string(), "0.0.0.0:7445");
        config.runtime.daemon_address = Some("192.0.2.5".parse().unwrap());
        assert_eq!(config.bouncer_listen().to_string(), "192.0.2.5:7445");
        config.runtime.pod_network = Some("10.244.0.0/16".to_owned());
        assert_eq!(config.runtime.pod_network(), "10.244.0.0/16");
        config.runtime.keycloak_health_url = Some("http://kc/health".to_owned());
        assert_eq!(config.keycloak_health_url(), "http://kc/health");
        config.bouncer.listen = Some("127.0.0.1:9".parse().unwrap());
        config.bouncer.url = Some("http://bouncer:9".to_owned());
        assert_eq!(config.bouncer_listen().to_string(), "127.0.0.1:9");
        assert_eq!(config.bouncer_url(), "http://bouncer:9");
    }

    #[test]
    fn the_internal_port_is_7480_unless_services_says_otherwise() {
        assert_eq!(Config::default().services.internal_port, 7480);
        let empty = file("[services]\n");
        assert_eq!(
            Config::load(empty.path()).unwrap().services.internal_port,
            7480
        );
        let set = file("[services]\ninternal_port = 7580\n");
        assert_eq!(
            Config::load(set.path()).unwrap().services.internal_port,
            7580
        );
        for text in [
            "[services]\ninternal_port = 70000\n",
            "[services]\nport = 1\n",
        ] {
            let bad = file(text);
            assert!(
                matches!(Config::load(bad.path()), Err(ConfigError::Parse { .. })),
                "{text}"
            );
        }
    }

    #[test]
    fn a_bad_runtime_is_an_error() {
        let empty = file("");
        assert!(matches!(
            Config::load_with(empty.path(), env(&[("OMZ_RUNTIME", "docker")])),
            Err(ConfigError::EnvValue {
                var: "OMZ_RUNTIME",
                ..
            })
        ));
        for text in [
            "[runtime]\nkind = \"docker\"\n",
            "[runtime]\nkind = \"kubernetes\"\n",
            "[runtime]\nzone = 1\n",
            "[bouncer]\nport = 1\n",
        ] {
            let bad = file(text);
            assert!(
                matches!(Config::load(bad.path()), Err(ConfigError::Parse { .. })),
                "{text}"
            );
        }
    }

    #[test]
    fn secrets_stay_out_of_debug_output() {
        let config = Config::load_with(
            Path::new("/nonexistent"),
            env(&[("OMZ_DATABASE_URL", "postgres://u:hunter2@db/omz")]),
        )
        .unwrap();
        let debug = format!("{config:?}");
        assert!(!debug.contains("hunter2"));
        assert!(debug.contains("database_url: Some(Secret(***))"));
        assert_eq!(
            config.database_url.as_ref().map(Secret::expose),
            Some("postgres://u:hunter2@db/omz")
        );
    }
}
