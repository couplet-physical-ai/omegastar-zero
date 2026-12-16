//! Where the daemon reaches the bundled services on K3s.
//! The first start creates their Services, reads back the cluster IPs or node ports
//! and saves the URLs to `server.toml`, so later starts read them without the cluster.
//! URLs already in the file are kept: clear one to look it up again.
//! A service that needs a host of its own goes into the service host registry with the address its runtime gives it.

use std::net::IpAddr;
use std::path::Path;

use omz_core::config::RuntimeKind;
use omz_core::{AppState, Config};
use omz_runtime::{Backend, Endpoint, Runtime, ServiceSpec};
use toml::{Table, Value};
use tracing::info;

use crate::SetupError;
use crate::files::{read_text, write_private};
use crate::host::{self, PublicIp};
use crate::hostnames::{self, Hostname};
use crate::services::{Bundled, shapes};

/// A `server.toml` entry: section, key and value.
type Entry = (&'static str, &'static str, String);

/// Fills in, on K3s, the service URLs, Keycloak's health URL and the daemon's address that `config` lacks,
/// and saves them to `path`.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn resolve(config: &mut Config, path: &Path) -> Result<(), SetupError> {
    if config.runtime.kind != RuntimeKind::K3s {
        return Ok(());
    }
    let mut added = Vec::new();
    if config.runtime.daemon_address.is_none() {
        let found = daemon_address(&host::detect(PublicIp::Skip).await);
        added.extend(found.map(|ip| ("runtime", "daemon_address", ip.to_string())));
    }
    if lacks_urls(config) {
        let runtime = Runtime::from_config(config);
        for (service, shape) in shapes() {
            let endpoints = runtime.endpoints(&shape).await?;
            added.extend(missing(config, service, &endpoints));
        }
    }
    if added.is_empty() {
        return Ok(());
    }
    for (section, key, value) in &added {
        info!(section, key, value, "found on K3s");
    }
    apply(config, &added);
    save(path, &added)
}

/// The machine's first address that is not the loopback, which pods reach the daemon at.
fn daemon_address(hosts: &[IpAddr]) -> Option<IpAddr> {
    hosts.iter().copied().find(|ip| !ip.is_loopback())
}

fn lacks_urls(config: &Config) -> bool {
    config.keycloak.url.is_none()
        || config.vault.url.is_none()
        || config.zulip.url.is_none()
        || config.runtime.keycloak_health_url.is_none()
}

/// The entries `config` lacks for `service`, from where its ports are reached.
fn missing(config: &Config, service: Bundled, endpoints: &[Endpoint]) -> Vec<Entry> {
    let at = |name: &str| {
        endpoints
            .iter()
            .find(|endpoint| endpoint.name == name)
            .map(|endpoint| endpoint.addr)
    };
    let mut entries = Vec::new();
    let mut add = |unset: bool, entry: Option<Entry>| {
        if unset {
            entries.extend(entry);
        }
    };
    match service {
        Bundled::Keycloak => {
            add(
                config.keycloak.url.is_none(),
                at("http").map(|addr| ("keycloak", "url", format!("http://{addr}/kc"))),
            );
            add(
                config.runtime.keycloak_health_url.is_none(),
                at("management").map(|addr| {
                    let url = format!("http://{addr}/kc/health/ready");
                    ("runtime", "keycloak_health_url", url)
                }),
            );
        }
        Bundled::Vaultwarden => add(
            config.vault.url.is_none(),
            at("http").map(|addr| ("vault", "url", format!("http://{addr}/vault"))),
        ),
        Bundled::Zulip => add(
            config.zulip.url.is_none(),
            at("http").map(|addr| ("zulip", "url", format!("http://{addr}"))),
        ),
    }
    entries
}

fn apply(config: &mut Config, entries: &[Entry]) {
    for (section, key, value) in entries {
        let value = Some(value.clone());
        match (*section, *key) {
            ("keycloak", "url") => config.keycloak.url = value,
            ("vault", "url") => config.vault.url = value,
            ("zulip", "url") => config.zulip.url = value,
            ("runtime", "keycloak_health_url") => config.runtime.keycloak_health_url = value,
            ("runtime", "daemon_address") => {
                config.runtime.daemon_address = value.and_then(|ip| ip.parse().ok());
            }
            _ => {}
        }
    }
}

/// Adds `entries` to the TOML file at `path`, keeping everything else, mode 0600.
fn save(path: &Path, entries: &[Entry]) -> Result<(), SetupError> {
    let mut table: Table = if path.exists() {
        toml::from_str(&read_text(path)?).map_err(|source| SetupError::Toml {
            path: path.to_owned(),
            source,
        })?
    } else {
        Table::new()
    };
    for (section, key, value) in entries {
        let entry = table
            .entry(*section)
            .or_insert_with(|| Value::Table(Table::new()));
        if let Some(inner) = entry.as_table_mut() {
            inner.insert((*key).to_owned(), Value::String(value.clone()));
        }
    }
    write_private(path, table.to_string().as_bytes())
}

/// Serves port `port` of `spec` at `<prefix>.<domain>`, or a dedicated port without a domain, through the service
/// host registry as `service`. The upstream is where the runtime runs the port: the loopback on podman, the Service's
/// cluster IP or node port on K3s.
#[cfg_attr(test, mutants::skip)]
pub async fn serve_on_host(
    state: &AppState,
    service: &str,
    prefix: &str,
    spec: &ServiceSpec,
    port: &str,
) -> Result<hostnames::Entry, SetupError> {
    let endpoints = Runtime::from_config(state.config()).endpoints(spec).await?;
    let upstream = upstream(&endpoints, port).ok_or_else(|| SetupError::Invalid {
        code: "unknown_port",
        message: format!("{} has no port named {port}", spec.name),
    })?;
    let hostname = Hostname {
        service: service.to_owned(),
        prefix: prefix.to_owned(),
        upstream,
        port: None,
    };
    hostnames::register(state, hostname).await
}

/// The registry's `host:port` for the endpoint named `port`.
fn upstream(endpoints: &[Endpoint], port: &str) -> Option<String> {
    endpoints
        .iter()
        .find(|endpoint| endpoint.name == port)
        .map(|endpoint| endpoint.addr.to_string())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use omz_core::Config;
    use omz_core::config::RuntimeKind;
    use omz_runtime::Endpoint;

    use super::{apply, daemon_address, lacks_urls, missing, save, upstream};
    use crate::services::Bundled;

    fn endpoint(name: &str, addr: &str) -> Endpoint {
        Endpoint {
            name: name.to_owned(),
            addr: addr.parse().unwrap(),
        }
    }

    #[test]
    fn a_host_proxies_to_the_named_port_where_the_runtime_runs_it() {
        let endpoints = [
            endpoint("http", "10.43.0.8:8180"),
            endpoint("management", "10.43.0.8:9180"),
        ];
        assert_eq!(
            upstream(&endpoints, "management").as_deref(),
            Some("10.43.0.8:9180")
        );
        assert_eq!(
            upstream(&endpoints, "http").as_deref(),
            Some("10.43.0.8:8180")
        );
        assert_eq!(upstream(&endpoints, "admin"), None);
    }

    #[test]
    fn urls_come_from_the_service_ports_and_only_fill_gaps() {
        let mut config = Config::default();
        let keycloak = [
            endpoint("http", "10.43.0.6:8180"),
            endpoint("management", "10.43.0.6:9180"),
        ];
        assert_eq!(
            missing(&config, Bundled::Keycloak, &keycloak),
            [
                ("keycloak", "url", "http://10.43.0.6:8180/kc".to_owned()),
                (
                    "runtime",
                    "keycloak_health_url",
                    "http://10.43.0.6:9180/kc/health/ready".to_owned()
                ),
            ]
        );
        let vault = [endpoint("http", "192.0.2.10:30280")];
        assert_eq!(
            missing(&config, Bundled::Vaultwarden, &vault),
            [("vault", "url", "http://192.0.2.10:30280/vault".to_owned())]
        );
        let zulip = [endpoint("http", "10.43.0.8:80")];
        assert_eq!(
            missing(&config, Bundled::Zulip, &zulip),
            [("zulip", "url", "http://10.43.0.8:80".to_owned())]
        );
        assert_eq!(missing(&config, Bundled::Zulip, &[]).len(), 0);
        config.keycloak.url = Some("http://mine/kc".to_owned());
        config.zulip.url = Some("http://mine".to_owned());
        assert_eq!(missing(&config, Bundled::Keycloak, &keycloak).len(), 1);
        assert_eq!(missing(&config, Bundled::Zulip, &zulip).len(), 0);
    }

    #[test]
    fn one_missing_url_is_enough_to_look_them_up() {
        let filled = || {
            let mut config = Config::default();
            config.keycloak.url = Some("http://10.43.0.6:8180/kc".to_owned());
            config.vault.url = Some("http://10.43.0.7:8280/vault".to_owned());
            config.zulip.url = Some("http://10.43.0.8:80".to_owned());
            config.runtime.keycloak_health_url =
                Some("http://10.43.0.6:9180/kc/health/ready".to_owned());
            config
        };
        assert!(!lacks_urls(&filled()));
        let clears: [fn(&mut Config); 4] = [
            |config| config.keycloak.url = None,
            |config| config.vault.url = None,
            |config| config.zulip.url = None,
            |config| config.runtime.keycloak_health_url = None,
        ];
        for clear in clears {
            let mut config = filled();
            clear(&mut config);
            assert!(lacks_urls(&config));
        }
    }

    #[test]
    fn found_values_land_in_the_config_and_the_file() {
        let mut config = Config::default();
        config.runtime.kind = RuntimeKind::K3s;
        assert!(lacks_urls(&config));
        let entries = [
            ("keycloak", "url", "http://10.43.0.6:8180/kc".to_owned()),
            (
                "runtime",
                "keycloak_health_url",
                "http://10.43.0.6:9180/kc/health/ready".to_owned(),
            ),
            ("vault", "url", "http://10.43.0.7:8280/vault".to_owned()),
            ("zulip", "url", "http://10.43.0.8:80".to_owned()),
            ("runtime", "daemon_address", "192.0.2.5".to_owned()),
            ("runtime", "unknown", "x".to_owned()),
        ];
        apply(&mut config, &entries);
        assert!(!lacks_urls(&config));
        assert_eq!(
            config.vault.url.as_deref(),
            Some("http://10.43.0.7:8280/vault")
        );
        assert_eq!(
            config.runtime.daemon_address,
            Some("192.0.2.5".parse().unwrap())
        );
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.toml");
        fs::write(
            &path,
            "listen = \"0.0.0.0:7443\"\n[runtime]\nkind = \"k3s\"\n",
        )
        .unwrap();
        save(&path, &entries[..5]).unwrap();
        let saved = Config::load_with(&path, |_| None).unwrap();
        assert_eq!(saved.runtime.kind, RuntimeKind::K3s);
        assert_eq!(saved.listen.port(), 7443);
        assert_eq!(saved.keycloak.url, config.keycloak.url);
        assert_eq!(saved.zulip.url, config.zulip.url);
        assert_eq!(
            saved.runtime.keycloak_health_url,
            config.runtime.keycloak_health_url
        );
        assert_eq!(saved.runtime.daemon_address, config.runtime.daemon_address);
        let fresh = dir.path().join("new.toml");
        save(&fresh, &entries[2..3]).unwrap();
        let made = Config::load_with(&fresh, |_| None).unwrap();
        assert_eq!(made.vault.url, config.vault.url);
        fs::write(&path, "not toml [").unwrap();
        assert!(save(&path, &entries).is_err());
    }

    #[test]
    fn the_daemon_address_skips_the_loopback() {
        let hosts = ["127.0.0.1".parse().unwrap(), "192.0.2.5".parse().unwrap()];
        assert_eq!(daemon_address(&hosts), Some("192.0.2.5".parse().unwrap()));
        assert_eq!(daemon_address(&hosts[..1]), None);
    }
}
