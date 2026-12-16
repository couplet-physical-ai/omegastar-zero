//! The `omz-meet` service: Prosody, Jicofo, the video bridge, the web app and optionally a TURN server,
//! in one pod that shares its loopback. Nothing in it needs keeping, so every writable path is scratch space.

use std::net::IpAddr;

use omz_core::config::Secret;
use omz_runtime::{Container, HostPort, Port, Probe, Protocol, ServiceSpec, Target};

use crate::secrets::Secrets;
use crate::token::{AUDIENCE, ISSUER};

pub(crate) const SERVICE: &str = "omz-meet";
const TAG: &str = "stable-11509-2";
const TURN_IMAGE: &str = "docker.io/coturn/coturn:4.7.0";
/// The bridge's media port, UDP, on every host address.
pub(crate) const MEDIA_PORT: u16 = 10000;
/// TURN over TCP, on every host address, when TURN is on.
pub(crate) const TURN_PORT: u16 = 3478;
/// Where the web app listens in the pod, and where the daemon reaches it on podman.
const WEB_PORT: u16 = 8000;
const WEB_HOST_PORT: u16 = 8480;
/// The bridge's REST port: health and statistics.
const COLIBRI_PORT: u16 = 8080;
const COLIBRI_HOST_PORT: u16 = 8481;
/// Jicofo's REST port: statistics.
const JICOFO_PORT: u16 = 8888;
const JICOFO_HOST_PORT: u16 = 8482;
/// Names of the ports in the spec, which the runtime's endpoints carry.
pub(crate) const WEB: &str = "http";
pub(crate) const COLIBRI: &str = "colibri";
pub(crate) const JICOFO: &str = "jicofo";
/// TURN relay ports. Relays stay inside the pod, so they are not published.
const RELAY_PORTS: (u16, u16) = (49160, 49200);
const SCRATCH: [&str; 2] = ["/run", "/tmp"];

/// The bridge container, for logs.
pub(crate) const BRIDGE: Target<'static> = Target {
    service: SERVICE,
    container: "meet-jvb",
};

/// What the pod is made for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Plan {
    /// The server's domain; the meetings are at `meet.<domain>`.
    pub(crate) domain: String,
    /// Addresses the bridge tells browsers to send media to.
    pub(crate) advertise: Vec<IpAddr>,
    pub(crate) turn: bool,
}

impl Plan {
    pub(crate) fn meet_host(&self) -> String {
        format!("meet.{}", self.domain)
    }
}

fn image(name: &str) -> String {
    format!("ghcr.io/jitsi/{name}:{TAG}")
}

fn pairs(list: &[(&str, String)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(key, value)| ((*key).to_owned(), value.clone()))
        .collect()
}

/// Settings every Jitsi container reads.
fn shared_env(plan: &Plan) -> Vec<(String, String)> {
    let advertise: Vec<String> = plan.advertise.iter().map(IpAddr::to_string).collect();
    let mut env = vec![
        ("TZ", "UTC".to_owned()),
        ("PUBLIC_URL", format!("https://{}", plan.meet_host())),
        ("DISABLE_HTTPS", "1".to_owned()),
        ("ENABLE_HTTP_REDIRECT", "0".to_owned()),
        ("ENABLE_LETSENCRYPT", "0".to_owned()),
        ("XMPP_SERVER", "127.0.0.1".to_owned()),
        ("XMPP_BOSH_URL_BASE", "http://127.0.0.1:5280".to_owned()),
        ("NGINX_RESOLVER", "127.0.0.1".to_owned()),
        ("ENABLE_XMPP_WEBSOCKET", "1".to_owned()),
        ("ENABLE_AUTH", "1".to_owned()),
        ("AUTH_TYPE", "jwt".to_owned()),
        ("JWT_APP_ID", ISSUER.to_owned()),
        ("JWT_ACCEPTED_ISSUERS", ISSUER.to_owned()),
        ("JWT_ACCEPTED_AUDIENCES", AUDIENCE.to_owned()),
        ("ENABLE_GUESTS", "1".to_owned()),
        (
            "TOKEN_AUTH_URL",
            format!("https://{}/api/v1/meet/auth?room={{room}}", plan.domain),
        ),
        ("JVB_PORT", MEDIA_PORT.to_string()),
        ("JVB_ADVERTISE_IPS", advertise.join(",")),
        ("JVB_DISABLE_STUN", "1".to_owned()),
        ("COLIBRI_REST_ENABLED", "1".to_owned()),
        ("JICOFO_ENABLE_REST", "1".to_owned()),
        ("ENABLE_PREJOIN_PAGE", "0".to_owned()),
        ("ENABLE_WELCOME_PAGE", "1".to_owned()),
        ("ENABLE_RECORDING", "0".to_owned()),
    ];
    if plan.turn {
        env.extend([
            ("TURN_HOST", plan.meet_host()),
            ("TURN_PORT", TURN_PORT.to_string()),
            ("TURN_TRANSPORT", "tcp".to_owned()),
        ]);
    }
    pairs(&env)
}

fn jitsi(
    name: &str,
    plan: &Plan,
    secrets: Vec<(String, Secret)>,
    extra: &[&str],
    memory_mib: u32,
) -> Container {
    let mut container = Container::new(&format!("meet-{name}"), &image(name));
    container.env = shared_env(plan);
    container.secret_env = secrets;
    container.read_only = true;
    container.scratch = SCRATCH
        .iter()
        .chain(extra)
        .map(|path| (*path).to_owned())
        .collect();
    container.memory_mib = Some(memory_mib);
    container
}

fn secret(key: &str, value: &str) -> (String, Secret) {
    (key.to_owned(), Secret::new(value.to_owned()))
}

fn turn(secrets: &Secrets) -> Container {
    let mut container = Container::new("meet-turn", TURN_IMAGE);
    container.args = [
        "-n".to_owned(),
        format!("--listening-port={TURN_PORT}"),
        "--use-auth-secret".to_owned(),
        "--static-auth-secret=$TURN_SECRET".to_owned(),
        "--realm=meet.jitsi".to_owned(),
        "--fingerprint".to_owned(),
        "--no-tls".to_owned(),
        "--no-dtls".to_owned(),
        "--no-cli".to_owned(),
        "--no-multicast-peers".to_owned(),
        format!("--min-port={}", RELAY_PORTS.0),
        format!("--max-port={}", RELAY_PORTS.1),
        "--pidfile=/tmp/turnserver.pid".to_owned(),
        "--log-file=stdout".to_owned(),
        "--simple-log".to_owned(),
    ]
    .to_vec();
    container.secret_env = vec![secret("TURN_SECRET", &secrets.turn)];
    container.read_only = true;
    container.scratch = SCRATCH.iter().map(|path| (*path).to_owned()).collect();
    container.host_ports = vec![HostPort {
        port: TURN_PORT,
        protocol: Protocol::Tcp,
    }];
    container.memory_mib = Some(128);
    container
}

fn port(name: &str, number: u16, host_port: u16) -> Port {
    Port {
        name: name.to_owned(),
        port: number,
        host_port: Some(host_port),
    }
}

/// The service for `plan`.
pub(crate) fn spec(plan: &Plan, secrets: &Secrets) -> ServiceSpec {
    let mut prosody_secrets = vec![
        secret("JWT_APP_SECRET", &secrets.jwt),
        secret("JICOFO_AUTH_PASSWORD", &secrets.jicofo),
        secret("JVB_AUTH_PASSWORD", &secrets.jvb),
    ];
    if plan.turn {
        prosody_secrets.push(secret("TURN_CREDENTIALS", &secrets.turn));
    }
    let prosody = jitsi(
        "prosody",
        plan,
        prosody_secrets,
        &["/config", "/prosody-plugins-custom", "/var/lib/prosody"],
        256,
    );
    let jicofo = jitsi(
        "jicofo",
        plan,
        vec![secret("JICOFO_AUTH_PASSWORD", &secrets.jicofo)],
        &["/config"],
        768,
    );
    let mut jvb = jitsi(
        "jvb",
        plan,
        vec![secret("JVB_AUTH_PASSWORD", &secrets.jvb)],
        &["/config"],
        1024,
    );
    jvb.host_ports = vec![HostPort {
        port: MEDIA_PORT,
        protocol: Protocol::Udp,
    }];
    jvb.readiness = Some(Probe::Http {
        port: COLIBRI_PORT,
        path: "/about/health".to_owned(),
    });
    let mut web = jitsi("web", plan, Vec::new(), &["/config", "/storage"], 256);
    web.readiness = Some(Probe::Http {
        port: WEB_PORT,
        path: "/".to_owned(),
    });
    let mut containers = vec![prosody, jicofo, jvb, web];
    if plan.turn {
        containers.push(turn(secrets));
    }
    ServiceSpec {
        name: SERVICE.to_owned(),
        hostname: Some(SERVICE.to_owned()),
        host_network: false,
        containers,
        ports: vec![
            port(WEB, WEB_PORT, WEB_HOST_PORT),
            port(COLIBRI, COLIBRI_PORT, COLIBRI_HOST_PORT),
            port(JICOFO, JICOFO_PORT, JICOFO_HOST_PORT),
        ],
        volumes: Vec::new(),
        host_aliases: Vec::new(),
    }
}

/// The spec with placeholder values, for health, addresses and removal: those only use names.
/// It leaves out the optional TURN container, so health follows the four meeting containers.
pub(crate) fn names() -> ServiceSpec {
    let plan = Plan {
        domain: "example.invalid".to_owned(),
        advertise: Vec::new(),
        turn: false,
    };
    let secrets = Secrets {
        jwt: String::new(),
        jicofo: String::new(),
        jvb: String::new(),
        turn: String::new(),
    };
    spec(&plan, &secrets)
}

#[cfg(test)]
mod tests {
    use std::env::var_os;
    use std::fs;
    use std::path::Path;

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use omz_core::config::{Access, K3S_CONFIG};
    use omz_runtime::{HostPort, K3s, K3sSettings, Probe, Protocol};
    use serde_json::Value;

    use super::{Plan, names, spec};
    use crate::secrets::Secrets;

    const MANIFEST_HEADER: &str = "\
# What the server applies on K3s when Meetings turn on, in the namespace omz, rendered from the meet spec.
# Values in angle brackets stand for the secrets the server makes under its data directory;
# work.example.com stands for the server's domain and 192.0.2.10 for the address the video bridge advertises.
# After changing the spec or an image: OMZ_WRITE_MANIFESTS=1 cargo nextest run -p omz-meet manifests_in_deploy
";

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

    /// `deploy/k3s/meet/omz-meet.yaml` is what the server applies; JSON documents are YAML too.
    #[test]
    fn the_manifests_in_deploy_are_what_the_server_applies() {
        let path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../deploy/k3s/meet/omz-meet.yaml");
        let cluster = K3s::new(K3sSettings {
            program: "k3s".into(),
            config: K3S_CONFIG.into(),
            namespace: "omz".into(),
            access: Access::ClusterIp,
            node_address: [127, 0, 0, 1].into(),
            storage_class: None,
        });
        let placeholders = Secrets {
            jwt: "<meet-jwt-secret>".to_owned(),
            jicofo: "<meet-jicofo-password>".to_owned(),
            jvb: "<meet-bridge-password>".to_owned(),
            turn: "<meet-turn-secret>".to_owned(),
        };
        let made = spec(
            &Plan {
                domain: "work.example.com".to_owned(),
                advertise: vec!["192.0.2.10".parse().unwrap()],
                turn: true,
            },
            &placeholders,
        );
        let mut rendered = MANIFEST_HEADER.to_owned();
        for item in cluster.manifests(&made, &made.fingerprint()) {
            rendered.push_str("---\n");
            rendered.push_str(&serde_json::to_string_pretty(&readable(item)).unwrap());
            rendered.push('\n');
        }
        if var_os("OMZ_WRITE_MANIFESTS").is_some() {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, &rendered).unwrap();
        }
        let checked_in = fs::read_to_string(&path).unwrap_or_default();
        assert!(
            checked_in == rendered,
            "{} is out of date: OMZ_WRITE_MANIFESTS=1 cargo nextest run -p omz-meet manifests_in_deploy",
            path.display()
        );
    }

    fn secrets() -> Secrets {
        Secrets {
            jwt: "jwt-secret".to_owned(),
            jicofo: "jicofo-pass".to_owned(),
            jvb: "jvb-pass".to_owned(),
            turn: "turn-secret".to_owned(),
        }
    }

    fn plan() -> Plan {
        Plan {
            domain: "work.example.com".to_owned(),
            advertise: vec![
                "192.0.2.10".parse().unwrap(),
                "198.51.100.7".parse().unwrap(),
            ],
            turn: false,
        }
    }

    fn env<'a>(spec: &'a omz_runtime::ServiceSpec, container: &str, key: &str) -> Option<&'a str> {
        spec.containers
            .iter()
            .find(|c| c.name == container)?
            .env
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    fn secret_keys(spec: &omz_runtime::ServiceSpec, container: &str) -> Vec<String> {
        spec.containers
            .iter()
            .find(|c| c.name == container)
            .unwrap()
            .secret_env
            .iter()
            .map(|(k, _)| k.clone())
            .collect()
    }

    #[test]
    #[expect(
        clippy::too_many_lines,
        clippy::cognitive_complexity,
        reason = "one assertion per setting of the pod, in the order the spec lists them"
    )]
    fn the_pod_runs_four_hardened_containers_behind_the_meet_host() {
        let made = spec(&plan(), &secrets());
        assert_eq!(made.name, "omz-meet");
        assert!(!made.host_network);
        assert_eq!(made.volumes.len(), 0);
        let names: Vec<&str> = made.containers.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(
            names,
            ["meet-prosody", "meet-jicofo", "meet-jvb", "meet-web"]
        );
        for container in &made.containers {
            assert!(container.read_only, "{}", container.name);
            assert!(container.scratch.contains(&"/run".to_owned()));
            assert!(container.scratch.contains(&"/tmp".to_owned()));
            assert!(
                container.image.ends_with(":stable-11509-2"),
                "{}",
                container.image
            );
        }
        assert_eq!(
            env(&made, "meet-web", "PUBLIC_URL"),
            Some("https://meet.work.example.com")
        );
        assert_eq!(
            env(&made, "meet-prosody", "TOKEN_AUTH_URL"),
            Some("https://work.example.com/api/v1/meet/auth?room={room}")
        );
        assert_eq!(env(&made, "meet-prosody", "AUTH_TYPE"), Some("jwt"));
        assert_eq!(env(&made, "meet-prosody", "JWT_APP_ID"), Some("omz"));
        assert_eq!(
            env(&made, "meet-prosody", "JWT_ACCEPTED_AUDIENCES"),
            Some("jitsi")
        );
        assert_eq!(env(&made, "meet-prosody", "ENABLE_GUESTS"), Some("1"));
        assert_eq!(
            env(&made, "meet-jvb", "JVB_ADVERTISE_IPS"),
            Some("192.0.2.10,198.51.100.7")
        );
        assert_eq!(env(&made, "meet-jvb", "JVB_PORT"), Some("10000"));
        assert_eq!(env(&made, "meet-jvb", "TURN_HOST"), None);
        assert_eq!(
            secret_keys(&made, "meet-prosody"),
            [
                "JWT_APP_SECRET",
                "JICOFO_AUTH_PASSWORD",
                "JVB_AUTH_PASSWORD"
            ]
        );
        assert_eq!(secret_keys(&made, "meet-jicofo"), ["JICOFO_AUTH_PASSWORD"]);
        assert_eq!(secret_keys(&made, "meet-jvb"), ["JVB_AUTH_PASSWORD"]);
        assert_eq!(secret_keys(&made, "meet-web").len(), 0);
        let jvb = made
            .containers
            .iter()
            .find(|c| c.name == "meet-jvb")
            .unwrap();
        assert_eq!(
            jvb.host_ports,
            [HostPort {
                port: 10000,
                protocol: Protocol::Udp
            }]
        );
        assert_eq!(
            jvb.readiness,
            Some(Probe::Http {
                port: 8080,
                path: "/about/health".to_owned()
            })
        );
        let ports: Vec<(&str, u16, Option<u16>)> = made
            .ports
            .iter()
            .map(|p| (p.name.as_str(), p.port, p.host_port))
            .collect();
        assert_eq!(
            ports,
            [
                ("http", 8000, Some(8480)),
                ("colibri", 8080, Some(8481)),
                ("jicofo", 8888, Some(8482))
            ]
        );
        assert!(!serde_json::to_string(&made).unwrap().contains("jwt-secret"));
    }

    #[test]
    fn turn_adds_a_relay_on_tcp_3478_that_prosody_hands_out() {
        let made = spec(
            &Plan {
                turn: true,
                ..plan()
            },
            &secrets(),
        );
        let turn = made
            .containers
            .iter()
            .find(|c| c.name == "meet-turn")
            .unwrap();
        assert_eq!(turn.image, "docker.io/coturn/coturn:4.7.0");
        assert!(turn.read_only);
        assert_eq!(
            turn.host_ports,
            [HostPort {
                port: 3478,
                protocol: Protocol::Tcp
            }]
        );
        assert!(
            turn.args
                .contains(&"--static-auth-secret=$TURN_SECRET".to_owned())
        );
        assert!(turn.args.contains(&"--min-port=49160".to_owned()));
        assert!(turn.args.contains(&"--max-port=49200".to_owned()));
        assert!(turn.args.contains(&"--listening-port=3478".to_owned()));
        assert_eq!(secret_keys(&made, "meet-turn"), ["TURN_SECRET"]);
        assert!(secret_keys(&made, "meet-prosody").contains(&"TURN_CREDENTIALS".to_owned()));
        assert_eq!(
            env(&made, "meet-prosody", "TURN_HOST"),
            Some("meet.work.example.com")
        );
        assert_eq!(env(&made, "meet-prosody", "TURN_PORT"), Some("3478"));
        assert_eq!(env(&made, "meet-prosody", "TURN_TRANSPORT"), Some("tcp"));
        assert_eq!(names().name, "omz-meet");
        assert_eq!(names().containers.len(), 4);
    }
}
