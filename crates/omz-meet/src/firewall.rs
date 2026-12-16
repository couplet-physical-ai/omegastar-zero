//! The firewall preflight: what keeps browsers from sending meeting media to this server.
//! It reads the host firewall (ufw, firewalld) and whether another program holds the media port.
//! It cannot see a router or a cloud security group, so it always names the port to open there.

use std::io::ErrorKind;
use std::net::{Ipv4Addr, UdpSocket};
use std::time::Duration;

use omz_runtime::Health;
use tokio::process::Command;
use tokio::time::timeout;

use crate::pod::{MEDIA_PORT, TURN_PORT};

const QUICK: Duration = Duration::from_secs(5);

/// Whether the pod runs a TURN server, which needs its own port.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Turn {
    Off,
    On,
}

impl From<bool> for Turn {
    fn from(on: bool) -> Self {
        if on { Self::On } else { Self::Off }
    }
}

/// What the host firewalls answered; `None` where the tool is missing or did not answer.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Probe {
    /// `ufw status` output.
    pub(crate) ufw: Option<String>,
    /// `firewall-cmd --state` succeeded and `--list-ports` printed this.
    pub(crate) firewalld_ports: Option<String>,
    /// Another program holds the media port, and the meeting pod is not running.
    pub(crate) media_port_taken: bool,
}

/// Whether `ufw status` shows an active firewall without a rule that allows `port`/`protocol`.
fn ufw_blocks(status: &str, port: u16, protocol: &str) -> bool {
    let active = status
        .lines()
        .any(|line| line.trim().eq_ignore_ascii_case("status: active"));
    let rule = format!("{port}/{protocol}");
    let allowed = status.lines().any(|line| {
        let mut words = line.split_whitespace();
        words.next() == Some(rule.as_str()) && line.contains("ALLOW")
    });
    active && !allowed
}

/// Whether `firewall-cmd --list-ports` output lacks `port`/`protocol`.
fn firewalld_blocks(ports: &str, port: u16, protocol: &str) -> bool {
    let rule = format!("{port}/{protocol}");
    !ports.split_whitespace().any(|open| open == rule)
}

/// Advice for the firewall state in `probe`, with TURN on or off.
pub(crate) fn advice(probe: &Probe, turn: Turn) -> Vec<String> {
    let mut list = vec![format!(
        "Meetings carry audio and video on UDP port {MEDIA_PORT}: open it to this server in any \
         router or cloud firewall (on a home network, forward it on the router for people outside)."
    )];
    let mut wanted = vec![(MEDIA_PORT, "udp")];
    if turn == Turn::On {
        list.push(format!(
            "TURN is on: also open TCP port {TURN_PORT}, for people on networks that block UDP."
        ));
        wanted.push((TURN_PORT, "tcp"));
    }
    for (port, protocol) in &wanted {
        if let Some(status) = &probe.ufw
            && ufw_blocks(status, *port, protocol)
        {
            list.push(format!(
                "ufw is on and does not allow {port}/{protocol}: run `sudo ufw allow {port}/{protocol}`."
            ));
        }
        if let Some(ports) = &probe.firewalld_ports
            && firewalld_blocks(ports, *port, protocol)
        {
            list.push(format!(
                "firewalld does not allow {port}/{protocol}: run `sudo firewall-cmd --permanent \
                 --add-port={port}/{protocol} && sudo firewall-cmd --reload`."
            ));
        }
    }
    if probe.media_port_taken {
        list.push(format!(
            "Another program already uses UDP port {MEDIA_PORT}; stop it, or meetings cannot carry \
             audio and video."
        ));
    }
    list
}

/// Whether binding UDP `port` fails because something holds it.
fn port_taken(port: u16) -> bool {
    match UdpSocket::bind((Ipv4Addr::UNSPECIFIED, port)) {
        Ok(_) => false,
        Err(error) => error.kind() == ErrorKind::AddrInUse,
    }
}

/// The standard output of `program args`, when it runs and succeeds in time.
#[cfg_attr(test, mutants::skip)]
async fn output(program: &str, args: &[&str]) -> Option<String> {
    let run = Command::new(program).args(args).kill_on_drop(true).output();
    match timeout(QUICK, run).await {
        Ok(Ok(out)) if out.status.success() => {
            Some(String::from_utf8_lossy(&out.stdout).into_owned())
        }
        Ok(_) | Err(_) => None,
    }
}

/// Reads the host firewalls; `health` is the meeting pod's, which holds the media port itself when ready.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn probe(health: Option<Health>) -> Probe {
    let ufw = output("ufw", &["status"]).await;
    let firewalld_ports = match output("firewall-cmd", &["--state"]).await {
        Some(_) => output("firewall-cmd", &["--list-ports"]).await,
        None => None,
    };
    Probe {
        ufw,
        firewalld_ports,
        media_port_taken: health != Some(Health::Ready) && port_taken(MEDIA_PORT),
    }
}

#[cfg(test)]
mod tests {
    use std::net::{Ipv4Addr, UdpSocket};

    use super::{Probe, Turn, advice, firewalld_blocks, port_taken, ufw_blocks};

    const UFW_OPEN: &str = "Status: active\n\nTo                         Action      From\n--                         ------      ----\n22/tcp                     ALLOW       Anywhere\n10000/udp                  ALLOW       Anywhere\n";
    const UFW_CLOSED: &str = "Status: active\n\nTo                         Action      From\n--                         ------      ----\n22/tcp                     ALLOW       Anywhere\n10000/udp                  DENY        Anywhere\n";

    #[test]
    fn ufw_blocks_only_when_active_without_an_allow_rule() {
        assert!(!ufw_blocks(UFW_OPEN, 10000, "udp"));
        assert!(ufw_blocks(UFW_CLOSED, 10000, "udp"));
        assert!(ufw_blocks(UFW_OPEN, 3478, "tcp"));
        assert!(!ufw_blocks("Status: inactive\n", 10000, "udp"));
        assert!(ufw_blocks(
            "Status: active\n110000/udp ALLOW Anywhere\n",
            10000,
            "udp"
        ));
    }

    #[test]
    fn firewalld_blocks_ports_it_does_not_list() {
        assert!(!firewalld_blocks("443/tcp 10000/udp\n", 10000, "udp"));
        assert!(firewalld_blocks("443/tcp 10000/tcp\n", 10000, "udp"));
        assert!(firewalld_blocks("", 3478, "tcp"));
    }

    #[test]
    fn advice_names_the_media_port_and_each_blocking_firewall() {
        let quiet = advice(&Probe::default(), Turn::Off);
        assert_eq!(quiet.len(), 1);
        assert!(quiet.iter().all(|line| line.contains("UDP port 10000")));
        let turn = advice(&Probe::default(), Turn::On);
        assert_eq!(turn.len(), 2);
        assert!(turn.iter().any(|line| line.contains("TCP port 3478")));
        let blocked = advice(
            &Probe {
                ufw: Some(UFW_CLOSED.to_owned()),
                firewalld_ports: Some("443/tcp".to_owned()),
                media_port_taken: true,
            },
            Turn::On,
        );
        assert!(
            blocked
                .iter()
                .any(|l| l.contains("sudo ufw allow 10000/udp"))
        );
        assert!(
            blocked
                .iter()
                .any(|l| l.contains("sudo ufw allow 3478/tcp"))
        );
        assert!(blocked.iter().any(|l| l.contains("--add-port=10000/udp")));
        assert!(blocked.iter().any(|l| l.contains("--add-port=3478/tcp")));
        assert!(blocked.iter().any(|l| l.contains("Another program")));
        assert_eq!(blocked.len(), 7);
        let open = advice(
            &Probe {
                ufw: Some(UFW_OPEN.to_owned()),
                firewalld_ports: Some("10000/udp".to_owned()),
                media_port_taken: false,
            },
            Turn::Off,
        );
        assert_eq!(open.len(), 1);
        assert_eq!(Turn::from(true), Turn::On);
        assert_eq!(Turn::from(false), Turn::Off);
    }

    #[test]
    fn a_held_port_is_seen_and_a_free_one_is_not() {
        let held = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap();
        let port = held.local_addr().unwrap().port();
        assert!(port_taken(port));
        drop(held);
        assert!(!port_taken(port));
    }
}
