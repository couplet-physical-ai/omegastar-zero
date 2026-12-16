//! Keycloak, Vaultwarden and the Zulip pod: their podman commands, start-up and health checks.

use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};

use omz_core::config::Secret;
use sha2::{Digest, Sha256};
use tokio::time::sleep;
use tracing::{info, warn};

use crate::SetupError;
use crate::database::Dsn;
use crate::podman::{exists, is_root, logs, pull_cli, run, running};
use crate::serverfile::Secrets;

pub(crate) const KEYCLOAK_IMAGE: &str = "quay.io/keycloak/keycloak:26.8.2";
pub(crate) const VAULTWARDEN_IMAGE: &str = "docker.io/vaultwarden/server:1.37.5";
pub(crate) const ZULIP_IMAGE: &str = "docker.io/zulip/docker-zulip:11.6-0";
pub(crate) const REDIS_IMAGE: &str = "docker.io/library/redis:alpine";
pub(crate) const MEMCACHED_IMAGE: &str = "docker.io/library/memcached:alpine";
pub(crate) const RABBITMQ_IMAGE: &str = "docker.io/library/rabbitmq:4.1";
/// Every image setup pulls, smallest first so most finish early.
pub(crate) const IMAGES: [&str; 6] = [
    MEMCACHED_IMAGE,
    REDIS_IMAGE,
    VAULTWARDEN_IMAGE,
    RABBITMQ_IMAGE,
    KEYCLOAK_IMAGE,
    ZULIP_IMAGE,
];

pub const KEYCLOAK_CONTAINER: &str = "omz-keycloak";
pub const VAULTWARDEN_CONTAINER: &str = "omz-vaultwarden";
/// The Zulip server container, which the chat module runs `manage.py` in.
pub const ZULIP_CONTAINER: &str = "omz-zulip";
pub const ZULIP_POD: &str = "omz-chat";
const ZULIP_CACHES: [&str; 3] = [
    "omz-zulip-redis",
    "omz-zulip-memcached",
    "omz-zulip-rabbitmq",
];

const KEYCLOAK_HEALTH: &str = "http://127.0.0.1:9180/kc/health/ready";
const VAULTWARDEN_HEALTH: &str = "http://127.0.0.1:8280/vault/alive";
const ZULIP_HEALTH: &str = "http://127.0.0.1:8380/health";
const HEALTH_LIMIT: Duration = Duration::from_secs(900);
const COMMAND_LIMIT: Duration = Duration::from_secs(120);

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

/// Whether a running container is kept, replaced when its command changed, or always replaced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Recreate {
    IfStopped,
    IfChanged,
    Always,
}

/// What starting a service did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Started {
    Kept,
    Created,
}

/// Label holding a digest of the commands a container or pod was made with.
const SPEC_LABEL: &str = "omzero.spec";

fn fingerprint(commands: &[Vec<String>]) -> String {
    let mut digest = Sha256::new();
    for arg in commands.iter().flatten() {
        digest.update(arg.as_bytes());
        digest.update([0]);
    }
    hex::encode(digest.finalize())
}

/// The fingerprint of `commands`, and `commands` with it as a label on the first one, which makes the container or pod.
fn labelled(mut commands: Vec<Vec<String>>) -> (String, Vec<Vec<String>>) {
    let fingerprint = fingerprint(&commands);
    if let Some(first) = commands.first_mut() {
        let at = first.len().min(2);
        first.splice(
            at..at,
            ["--label".to_owned(), format!("{SPEC_LABEL}={fingerprint}")],
        );
    }
    (fingerprint, commands)
}

fn env_args(pairs: &[(&str, &str)]) -> Vec<String> {
    pairs
        .iter()
        .flat_map(|(key, value)| ["-e".to_owned(), format!("{key}={value}")])
        .collect()
}

fn container(
    name: &str,
    extra: &[&str],
    env: &[(&str, &str)],
    image: &str,
    command: &[&str],
) -> Vec<String> {
    let mut args: Vec<String> = ["run", "-d", "--name", name, "--restart", "always"]
        .iter()
        .chain(extra)
        .map(|arg| (*arg).to_owned())
        .collect();
    args.extend(env_args(env));
    args.push(image.to_owned());
    args.extend(command.iter().map(|arg| (*arg).to_owned()));
    args
}

pub(crate) fn keycloak_args(env: &ServiceEnv) -> Vec<String> {
    let jdbc = env.dsn.jdbc_url();
    container(
        KEYCLOAK_CONTAINER,
        &["--network", "host", "--memory", "2g"],
        &[
            ("KC_DB", "postgres"),
            ("KC_DB_URL", &jdbc),
            ("KC_DB_USERNAME", &env.dsn.user),
            ("KC_DB_PASSWORD", &env.dsn.password),
            ("KC_DB_SCHEMA", "keycloak"),
            ("KC_HTTP_ENABLED", "true"),
            ("KC_HTTP_HOST", "127.0.0.1"),
            ("KC_HTTP_PORT", "8180"),
            ("KC_HTTP_RELATIVE_PATH", "/kc"),
            ("KC_HTTP_MANAGEMENT_PORT", "9180"),
            ("KC_HEALTH_ENABLED", "true"),
            ("KC_METRICS_ENABLED", "false"),
            ("KC_PROXY_HEADERS", "xforwarded"),
            ("KC_HOSTNAME_STRICT", "false"),
            ("KC_CACHE", "local"),
            ("KC_BOOTSTRAP_ADMIN_USERNAME", "admin"),
            ("KC_BOOTSTRAP_ADMIN_PASSWORD", env.keycloak_admin.expose()),
            (
                "JAVA_OPTS_KC_HEAP",
                "-XX:MaxRAMPercentage=70 -XX:InitialRAMPercentage=20",
            ),
        ],
        KEYCLOAK_IMAGE,
        &["start"],
    )
}

pub(crate) fn vaultwarden_args(env: &ServiceEnv) -> Vec<String> {
    let database = env.dsn.vaultwarden_url();
    let domain = format!("{}/vault", env.public.base_url);
    container(
        VAULTWARDEN_CONTAINER,
        &[
            "--network",
            "host",
            "--memory",
            "512m",
            "-v",
            "omz-vault-data:/data",
        ],
        &[
            ("DATABASE_URL", &database),
            ("DATABASE_MAX_CONNS", "5"),
            ("ROCKET_ADDRESS", "127.0.0.1"),
            ("ROCKET_PORT", "8280"),
            ("DOMAIN", &domain),
            ("ADMIN_TOKEN", env.vault_token.expose()),
            ("SIGNUPS_ALLOWED", "false"),
            ("INVITATIONS_ALLOWED", "true"),
            ("WEB_VAULT_ENABLED", "true"),
            ("SHOW_PASSWORD_HINT", "false"),
            ("IP_HEADER", "X-Forwarded-For"),
            ("LOG_LEVEL", "info"),
        ],
        VAULTWARDEN_IMAGE,
        &[],
    )
}

const REDIS_SCRIPT: &str = r#"printf "bind 127.0.0.1\nrequirepass %s\nsave \"\"\nappendonly no\n" "$REDIS_PASSWORD" > /etc/redis.conf; exec redis-server /etc/redis.conf"#;
const MEMCACHED_SCRIPT: &str = r#"echo "mech_list: plain" > "$SASL_CONF_PATH"; echo "zulip@$HOSTNAME:$MEMCACHED_PASSWORD" > "$MEMCACHED_SASL_PWDB"; echo "zulip@localhost:$MEMCACHED_PASSWORD" >> "$MEMCACHED_SASL_PWDB"; exec memcached -S -l 127.0.0.1 -m 128"#;
const SMALL_IN_POD: [&str; 4] = ["--pod", ZULIP_POD, "--memory", "256m"];

/// `podman pod create` and the four `podman run` commands of the Zulip pod, in start order.
pub(crate) fn zulip_commands(env: &ServiceEnv) -> Vec<Vec<String>> {
    let secrets = &env.secrets;
    vec![
        [
            "pod",
            "create",
            "--name",
            ZULIP_POD,
            "--hostname",
            ZULIP_POD,
            "-p",
            "127.0.0.1:8380:80",
        ]
        .map(str::to_owned)
        .to_vec(),
        container(
            "omz-zulip-redis",
            &SMALL_IN_POD,
            &[("REDIS_PASSWORD", &secrets.redis_password)],
            REDIS_IMAGE,
            &["sh", "-euc", REDIS_SCRIPT],
        ),
        container(
            "omz-zulip-memcached",
            &SMALL_IN_POD,
            &[
                ("SASL_CONF_PATH", "/home/memcache/memcached.conf"),
                ("MEMCACHED_SASL_PWDB", "/home/memcache/memcached-sasl-db"),
                ("MEMCACHED_PASSWORD", &secrets.memcached_password),
            ],
            MEMCACHED_IMAGE,
            &["sh", "-euc", MEMCACHED_SCRIPT],
        ),
        container(
            "omz-zulip-rabbitmq",
            &["--pod", ZULIP_POD, "--memory", "512m"],
            &[
                ("RABBITMQ_DEFAULT_USER", "zulip"),
                ("RABBITMQ_DEFAULT_PASS", &secrets.rabbitmq_password),
                ("RABBITMQ_NODENAME", "rabbit@localhost"),
            ],
            RABBITMQ_IMAGE,
            &[],
        ),
        zulip_server(env),
    ]
}

fn zulip_server(env: &ServiceEnv) -> Vec<String> {
    let secrets = &env.secrets;
    let port = env.dsn.port.to_string();
    let sslmode = env.dsn.sslmode.as_deref().unwrap_or("prefer");
    let custom = r#"import os; os.environ["PGOPTIONS"] = "-c search_path=zulip,public""#;
    container(
        ZULIP_CONTAINER,
        &[
            "--pod",
            ZULIP_POD,
            "--memory",
            "4g",
            "--ulimit",
            "nofile=1000000:1048576",
            "-v",
            "omz-zulip-data:/data",
        ],
        &[
            ("DB_HOST", env.dsn.host.as_str()),
            ("DB_HOST_PORT", &port),
            ("DB_NAME", &env.dsn.database),
            ("DB_USER", &env.dsn.user),
            ("SECRETS_postgres_password", &env.dsn.password),
            ("REMOTE_POSTGRES_SSLMODE", sslmode),
            ("PGOPTIONS", "-c search_path=zulip,public"),
            ("ZULIP_CUSTOM_SETTINGS", custom),
            ("SETTING_RABBITMQ_HOST", "127.0.0.1"),
            ("SETTING_REDIS_HOST", "127.0.0.1"),
            ("SETTING_MEMCACHED_LOCATION", "127.0.0.1:11211"),
            ("SECRETS_rabbitmq_password", &secrets.rabbitmq_password),
            ("SECRETS_redis_password", &secrets.redis_password),
            ("SECRETS_memcached_password", &secrets.memcached_password),
            ("SECRETS_secret_key", &secrets.zulip_key),
            ("SETTING_EXTERNAL_HOST", &env.public.host),
            ("SETTING_ZULIP_ADMINISTRATOR", "admin@example.com"),
            ("SETTING_FAKE_EMAIL_DOMAIN", "chat.omz.invalid"),
            ("SETTING_EMAIL_HOST", ""),
            ("ZULIP_AUTH_BACKENDS", "EmailAuthBackend"),
            ("DISABLE_HTTPS", "True"),
            ("SSL_CERTIFICATE_GENERATION", "self-signed"),
            ("LOADBALANCER_IPS", "127.0.0.1,10.88.0.0/16"),
            ("TRUST_GATEWAY_IP", "True"),
            ("QUEUE_WORKERS_MULTIPROCESS", "False"),
            ("AUTO_BACKUP_ENABLED", "False"),
        ]
        .into_iter()
        .chain(env.push.iter().map(|(key, value)| (*key, value.as_str())))
        .collect::<Vec<_>>(),
        ZULIP_IMAGE,
        &[],
    )
}

#[cfg_attr(test, mutants::skip)]
async fn podman_args(args: &[String]) -> Result<(), SetupError> {
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    run(&refs, COMMAND_LIMIT).await.map(drop)
}

#[cfg_attr(test, mutants::skip)]
async fn ensure_volume(name: &str) -> Result<(), SetupError> {
    if !exists("volume", name).await? {
        run(&["volume", "create", name], COMMAND_LIMIT).await?;
    }
    Ok(())
}

/// The fingerprint label of a container or pod (`kind`), if it exists and has one.
#[cfg_attr(test, mutants::skip)]
async fn spec_label(kind: &str, name: &str) -> Option<String> {
    let format = match kind {
        "pod" => format!("{{{{index .Labels \"{SPEC_LABEL}\"}}}}"),
        _ => format!("{{{{index .Config.Labels \"{SPEC_LABEL}\"}}}}"),
    };
    run(&[kind, "inspect", "--format", &format, name], COMMAND_LIMIT)
        .await
        .ok()
        .filter(|label| !label.is_empty() && label != "<no value>")
}

/// Pulls each image that is missing, so a replaced container is down only while it restarts.
#[cfg_attr(test, mutants::skip)]
async fn ensure_images(images: &[&str]) -> Result<(), SetupError> {
    for image in images {
        if !exists("image", image).await? {
            info!(image, "pulling");
            pull_cli(image).await?;
        }
    }
    Ok(())
}

/// Whether the container or pod `name` may stay as it is.
#[cfg_attr(test, mutants::skip)]
async fn keep(kind: &str, name: &str, wanted: &str, recreate: Recreate) -> bool {
    let running = if kind == "pod" {
        pod_running().await
    } else {
        running(name).await
    };
    match recreate {
        Recreate::IfStopped => running,
        Recreate::IfChanged => running && spec_label(kind, name).await.as_deref() == Some(wanted),
        Recreate::Always => false,
    }
}

#[cfg_attr(test, mutants::skip)]
async fn run_all(commands: &[Vec<String>]) -> Result<Started, SetupError> {
    for args in commands {
        podman_args(args).await?;
    }
    Ok(Started::Created)
}

/// Starts a host-network container unless it already runs and may be kept.
#[cfg_attr(test, mutants::skip)]
async fn start_container(
    name: &str,
    image: &str,
    args: Vec<String>,
    recreate: Recreate,
) -> Result<Started, SetupError> {
    let (wanted, commands) = labelled(vec![args]);
    if keep("container", name, &wanted, recreate).await {
        return Ok(Started::Kept);
    }
    ensure_images(&[image]).await?;
    run(&["rm", "--force", "--ignore", name], COMMAND_LIMIT).await?;
    info!(container = name, "starting");
    run_all(&commands).await
}

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn start_keycloak(
    env: &ServiceEnv,
    recreate: Recreate,
) -> Result<Started, SetupError> {
    start_container(
        KEYCLOAK_CONTAINER,
        KEYCLOAK_IMAGE,
        keycloak_args(env),
        recreate,
    )
    .await
}

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn start_vaultwarden(
    env: &ServiceEnv,
    recreate: Recreate,
) -> Result<Started, SetupError> {
    ensure_volume("omz-vault-data").await?;
    start_container(
        VAULTWARDEN_CONTAINER,
        VAULTWARDEN_IMAGE,
        vaultwarden_args(env),
        recreate,
    )
    .await
}

#[cfg_attr(test, mutants::skip)]
pub(crate) async fn start_zulip(
    env: &ServiceEnv,
    recreate: Recreate,
) -> Result<Started, SetupError> {
    let (wanted, commands) = labelled(zulip_commands(env));
    if keep("pod", ZULIP_POD, &wanted, recreate).await {
        return Ok(Started::Kept);
    }
    ensure_images(&[ZULIP_IMAGE, REDIS_IMAGE, MEMCACHED_IMAGE, RABBITMQ_IMAGE]).await?;
    run(
        &["pod", "rm", "--force", "--ignore", ZULIP_POD],
        COMMAND_LIMIT,
    )
    .await?;
    ensure_volume("omz-zulip-data").await?;
    info!(pod = ZULIP_POD, "starting");
    run_all(&commands).await
}

#[cfg_attr(test, mutants::skip)]
async fn pod_running() -> bool {
    for name in [ZULIP_CONTAINER].iter().chain(&ZULIP_CACHES) {
        if !running(name).await {
            return false;
        }
    }
    true
}

/// Starts every container setup made that is not running, as `podman-restart.service` does at boot.
/// Restarting the daemon must not leave a service down.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn revive() {
    if !is_root() {
        return;
    }
    let started = run(
        &["start", "--all", "--filter", "restart-policy=always"],
        COMMAND_LIMIT,
    )
    .await;
    if let Err(error) = started {
        warn!(error = %error.chain(), "cannot start the service containers");
    }
}

/// A bundled service: where its health check answers and which container to read logs from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Service {
    pub(crate) name: &'static str,
    health_url: &'static str,
    container: &'static str,
}

pub(crate) const KEYCLOAK: Service = Service {
    name: "Keycloak",
    health_url: KEYCLOAK_HEALTH,
    container: KEYCLOAK_CONTAINER,
};
pub(crate) const VAULTWARDEN: Service = Service {
    name: "Vaultwarden",
    health_url: VAULTWARDEN_HEALTH,
    container: VAULTWARDEN_CONTAINER,
};
pub(crate) const ZULIP: Service = Service {
    name: "Zulip",
    health_url: ZULIP_HEALTH,
    container: ZULIP_CONTAINER,
};

/// Polls the service's loopback health URL until it answers 2xx.
/// Gives up after 15 minutes with the container's last log lines.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn wait_healthy(
    http: &reqwest::Client,
    service: Service,
) -> Result<(), SetupError> {
    let started = Instant::now();
    loop {
        let answer = http
            .get(service.health_url)
            .timeout(Duration::from_secs(5))
            .send()
            .await;
        if answer.is_ok_and(|response| response.status().is_success()) {
            info!(
                service = service.name,
                seconds = started.elapsed().as_secs(),
                "healthy"
            );
            return Ok(());
        }
        if started.elapsed() > HEALTH_LIMIT {
            return Err(SetupError::Unhealthy {
                service: service.name,
                seconds: HEALTH_LIMIT.as_secs(),
                logs: format!("; last log lines:\n{}", logs(service.container).await),
            });
        }
        sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use omz_core::config::Secret;

    use super::{
        Public, ServiceEnv, fingerprint, keycloak_args, labelled, vaultwarden_args, zulip_commands,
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
            push: vec![(
                "SETTING_ZULIP_SERVICES_URL",
                "http://host.containers.internal:7445".to_owned(),
            )],
        }
    }

    fn has(args: &[String], wanted: &str) -> bool {
        args.iter().any(|arg| arg == wanted)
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
    fn keycloak_uses_its_schema_on_loopback() {
        let args = keycloak_args(&env(None));
        assert_eq!(
            &args[..6],
            ["run", "-d", "--name", "omz-keycloak", "--restart", "always"]
        );
        for wanted in [
            "KC_DB_URL=jdbc:postgresql://10.0.0.9:5432/omz",
            "KC_DB_USERNAME=omz",
            "KC_DB_PASSWORD=p@ss",
            "KC_DB_SCHEMA=keycloak",
            "KC_HTTP_HOST=127.0.0.1",
            "KC_HTTP_RELATIVE_PATH=/kc",
            "KC_BOOTSTRAP_ADMIN_PASSWORD=kcpw",
        ] {
            assert!(has(&args, wanted), "{wanted}");
        }
        assert_eq!(
            &args[args.len() - 2..],
            ["quay.io/keycloak/keycloak:26.8.2", "start"]
        );
    }

    #[test]
    fn vaultwarden_serves_under_the_public_vault_path() {
        let args = vaultwarden_args(&env(None));
        assert!(has(&args, "DOMAIN=https://203.0.113.7:7443/vault"));
        assert!(has(&args, "ADMIN_TOKEN=vwtoken"));
        assert!(has(
            &args,
            "DATABASE_URL=postgresql://omz:p%40ss@10.0.0.9:5432/omz?options=-c%20search_path%3Dvault"
        ));
        assert!(has(&args, "omz-vault-data:/data"));
        let domain = vaultwarden_args(&env(Some("work.example.com")));
        assert!(has(&domain, "DOMAIN=https://work.example.com/vault"));
        assert_eq!(
            domain.last().map(String::as_str),
            Some("docker.io/vaultwarden/server:1.37.5")
        );
    }

    #[test]
    fn zulip_pod_shares_secrets_with_its_caches() {
        let commands = zulip_commands(&env(None));
        assert_eq!(commands.len(), 5);
        assert_eq!(&commands[0][..3], ["pod", "create", "--name"]);
        assert!(has(&commands[0], "127.0.0.1:8380:80"));
        let zulip = &commands[4];
        for wanted in [
            "SETTING_EXTERNAL_HOST=203.0.113.7:7443",
            "DB_HOST=10.0.0.9",
            "DB_HOST_PORT=5432",
            "SECRETS_postgres_password=p@ss",
            "SECRETS_redis_password=redis",
            "SECRETS_rabbitmq_password=rabbit",
            "SECRETS_memcached_password=memc",
            "SECRETS_secret_key=zkey",
            "PGOPTIONS=-c search_path=zulip,public",
            "REMOTE_POSTGRES_SSLMODE=prefer",
            "AUTO_BACKUP_ENABLED=False",
            "SETTING_ZULIP_SERVICES_URL=http://host.containers.internal:7445",
        ] {
            assert!(has(zulip, wanted), "{wanted}");
        }
        assert!(has(&commands[1], "REDIS_PASSWORD=redis"));
        assert!(has(&commands[2], "MEMCACHED_PASSWORD=memc"));
        assert!(has(&commands[3], "RABBITMQ_DEFAULT_PASS=rabbit"));
        for command in &commands[1..] {
            assert!(has(command, "omz-chat"));
        }
        let domain = zulip_commands(&env(Some("work.example.com")));
        assert!(has(&domain[4], "SETTING_EXTERNAL_HOST=work.example.com"));
    }

    #[test]
    fn the_label_changes_with_any_argument_and_marks_the_first_command() {
        let base = vec![vec!["run".to_owned(), "-d".to_owned(), "x".to_owned()]];
        let (print, commands) = labelled(base.clone());
        assert_eq!(print.len(), 64);
        assert_eq!(
            commands[0],
            ["run", "-d", "--label", &format!("omzero.spec={print}"), "x"]
        );
        assert_eq!(fingerprint(&base), print);
        let other = vec![vec!["run".to_owned(), "-dx".to_owned()]];
        assert_ne!(fingerprint(&other), print);
        let pod = labelled(zulip_commands(&env(None))).1;
        assert!(has(&pod[0], "--label"));
        assert!(pod[1..].iter().all(|command| !has(command, "--label")));
        let moved = labelled(zulip_commands(&env(Some("work.example.com")))).0;
        assert_ne!(moved, labelled(zulip_commands(&env(None))).0);
    }
}
