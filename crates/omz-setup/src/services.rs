//! Keycloak, Vaultwarden and the Zulip pod: what they run on podman or K3s, start-up and health checks.

use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};

use omz_core::Config;
use omz_core::config::{RuntimeKind, Secret};
use omz_runtime::{
    Applied, Backend, Container, HostAlias, Mount, Policy, Port, Probe, Runtime, ServiceSpec,
    Target, Volume, ZULIP, images,
};
use reqwest::header::HOST;
use tokio::time::sleep;
use tracing::{info, warn};

use crate::SetupError;
use crate::database::Dsn;
use crate::podman::is_root;
use crate::serverfile::{KEYCLOAK_URL, Secrets, VAULT_URL, ZULIP_URL};

/// The Keycloak service: a lone podman container or a K3s Deployment.
pub const KEYCLOAK_SERVICE: &str = "omz-keycloak";
pub const VAULTWARDEN_SERVICE: &str = "omz-vaultwarden";
/// The chat pod: Zulip with its redis, memcached and rabbitmq, and Zulip's hostname.
pub const CHAT_SERVICE: &str = ZULIP.service;
/// The Zulip server container in the chat pod, which the chat module runs `manage.py` in.
pub const ZULIP_CONTAINER: &str = ZULIP.container;
const VAULT_VOLUME: &str = "omz-vault-data";
const ZULIP_VOLUME: &str = "omz-zulip-data";
/// The name pods reach the daemon by, for the push bouncer; podman provides it, K3s gets a host alias.
const DAEMON_HOST: &str = "host.containers.internal";
const PODMAN_NETWORK: &str = "10.88.0.0/16";

const HEALTH_LIMIT: Duration = Duration::from_secs(900);

/// How the outside world reaches the server: by address and port, or by domain on 443.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Public {
    /// `https://203.0.113.7:7443` or `https://work.example.com`.
    pub(crate) base_url: String,
    /// Zulip's `EXTERNAL_HOST`: `203.0.113.7:7443` or `work.example.com`.
    pub(crate) host: String,
}

impl Public {
    pub(crate) fn new(domain: Option<&str>, address: IpAddr, port: u16) -> Self {
        let host = domain.map_or_else(|| SocketAddr::new(address, port).to_string(), str::to_owned);
        Self {
            base_url: format!("https://{host}"),
            host,
        }
    }
}

/// Everything the containers are configured with.
#[derive(Debug, Clone)]
pub(crate) struct ServiceEnv {
    pub(crate) dsn: Dsn,
    pub(crate) secrets: Secrets,
    pub(crate) keycloak_admin: Secret,
    pub(crate) vault_token: Secret,
    pub(crate) public: Public,
    /// Zulip settings that make the daemon its push notification bouncer.
    pub(crate) push: Vec<(&'static str, String)>,
}

/// What differs between the runtimes inside the services' configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Placement {
    /// Where the services listen: the loopback on podman's host network, every address of a K3s pod.
    bind: &'static str,
    /// Zulip's `LOADBALANCER_IPS`: who may set `X-Forwarded-For`.
    proxies: String,
    /// K3s: the daemon's address, which the chat pod reaches as `host.containers.internal`.
    daemon: Option<IpAddr>,
}

impl Placement {
    pub(crate) fn new(config: &Config) -> Self {
        let runtime = &config.runtime;
        match runtime.kind {
            RuntimeKind::Podman => Self {
                bind: "127.0.0.1",
                proxies: format!("127.0.0.1,{PODMAN_NETWORK}"),
                daemon: None,
            },
            RuntimeKind::K3s => {
                let mut proxies = vec!["127.0.0.1".to_owned(), runtime.pod_network().to_owned()];
                proxies.extend(runtime.daemon_address.map(|ip| ip.to_string()));
                Self {
                    bind: "0.0.0.0",
                    proxies: proxies.join(","),
                    daemon: runtime.daemon_address,
                }
            }
        }
    }
}

fn plain(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect()
}

fn secret(key: &str, value: &str) -> (String, Secret) {
    (key.to_owned(), Secret::new(value))
}

fn port(name: &str, number: u16, host_port: Option<u16>) -> Port {
    Port {
        name: name.to_owned(),
        port: number,
        host_port,
    }
}

fn mount(volume: &str, path: &str) -> Mount {
    Mount {
        volume: volume.to_owned(),
        path: path.to_owned(),
    }
}

/// A service on the host network with its name and ports but no containers yet.
fn shape(name: &str, ports: Vec<Port>) -> ServiceSpec {
    ServiceSpec {
        name: name.to_owned(),
        hostname: None,
        host_network: true,
        containers: Vec::new(),
        ports,
        volumes: Vec::new(),
        host_aliases: Vec::new(),
    }
}

fn keycloak_shape() -> ServiceSpec {
    shape(
        KEYCLOAK_SERVICE,
        vec![port("http", 8180, None), port("management", 9180, None)],
    )
}

fn vaultwarden_shape() -> ServiceSpec {
    shape(VAULTWARDEN_SERVICE, vec![port("http", 8280, None)])
}

fn chat_shape() -> ServiceSpec {
    let mut spec = shape(CHAT_SERVICE, vec![port("http", 80, Some(8380))]);
    spec.host_network = false;
    spec.hostname = Some(CHAT_SERVICE.to_owned());
    spec
}

/// The three services with their names, ports and containers' names and images but no configuration:
/// enough to find where they are reached, read their health and logs.
pub(crate) fn shapes() -> [(Bundled, ServiceSpec); 3] {
    Bundled::ALL.map(|service| (service, service.shape()))
}

pub(crate) fn keycloak(env: &ServiceEnv, at: &Placement) -> ServiceSpec {
    let jdbc = env.dsn.jdbc_url();
    let mut container = Container::new("keycloak", images::KEYCLOAK);
    container.args = vec!["start".to_owned()];
    container.env = plain(&[
        ("KC_DB", "postgres"),
        ("KC_DB_URL", &jdbc),
        ("KC_DB_USERNAME", &env.dsn.user),
        ("KC_DB_SCHEMA", "keycloak"),
        ("KC_HTTP_ENABLED", "true"),
        ("KC_HTTP_HOST", at.bind),
        ("KC_HTTP_PORT", "8180"),
        ("KC_HTTP_RELATIVE_PATH", "/kc"),
        ("KC_HTTP_MANAGEMENT_PORT", "9180"),
        ("KC_HEALTH_ENABLED", "true"),
        ("KC_METRICS_ENABLED", "false"),
        ("KC_PROXY_HEADERS", "xforwarded"),
        ("KC_HOSTNAME_STRICT", "false"),
        ("KC_CACHE", "local"),
        ("KC_BOOTSTRAP_ADMIN_USERNAME", "admin"),
        (
            "JAVA_OPTS_KC_HEAP",
            "-XX:MaxRAMPercentage=70 -XX:InitialRAMPercentage=20",
        ),
    ]);
    container.secret_env = vec![
        secret("KC_DB_PASSWORD", &env.dsn.password),
        secret("KC_BOOTSTRAP_ADMIN_PASSWORD", env.keycloak_admin.expose()),
    ];
    container.readiness = Some(Probe::Http {
        port: 9180,
        path: "/kc/health/ready".to_owned(),
    });
    container.memory_mib = Some(2048);
    let mut spec = keycloak_shape();
    spec.containers = vec![container];
    spec
}

pub(crate) fn vaultwarden(env: &ServiceEnv, at: &Placement) -> ServiceSpec {
    let domain = format!("{}/vault", env.public.base_url);
    let mut container = Container::new("vaultwarden", images::VAULTWARDEN);
    container.env = plain(&[
        ("DATABASE_MAX_CONNS", "5"),
        ("ROCKET_ADDRESS", at.bind),
        ("ROCKET_PORT", "8280"),
        ("DOMAIN", &domain),
        ("SIGNUPS_ALLOWED", "false"),
        ("INVITATIONS_ALLOWED", "true"),
        ("WEB_VAULT_ENABLED", "true"),
        ("SHOW_PASSWORD_HINT", "false"),
        ("IP_HEADER", "X-Forwarded-For"),
        ("LOG_LEVEL", "info"),
    ]);
    container.secret_env = vec![
        secret("DATABASE_URL", &env.dsn.vaultwarden_url()),
        secret("ADMIN_TOKEN", env.vault_token.expose()),
    ];
    container.mounts = vec![mount(VAULT_VOLUME, "/data")];
    container.readiness = Some(Probe::Http {
        port: 8280,
        path: "/vault/alive".to_owned(),
    });
    container.memory_mib = Some(512);
    let mut spec = vaultwarden_shape();
    spec.containers = vec![container];
    spec.volumes = vec![Volume {
        name: VAULT_VOLUME.to_owned(),
        size_gib: 5,
    }];
    spec
}

const REDIS_SCRIPT: &str = r#"printf "bind 127.0.0.1\nrequirepass %s\nsave \"\"\nappendonly no\n" "$REDIS_PASSWORD" > /etc/redis.conf; exec redis-server /etc/redis.conf"#;
const MEMCACHED_SCRIPT: &str = r#"echo "mech_list: plain" > "$SASL_CONF_PATH"; echo "zulip@$HOSTNAME:$MEMCACHED_PASSWORD" > "$MEMCACHED_SASL_PWDB"; echo "zulip@localhost:$MEMCACHED_PASSWORD" >> "$MEMCACHED_SASL_PWDB"; exec memcached -S -l 127.0.0.1 -m 128"#;

fn shell(script: &str) -> Vec<String> {
    vec!["sh".to_owned(), "-euc".to_owned(), script.to_owned()]
}

/// Zulip's caches, which it reaches on the pod's loopback.
fn chat_caches(secrets: &Secrets) -> [Container; 3] {
    let mut redis = Container::new("zulip-redis", images::REDIS);
    redis.args = shell(REDIS_SCRIPT);
    redis.secret_env = vec![secret("REDIS_PASSWORD", &secrets.redis_password)];
    redis.memory_mib = Some(256);
    let mut memcached = Container::new("zulip-memcached", images::MEMCACHED);
    memcached.args = shell(MEMCACHED_SCRIPT);
    memcached.env = plain(&[
        ("SASL_CONF_PATH", "/home/memcache/memcached.conf"),
        ("MEMCACHED_SASL_PWDB", "/home/memcache/memcached-sasl-db"),
    ]);
    memcached.secret_env = vec![secret("MEMCACHED_PASSWORD", &secrets.memcached_password)];
    memcached.memory_mib = Some(256);
    let mut rabbitmq = Container::new("zulip-rabbitmq", images::RABBITMQ);
    rabbitmq.env = plain(&[
        ("RABBITMQ_DEFAULT_USER", "zulip"),
        ("RABBITMQ_NODENAME", "rabbit@localhost"),
    ]);
    rabbitmq.secret_env = vec![secret("RABBITMQ_DEFAULT_PASS", &secrets.rabbitmq_password)];
    rabbitmq.memory_mib = Some(512);
    [redis, memcached, rabbitmq]
}

fn zulip_server(env: &ServiceEnv, at: &Placement) -> Container {
    let secrets = &env.secrets;
    let port = env.dsn.port.to_string();
    let sslmode = env.dsn.sslmode.as_deref().unwrap_or("prefer");
    let custom = r#"import os; os.environ["PGOPTIONS"] = "-c search_path=zulip,public""#;
    let mut container = Container::new(ZULIP_CONTAINER, images::ZULIP);
    container.env = plain(&[
        ("DB_HOST", env.dsn.host.as_str()),
        ("DB_HOST_PORT", &port),
        ("DB_NAME", &env.dsn.database),
        ("DB_USER", &env.dsn.user),
        ("REMOTE_POSTGRES_SSLMODE", sslmode),
        ("PGOPTIONS", "-c search_path=zulip,public"),
        ("ZULIP_CUSTOM_SETTINGS", custom),
        ("SETTING_RABBITMQ_HOST", "127.0.0.1"),
        ("SETTING_REDIS_HOST", "127.0.0.1"),
        ("SETTING_MEMCACHED_LOCATION", "127.0.0.1:11211"),
        ("SETTING_EXTERNAL_HOST", &env.public.host),
        ("SETTING_ZULIP_ADMINISTRATOR", "admin@example.com"),
        ("SETTING_FAKE_EMAIL_DOMAIN", "chat.omz.invalid"),
        ("SETTING_EMAIL_HOST", ""),
        ("ZULIP_AUTH_BACKENDS", "EmailAuthBackend"),
        ("DISABLE_HTTPS", "True"),
        ("SSL_CERTIFICATE_GENERATION", "self-signed"),
        ("LOADBALANCER_IPS", &at.proxies),
        ("TRUST_GATEWAY_IP", "True"),
        ("QUEUE_WORKERS_MULTIPROCESS", "False"),
        ("AUTO_BACKUP_ENABLED", "False"),
    ]);
    container.secret_env = vec![
        secret("SECRETS_postgres_password", &env.dsn.password),
        secret("SECRETS_rabbitmq_password", &secrets.rabbitmq_password),
        secret("SECRETS_redis_password", &secrets.redis_password),
        secret("SECRETS_memcached_password", &secrets.memcached_password),
        secret("SECRETS_secret_key", &secrets.zulip_key),
    ];
    for (key, value) in &env.push {
        if key.starts_with("SECRETS_") {
            container.secret_env.push(secret(key, value));
        } else {
            container.env.push(((*key).to_owned(), value.clone()));
        }
    }
    container.mounts = vec![mount(ZULIP_VOLUME, "/data")];
    container.readiness = Some(Probe::Tcp { port: 80 });
    container.memory_mib = Some(4096);
    container.nofile = Some((1_000_000, 1_048_576));
    container
}

/// The chat pod: the caches first, then Zulip, under the hostname `omz-chat`.
pub(crate) fn chat(env: &ServiceEnv, at: &Placement) -> ServiceSpec {
    let mut spec = chat_shape();
    spec.containers = chat_caches(&env.secrets).into();
    spec.containers.push(zulip_server(env, at));
    spec.volumes = vec![Volume {
        name: ZULIP_VOLUME.to_owned(),
        size_gib: 20,
    }];
    spec.host_aliases = at
        .daemon
        .map(|ip| HostAlias {
            ip,
            hostnames: vec![DAEMON_HOST.to_owned()],
        })
        .into_iter()
        .collect();
    spec
}

/// One of the bundled services.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Bundled {
    Keycloak,
    Vaultwarden,
    Zulip,
}

impl Bundled {
    pub(crate) const ALL: [Self; 3] = [Self::Keycloak, Self::Vaultwarden, Self::Zulip];

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Keycloak => "Keycloak",
            Self::Vaultwarden => "Vaultwarden",
            Self::Zulip => "Zulip",
        }
    }

    /// The container whose output explains a failed start.
    pub(crate) fn target(self) -> Target<'static> {
        match self {
            Self::Keycloak => Target {
                service: KEYCLOAK_SERVICE,
                container: "keycloak",
            },
            Self::Vaultwarden => Target {
                service: VAULTWARDEN_SERVICE,
                container: "vaultwarden",
            },
            Self::Zulip => ZULIP,
        }
    }

    /// The service without its configuration: names, ports, and each container's name and image.
    pub(crate) fn shape(self) -> ServiceSpec {
        let (mut spec, containers) = match self {
            Self::Keycloak => (keycloak_shape(), vec![("keycloak", images::KEYCLOAK)]),
            Self::Vaultwarden => (
                vaultwarden_shape(),
                vec![("vaultwarden", images::VAULTWARDEN)],
            ),
            Self::Zulip => (
                chat_shape(),
                vec![
                    ("zulip-redis", images::REDIS),
                    ("zulip-memcached", images::MEMCACHED),
                    ("zulip-rabbitmq", images::RABBITMQ),
                    (ZULIP_CONTAINER, images::ZULIP),
                ],
            ),
        };
        spec.containers = containers
            .into_iter()
            .map(|(name, image)| Container::new(name, image))
            .collect();
        spec
    }

    /// Its id in the API: `keycloak`, `vaultwarden` or `zulip`.
    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Keycloak => "keycloak",
            Self::Vaultwarden => "vaultwarden",
            Self::Zulip => "zulip",
        }
    }

    pub(crate) fn from_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|service| service.id() == id)
    }

    /// The service's spec for `env` on the runtime of `config`.
    pub(crate) fn spec(self, env: &ServiceEnv, config: &Config) -> ServiceSpec {
        let at = Placement::new(config);
        match self {
            Self::Keycloak => keycloak(env, &at),
            Self::Vaultwarden => vaultwarden(env, &at),
            Self::Zulip => chat(env, &at),
        }
    }

    /// Where the daemon reaches it: the configured URL, else the podman default.
    pub(crate) fn url(self, config: &Config) -> &str {
        match self {
            Self::Keycloak => config.keycloak.url.as_deref().unwrap_or(KEYCLOAK_URL),
            Self::Vaultwarden => config.vault.url.as_deref().unwrap_or(VAULT_URL),
            Self::Zulip => config.zulip.url.as_deref().unwrap_or(ZULIP_URL),
        }
    }

    /// The URL its health check answers on, from the configured service URLs.
    pub(crate) fn health_url(self, config: &Config) -> String {
        let base = |url: Option<&str>, default: &str| {
            url.unwrap_or(default).trim_end_matches('/').to_owned()
        };
        match self {
            Self::Keycloak => config.keycloak_health_url(),
            Self::Vaultwarden => format!("{}/alive", base(config.vault.url.as_deref(), VAULT_URL)),
            Self::Zulip => format!("{}/health", base(config.zulip.url.as_deref(), ZULIP_URL)),
        }
    }

    /// The `Host` its health check sends. Zulip answers 400 to a host it does not know, such as a K3s
    /// Service's cluster IP, and always knows `localhost`.
    pub(crate) fn health_host(self) -> Option<&'static str> {
        match self {
            Self::Zulip => Some("localhost"),
            Self::Keycloak | Self::Vaultwarden => None,
        }
    }
}

/// Fails unless this process may manage the services: podman needs root, K3s its credentials file.
#[cfg_attr(test, mutants::skip)]
pub(crate) fn may_manage(config: &Config) -> Result<(), SetupError> {
    match config.runtime.kind {
        RuntimeKind::Podman if !is_root() => Err(SetupError::NotRoot),
        RuntimeKind::Podman | RuntimeKind::K3s => Ok(()),
    }
}

/// Starts or replaces one bundled service as `policy` says.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn start(
    config: &Config,
    service: Bundled,
    env: &ServiceEnv,
    policy: Policy,
) -> Result<Applied, SetupError> {
    let runtime = Runtime::from_config(config);
    let applied = runtime.ensure(&service.spec(env, config), policy).await?;
    info!(service = service.name(), ?applied, "started");
    Ok(applied)
}

/// Starts what the runtime does not restart by itself, as `podman-restart.service` does at boot.
/// Restarting the daemon must not leave a service down.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn revive(config: &Config) {
    if may_manage(config).is_err() {
        return;
    }
    let shapes = Bundled::ALL.map(Bundled::shape);
    if let Err(error) = Runtime::from_config(config).revive(&shapes).await {
        warn!(error = %error.chain(), "cannot start the service containers");
    }
}

/// Polls the service's health URL until it answers 2xx.
/// Gives up after 15 minutes with the container's last log lines.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn wait_healthy(
    http: &reqwest::Client,
    config: &Config,
    service: Bundled,
) -> Result<(), SetupError> {
    let url = service.health_url(config);
    let started = Instant::now();
    loop {
        let mut request = http.get(&url).timeout(Duration::from_secs(5));
        if let Some(host) = service.health_host() {
            request = request.header(HOST, host);
        }
        let answer = request.send().await;
        if answer.is_ok_and(|response| response.status().is_success()) {
            info!(
                service = service.name(),
                seconds = started.elapsed().as_secs(),
                "healthy"
            );
            return Ok(());
        }
        if started.elapsed() > HEALTH_LIMIT {
            let logs = Runtime::from_config(config)
                .logs(service.target(), 40)
                .await;
            return Err(SetupError::Unhealthy {
                service: service.name(),
                seconds: HEALTH_LIMIT.as_secs(),
                logs: format!("; last log lines:\n{logs}"),
            });
        }
        sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use std::env::var_os;
    use std::fs;
    use std::path::Path;

    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use omz_core::Config;
    use omz_core::config::{Access, K3S_CONFIG, RuntimeKind, Secret};
    use omz_runtime::{K3s, K3sSettings, Probe, ServiceSpec};
    use serde_json::Value;

    use super::{
        Bundled, Placement, Public, ServiceEnv, chat, keycloak, may_manage, shapes, vaultwarden,
    };
    use crate::database::Dsn;
    use crate::serverfile::Secrets;

    fn env(domain: Option<&str>) -> ServiceEnv {
        ServiceEnv {
            dsn: Dsn::parse("postgres://omz:p%40ss@10.0.0.9:5432/omz").unwrap(),
            secrets: Secrets {
                zulip_key: "zkey".into(),
                rabbitmq_password: "rabbit".into(),
                redis_password: "redis".into(),
                memcached_password: "memc".into(),
            },
            keycloak_admin: Secret::new("kcpw"),
            vault_token: Secret::new("vwtoken"),
            public: Public::new(domain, "203.0.113.7".parse().unwrap(), 7443),
            push: vec![
                (
                    "SETTING_ZULIP_SERVICES_URL",
                    "http://host.containers.internal:7445".to_owned(),
                ),
                ("SECRETS_zulip_org_key", "orgkey".to_owned()),
            ],
        }
    }

    const MANIFEST_HEADER: &str = "\
# What the server applies on K3s, in the namespace omz, rendered from the service specs.
# The server applies these itself with `k3s kubectl apply --server-side`; see docs/k3s.md.
# Values in angle brackets stand for the secrets setup makes, which the server sends base64-encoded
# under `data`; 192.0.2.10 stands for the daemon's address.
# After changing a spec or an image: OMZ_WRITE_MANIFESTS=1 cargo nextest run -p omz-setup manifests_in_deploy
";

    fn placeholder_env() -> ServiceEnv {
        let secret = |name: &str| format!("<{name}>");
        ServiceEnv {
            dsn: Dsn::parse("postgres://omz:%3Cdatabase-password%3E@db.example.com:5432/omz")
                .unwrap(),
            secrets: Secrets {
                zulip_key: secret("zulip-secret-key"),
                rabbitmq_password: secret("rabbitmq-password"),
                redis_password: secret("redis-password"),
                memcached_password: secret("memcached-password"),
            },
            keycloak_admin: Secret::new(secret("keycloak-admin-password")),
            vault_token: Secret::new(secret("vaultwarden-admin-token")),
            public: Public::new(None, "203.0.113.7".parse().unwrap(), 7443),
            push: vec![
                (
                    "SETTING_ZULIP_SERVICES_URL",
                    "http://host.containers.internal:7445".to_owned(),
                ),
                ("no_proxy", "host.containers.internal:7445".to_owned()),
                ("NO_PROXY", "host.containers.internal:7445".to_owned()),
                (
                    "SETTING_ZULIP_SERVICE_PUSH_NOTIFICATIONS",
                    "True".to_owned(),
                ),
                (
                    "SETTING_ZULIP_SERVICE_SUBMIT_USAGE_STATISTICS",
                    "False".to_owned(),
                ),
                ("SECRETS_zulip_org_id", secret("bouncer-org-id")),
                ("SECRETS_zulip_org_key", secret("bouncer-org-key")),
            ],
        }
    }

    /// Secrets as `stringData`, so the placeholders read as themselves.
    fn readable(mut item: Value) -> Value {
        if let Some(Value::Object(data)) = item.as_object_mut().and_then(|map| map.remove("data")) {
            let plain: serde_json::Map<String, Value> = data
                .into_iter()
                .map(|(key, value)| {
                    let bytes = STANDARD.decode(value.as_str().unwrap()).unwrap();
                    (key, Value::String(String::from_utf8(bytes).unwrap()))
                })
                .collect();
            item["stringData"] = Value::Object(plain);
        }
        item
    }

    fn rendered_manifests() -> String {
        let config = k3s(Some("192.0.2.10"));
        let cluster = K3s::new(K3sSettings {
            program: "k3s".into(),
            config: K3S_CONFIG.into(),
            namespace: "omz".into(),
            access: Access::ClusterIp,
            node_address: [127, 0, 0, 1].into(),
            storage_class: None,
        });
        let env = placeholder_env();
        let mut items = vec![cluster.namespace_manifest()];
        for service in Bundled::ALL {
            let spec = service.spec(&env, &config);
            items.extend(cluster.manifests(&spec, &spec.fingerprint()));
        }
        let mut text = MANIFEST_HEADER.to_owned();
        for item in items {
            text.push_str("---\n");
            text.push_str(&serde_json::to_string_pretty(&readable(item)).unwrap());
            text.push('\n');
        }
        text
    }

    /// `deploy/k3s/omzero.yaml` is what the server applies; JSON documents are YAML too.
    #[test]
    fn the_manifests_in_deploy_are_what_the_server_applies() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../deploy/k3s/omzero.yaml");
        let rendered = rendered_manifests();
        if var_os("OMZ_WRITE_MANIFESTS").is_some() {
            fs::write(&path, &rendered).unwrap();
        }
        let checked_in = fs::read_to_string(&path).unwrap();
        assert!(
            checked_in == rendered,
            "{} is out of date: OMZ_WRITE_MANIFESTS=1 cargo nextest run -p omz-setup manifests_in_deploy",
            path.display()
        );
    }

    fn k3s(daemon: Option<&str>) -> Config {
        let mut config = Config::default();
        config.runtime.kind = RuntimeKind::K3s;
        config.runtime.daemon_address = daemon.map(|ip| ip.parse().unwrap());
        config
    }

    fn podman() -> Placement {
        Placement::new(&Config::default())
    }

    fn env_of(spec: &ServiceSpec, container: usize, key: &str) -> Option<String> {
        let container = &spec.containers[container];
        container
            .env
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.clone())
            .or_else(|| {
                container
                    .secret_env
                    .iter()
                    .find(|(name, _)| name == key)
                    .map(|(_, value)| format!("secret:{}", value.expose()))
            })
    }

    #[test]
    fn public_address_by_ip_or_domain() {
        let ip = Public::new(None, "203.0.113.7".parse().unwrap(), 7443);
        assert_eq!(ip.base_url, "https://203.0.113.7:7443");
        assert_eq!(ip.host, "203.0.113.7:7443");
        let v6 = Public::new(None, "2001:db8::1".parse().unwrap(), 7443);
        assert_eq!(v6.host, "[2001:db8::1]:7443");
        let domain = Public::new(
            Some("work.example.com"),
            "203.0.113.7".parse().unwrap(),
            7443,
        );
        assert_eq!(domain.base_url, "https://work.example.com");
        assert_eq!(domain.host, "work.example.com");
    }

    #[test]
    fn placement_follows_the_runtime() {
        assert_eq!(
            podman(),
            Placement {
                bind: "127.0.0.1",
                proxies: "127.0.0.1,10.88.0.0/16".to_owned(),
                daemon: None,
            }
        );
        let on_k3s = Placement::new(&k3s(Some("192.0.2.5")));
        assert_eq!(on_k3s.bind, "0.0.0.0");
        assert_eq!(on_k3s.proxies, "127.0.0.1,10.42.0.0/16,192.0.2.5");
        assert_eq!(on_k3s.daemon, Some("192.0.2.5".parse().unwrap()));
        let mut custom = k3s(None);
        custom.runtime.pod_network = Some("10.244.0.0/16".to_owned());
        assert_eq!(Placement::new(&custom).proxies, "127.0.0.1,10.244.0.0/16");
    }

    #[test]
    fn keycloak_keeps_its_secrets_out_of_the_plain_environment() {
        let spec = keycloak(&env(None), &podman());
        assert_eq!(spec.name, "omz-keycloak");
        assert!(spec.host_network);
        let container = &spec.containers[0];
        assert_eq!(container.name, "keycloak");
        assert_eq!(container.image, "quay.io/keycloak/keycloak:26.8.2");
        assert_eq!(container.args, ["start"]);
        assert_eq!(container.memory_mib, Some(2048));
        for (key, value) in [
            ("KC_DB_URL", "jdbc:postgresql://10.0.0.9:5432/omz"),
            ("KC_DB_USERNAME", "omz"),
            ("KC_DB_PASSWORD", "secret:p@ss"),
            ("KC_DB_SCHEMA", "keycloak"),
            ("KC_HTTP_HOST", "127.0.0.1"),
            ("KC_HTTP_RELATIVE_PATH", "/kc"),
            ("KC_BOOTSTRAP_ADMIN_PASSWORD", "secret:kcpw"),
        ] {
            assert_eq!(env_of(&spec, 0, key).as_deref(), Some(value), "{key}");
        }
        assert_eq!(
            container.readiness,
            Some(Probe::Http {
                port: 9180,
                path: "/kc/health/ready".to_owned()
            })
        );
        let ports: Vec<_> = spec
            .ports
            .iter()
            .map(|port| (port.name.as_str(), port.port))
            .collect();
        assert_eq!(ports, [("http", 8180), ("management", 9180)]);
        let on_k3s = keycloak(&env(None), &Placement::new(&k3s(None)));
        assert_eq!(
            env_of(&on_k3s, 0, "KC_HTTP_HOST").as_deref(),
            Some("0.0.0.0")
        );
    }

    #[test]
    fn vaultwarden_serves_under_the_public_vault_path() {
        let spec = vaultwarden(&env(None), &podman());
        assert_eq!(spec.name, "omz-vaultwarden");
        for (key, value) in [
            ("DOMAIN", "https://203.0.113.7:7443/vault"),
            ("ADMIN_TOKEN", "secret:vwtoken"),
            (
                "DATABASE_URL",
                "secret:postgresql://omz:p%40ss@10.0.0.9:5432/omz?options=-c%20search_path%3Dvault",
            ),
            ("ROCKET_ADDRESS", "127.0.0.1"),
            ("ROCKET_PORT", "8280"),
        ] {
            assert_eq!(env_of(&spec, 0, key).as_deref(), Some(value), "{key}");
        }
        let container = &spec.containers[0];
        assert_eq!(container.image, "docker.io/vaultwarden/server:1.37.5");
        assert_eq!(container.mounts[0].volume, "omz-vault-data");
        assert_eq!(container.mounts[0].path, "/data");
        assert_eq!(spec.volumes[0].name, "omz-vault-data");
        assert_eq!(spec.volumes[0].size_gib, 5);
        assert_eq!(container.memory_mib, Some(512));
        assert_eq!(
            container.readiness,
            Some(Probe::Http {
                port: 8280,
                path: "/vault/alive".to_owned()
            })
        );
        let domain = vaultwarden(&env(Some("work.example.com")), &podman());
        assert_eq!(
            env_of(&domain, 0, "DOMAIN").as_deref(),
            Some("https://work.example.com/vault")
        );
        let on_k3s = vaultwarden(&env(None), &Placement::new(&k3s(None)));
        assert_eq!(
            env_of(&on_k3s, 0, "ROCKET_ADDRESS").as_deref(),
            Some("0.0.0.0")
        );
    }

    #[test]
    fn the_caches_get_their_passwords_as_secrets() {
        let spec = chat(&env(None), &podman());
        assert_eq!(
            env_of(&spec, 0, "REDIS_PASSWORD").as_deref(),
            Some("secret:redis")
        );
        assert_eq!(
            env_of(&spec, 1, "MEMCACHED_PASSWORD").as_deref(),
            Some("secret:memc")
        );
        assert_eq!(
            env_of(&spec, 2, "RABBITMQ_DEFAULT_PASS").as_deref(),
            Some("secret:rabbit")
        );
    }

    #[test]
    fn the_chat_pod_shares_secrets_with_its_caches() {
        let spec = chat(&env(None), &podman());
        assert_eq!(spec.name, "omz-chat");
        assert_eq!(spec.hostname.as_deref(), Some("omz-chat"));
        assert!(!spec.host_network);
        assert_eq!(spec.host_aliases.len(), 0);
        let names: Vec<&str> = spec.containers.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(
            names,
            ["zulip-redis", "zulip-memcached", "zulip-rabbitmq", "zulip"]
        );
        assert_eq!(spec.ports[0].port, 80);
        assert_eq!(spec.ports[0].host_port, Some(8380));
        for (key, value) in [
            ("SETTING_EXTERNAL_HOST", "203.0.113.7:7443"),
            ("DB_HOST", "10.0.0.9"),
            ("DB_HOST_PORT", "5432"),
            ("SECRETS_postgres_password", "secret:p@ss"),
            ("SECRETS_redis_password", "secret:redis"),
            ("SECRETS_rabbitmq_password", "secret:rabbit"),
            ("SECRETS_memcached_password", "secret:memc"),
            ("SECRETS_secret_key", "secret:zkey"),
            ("SECRETS_zulip_org_key", "secret:orgkey"),
            ("PGOPTIONS", "-c search_path=zulip,public"),
            ("REMOTE_POSTGRES_SSLMODE", "prefer"),
            ("AUTO_BACKUP_ENABLED", "False"),
            ("LOADBALANCER_IPS", "127.0.0.1,10.88.0.0/16"),
            (
                "SETTING_ZULIP_SERVICES_URL",
                "http://host.containers.internal:7445",
            ),
        ] {
            assert_eq!(env_of(&spec, 3, key).as_deref(), Some(value), "{key}");
        }
        let zulip = &spec.containers[3];
        assert_eq!(zulip.nofile, Some((1_000_000, 1_048_576)));
        assert_eq!(zulip.readiness, Some(Probe::Tcp { port: 80 }));
        assert_eq!(zulip.mounts[0].volume, "omz-zulip-data");
        assert_eq!(spec.volumes[0].size_gib, 20);
        let domain = chat(&env(Some("work.example.com")), &podman());
        assert_eq!(
            env_of(&domain, 3, "SETTING_EXTERNAL_HOST").as_deref(),
            Some("work.example.com")
        );
    }

    #[test]
    fn on_k3s_the_chat_pod_reaches_the_daemon_by_a_host_alias() {
        let spec = chat(&env(None), &Placement::new(&k3s(Some("192.0.2.5"))));
        assert_eq!(spec.host_aliases.len(), 1);
        assert_eq!(spec.host_aliases[0].ip.to_string(), "192.0.2.5");
        assert_eq!(spec.host_aliases[0].hostnames, ["host.containers.internal"]);
        assert_eq!(
            env_of(&spec, 3, "LOADBALANCER_IPS").as_deref(),
            Some("127.0.0.1,10.42.0.0/16,192.0.2.5")
        );
    }

    #[test]
    fn health_urls_follow_the_configured_service_urls() {
        let mut config = Config::default();
        assert_eq!(
            Bundled::Keycloak.health_url(&config),
            "http://127.0.0.1:9180/kc/health/ready"
        );
        assert_eq!(
            Bundled::Vaultwarden.health_url(&config),
            "http://127.0.0.1:8280/vault/alive"
        );
        assert_eq!(
            Bundled::Zulip.health_url(&config),
            "http://127.0.0.1:8380/health"
        );
        config.vault.url = Some("http://10.43.0.7:8280/vault/".to_owned());
        config.zulip.url = Some("http://10.43.0.8".to_owned());
        config.runtime.keycloak_health_url =
            Some("http://10.43.0.6:9180/kc/health/ready".to_owned());
        assert_eq!(
            Bundled::Vaultwarden.health_url(&config),
            "http://10.43.0.7:8280/vault/alive"
        );
        assert_eq!(
            Bundled::Zulip.health_url(&config),
            "http://10.43.0.8/health"
        );
        assert_eq!(
            Bundled::Keycloak.health_url(&config),
            "http://10.43.0.6:9180/kc/health/ready"
        );
    }

    #[test]
    fn only_zulip_needs_a_host_it_knows_for_its_health_check() {
        assert_eq!(Bundled::Zulip.health_host(), Some("localhost"));
        assert_eq!(Bundled::Keycloak.health_host(), None);
        assert_eq!(Bundled::Vaultwarden.health_host(), None);
    }

    #[test]
    fn services_are_found_by_their_api_ids() {
        let ids: Vec<_> = Bundled::ALL.iter().map(|service| service.id()).collect();
        assert_eq!(ids, ["keycloak", "vaultwarden", "zulip"]);
        for service in Bundled::ALL {
            assert_eq!(Bundled::from_id(service.id()), Some(service));
        }
        assert_eq!(Bundled::from_id("chat"), None);
    }

    #[test]
    fn every_service_names_its_spec_and_log_container() {
        let config = Config::default();
        let names: Vec<_> = Bundled::ALL.iter().map(|service| service.name()).collect();
        assert_eq!(names, ["Keycloak", "Vaultwarden", "Zulip"]);
        for service in Bundled::ALL {
            let spec = service.spec(&env(None), &config);
            let target = service.target();
            assert_eq!(spec.name, target.service);
            assert!(spec.containers.iter().any(|c| c.name == target.container));
        }
        for (service, shape) in shapes() {
            let spec = service.spec(&env(None), &config);
            assert_eq!(shape.name, spec.name);
            assert_eq!(shape.ports, spec.ports);
            assert_eq!(shape.hostname, spec.hostname);
            assert_eq!(shape.host_network, spec.host_network);
            let skeleton: Vec<_> = shape
                .containers
                .iter()
                .map(|c| (&c.name, &c.image))
                .collect();
            let full: Vec<_> = spec
                .containers
                .iter()
                .map(|c| (&c.name, &c.image))
                .collect();
            assert_eq!(skeleton, full);
            assert_eq!(shape.containers[0].env.len(), 0);
        }
        assert!(may_manage(&k3s(None)).is_ok());
    }
}
