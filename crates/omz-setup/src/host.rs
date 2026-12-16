//! The addresses this server is reached at: its public IP, then its own interface addresses.

use std::io;
use std::net::IpAddr;
use std::time::Duration;

use omz_core::crypto::install_crypto_provider;
use serde::Deserialize;
use tokio::process::Command;
use tokio::time::timeout;
use tracing::{info, warn};

/// Overrides the public IP lookup. `none` or an empty value skips it.
pub const PUBLIC_IP_ENV: &str = "OMZ_PUBLIC_IP";
const LOOKUP_URL: &str = "https://api.ipify.org";
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);
/// Interfaces of container and VM bridges and of the K3s pod network, which no client reaches the server through.
const VIRTUAL_PREFIXES: [&str; 8] = [
    "podman", "cni", "flannel", "veth", "docker", "br-", "virbr", "lo",
];

/// How the public IP is found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublicIp {
    Given(IpAddr),
    Lookup,
    Skip,
}

impl PublicIp {
    /// Reads the value of [`PUBLIC_IP_ENV`]; an unset variable means a lookup.
    pub fn from_env(value: Option<&str>) -> Self {
        match value.map(str::trim) {
            None => Self::Lookup,
            Some("" | "none") => Self::Skip,
            Some(text) => text.parse().map_or_else(
                |_| {
                    warn!(value = text, "ignoring an invalid {PUBLIC_IP_ENV}");
                    Self::Lookup
                },
                Self::Given,
            ),
        }
    }
}

/// Public IP first, then the interface addresses, without duplicates. Never empty: falls back to loopback.
pub async fn detect(public: PublicIp) -> Vec<IpAddr> {
    let public = match public {
        PublicIp::Given(ip) => Some(ip),
        PublicIp::Lookup => lookup().await,
        PublicIp::Skip => None,
    };
    let interfaces = match interface_addresses().await {
        Ok(json) => parse_interfaces(&json),
        Err(error) => {
            warn!(%error, "cannot list the network interfaces");
            Vec::new()
        }
    };
    merge(public, interfaces)
}

fn merge(public: Option<IpAddr>, interfaces: Vec<IpAddr>) -> Vec<IpAddr> {
    let mut all: Vec<IpAddr> = public.into_iter().collect();
    for ip in interfaces {
        if !all.contains(&ip) {
            all.push(ip);
        }
    }
    if all.is_empty() {
        all.push(IpAddr::from([127, 0, 0, 1]));
    }
    all
}

#[cfg_attr(test, mutants::skip)]
async fn lookup() -> Option<IpAddr> {
    let answer = fetch_public_ip().await;
    let ip = answer
        .as_deref()
        .ok()
        .and_then(|text| text.trim().parse().ok());
    info!(public_ip = ?ip, answer = ?answer, "looked up the public IP");
    ip
}

#[cfg_attr(test, mutants::skip)]
async fn fetch_public_ip() -> Result<String, reqwest::Error> {
    install_crypto_provider();
    let client = reqwest::Client::builder().timeout(LOOKUP_TIMEOUT).build()?;
    client.get(LOOKUP_URL).send().await?.text().await
}

#[cfg_attr(test, mutants::skip)]
async fn interface_addresses() -> io::Result<String> {
    let run = Command::new("ip")
        .args(["-j", "-4", "addr", "show"])
        .output();
    let output = timeout(Duration::from_secs(5), run).await??;
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[derive(Debug, Deserialize)]
struct Interface {
    ifname: String,
    #[serde(default)]
    addr_info: Vec<Address>,
}

#[derive(Debug, Deserialize)]
struct Address {
    local: Option<IpAddr>,
    scope: Option<String>,
}

/// Global IPv4 addresses from `ip -j -4 addr show`, skipping loopback and container bridges.
fn parse_interfaces(json: &str) -> Vec<IpAddr> {
    let interfaces: Vec<Interface> = serde_json::from_str(json).unwrap_or_default();
    interfaces
        .into_iter()
        .filter(|iface| !VIRTUAL_PREFIXES.iter().any(|p| iface.ifname.starts_with(p)))
        .flat_map(|iface| iface.addr_info)
        .filter(|addr| addr.scope.as_deref() == Some("global"))
        .filter_map(|addr| addr.local)
        .filter(IpAddr::is_ipv4)
        .collect()
}

#[cfg(test)]
mod tests {
    use std::net::IpAddr;

    use super::{PublicIp, detect, merge, parse_interfaces};

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    #[test]
    fn env_value_picks_the_lookup() {
        assert_eq!(PublicIp::from_env(None), PublicIp::Lookup);
        assert_eq!(PublicIp::from_env(Some("none")), PublicIp::Skip);
        assert_eq!(PublicIp::from_env(Some(" ")), PublicIp::Skip);
        assert_eq!(
            PublicIp::from_env(Some("203.0.113.7")),
            PublicIp::Given(ip("203.0.113.7"))
        );
        assert_eq!(PublicIp::from_env(Some("nope")), PublicIp::Lookup);
    }

    #[test]
    fn interfaces_skip_loopback_bridges_and_link_local() {
        let json = r#"[
          {"ifname":"lo","addr_info":[{"family":"inet","local":"127.0.0.1","scope":"host"}]},
          {"ifname":"enp39s0","addr_info":[{"family":"inet","local":"10.0.0.5","scope":"global"},
                                          {"family":"inet","local":"169.254.1.1","scope":"link"}]},
          {"ifname":"podman0","addr_info":[{"family":"inet","local":"10.88.0.1","scope":"global"}]},
          {"ifname":"flannel.1","addr_info":[{"family":"inet","local":"10.42.0.0","scope":"global"}]},
          {"ifname":"cni0","addr_info":[{"family":"inet","local":"10.42.0.1","scope":"global"}]},
          {"ifname":"wg0","addr_info":[{"family":"inet","local":"100.64.0.2","scope":"global"}]},
          {"ifname":"eth1"}
        ]"#;
        assert_eq!(parse_interfaces(json), [ip("10.0.0.5"), ip("100.64.0.2")]);
        assert_eq!(parse_interfaces("not json"), Vec::<IpAddr>::new());
    }

    #[test]
    fn public_comes_first_without_duplicates() {
        assert_eq!(
            merge(
                Some(ip("203.0.113.7")),
                vec![ip("10.0.0.5"), ip("203.0.113.7")]
            ),
            [ip("203.0.113.7"), ip("10.0.0.5")]
        );
        assert_eq!(merge(None, vec![ip("10.0.0.5")]), [ip("10.0.0.5")]);
        assert_eq!(merge(None, Vec::new()), [ip("127.0.0.1")]);
    }

    #[tokio::test]
    async fn a_given_public_ip_leads_the_list() {
        let hosts = detect(PublicIp::Given(ip("203.0.113.7"))).await;
        assert_eq!(hosts.first(), Some(&ip("203.0.113.7")));
        assert!(!hosts.contains(&ip("127.0.0.1")));
    }
}
