//! Turning the meeting service on and off with the domain, and reading its state.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::{Arc, Once};
use std::time::Duration;

use omz_core::{AppState, Result, settings};
use omz_runtime::{Backend, Endpoint, Health, Policy, Runtime, RuntimeError, ServiceSpec};
use omz_setup::domain::{self, BoxFuture, DomainService};
use omz_setup::hostnames::{self, Hostname};
use omz_setup::{Setup, SetupError};
use serde::{Deserialize, Serialize};
use tokio::runtime::Handle;
use tokio::time::{Instant, sleep};
use tracing::{info, warn};

use crate::pod::{self, BRIDGE, COLIBRI, Plan, WEB};
use crate::secrets::Secrets;
use crate::{ID, MeetError, firewall, live};

/// Settings key of [`Saved`].
pub(crate) const STATE: &str = "meet.state";
/// The service host prefix: meetings are at `meet.<domain>`.
const PREFIX: &str = "meet";
/// Long enough for the first image pull.
const STARTUP: Duration = Duration::from_secs(300);
const POLL: Duration = Duration::from_secs(2);
/// An address on no network; connecting a UDP socket to it only picks the outgoing interface.
const ROUTE_PROBE: (Ipv4Addr, u16) = (Ipv4Addr::new(192, 0, 2, 1), 9);

/// What the server keeps about meetings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Saved {
    /// The domain meetings run under; `None` while they are off.
    pub(crate) domain: Option<String>,
    /// Adds a TURN server on TCP 3478.
    #[serde(default)]
    pub(crate) turn: bool,
    /// Replaces the addresses the bridge advertises, such as a cloud server's public IP.
    #[serde(default)]
    pub(crate) advertise_ips: Vec<IpAddr>,
}

pub(crate) async fn saved(state: &AppState) -> Result<Saved> {
    Ok(settings::get(state.db()?.pool(), STATE)
        .await?
        .unwrap_or_default())
}

pub(crate) async fn save(state: &AppState, saved: &Saved) -> Result<()> {
    settings::set(state.db()?.pool(), STATE, saved).await
}

/// The addresses the bridge advertises: the saved ones, else the server's address and its outgoing one.
pub(crate) fn advertise(
    saved: &[IpAddr],
    address: IpAddr,
    outgoing: Option<IpAddr>,
) -> Vec<IpAddr> {
    if !saved.is_empty() {
        return saved.to_vec();
    }
    let mut list = vec![address];
    if let Some(ip) = outgoing
        && ip != address
    {
        list.push(ip);
    }
    list
}

/// The address this host sends from to reach other networks, such as its LAN address behind a router.
#[cfg_attr(test, mutants::skip)]
fn outgoing_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect(ROUTE_PROBE).ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_unspecified()).then_some(ip)
}

/// The address of the port named `name`.
pub(crate) fn endpoint(endpoints: &[Endpoint], name: &str) -> Option<SocketAddr> {
    endpoints
        .iter()
        .find(|endpoint| endpoint.name == name)
        .map(|endpoint| endpoint.addr)
}

/// Waits until the web app and the bridge answer.
#[cfg_attr(test, mutants::skip)]
async fn wait_ready(
    state: &AppState,
    runtime: &Runtime,
    spec: &ServiceSpec,
) -> Result<(), MeetError> {
    let deadline = Instant::now() + STARTUP;
    loop {
        let endpoints = runtime.endpoints(spec).await?;
        if let (Some(web), Some(colibri)) =
            (endpoint(&endpoints, WEB), endpoint(&endpoints, COLIBRI))
            && live::answers(state.http(), web, "/").await
            && live::answers(state.http(), colibri, "/about/health").await
        {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(SetupError::Unhealthy {
                service: pod::SERVICE,
                seconds: STARTUP.as_secs(),
                logs: format!("\n{}", runtime.logs(BRIDGE, 20).await),
            }
            .into());
        }
        sleep(POLL).await;
    }
}

/// Points chat's video call button at the redirector, or turns it off; chat may be off, so failures only warn.
#[cfg_attr(test, mutants::skip)]
async fn chat_button(state: &AppState, domain: Option<&str>) {
    let url = domain.map(|domain| format!("https://{domain}/meet"));
    if let Err(error) = omz_chat::set_video_calls(state, url.as_deref()).await {
        warn!(%error, "cannot set the chat video call button");
    }
}

/// Starts the pod for `plan` and waits until it answers; returns where its web app listens.
#[cfg_attr(test, mutants::skip)]
async fn start(state: &AppState, plan: &Plan) -> Result<SocketAddr, MeetError> {
    let secrets = Secrets::load_or_create(&state.config().data_dir)?;
    let runtime = Runtime::from_config(state.config());
    let spec = pod::spec(plan, &secrets);
    let applied = runtime.ensure(&spec, Policy::IfChanged).await?;
    info!(?applied, domain = plan.domain, "meetings starting");
    wait_ready(state, &runtime, &spec).await?;
    let endpoints = runtime.endpoints(&spec).await?;
    Ok(endpoint(&endpoints, WEB).ok_or(RuntimeError::NoAddress {
        service: pod::SERVICE.to_owned(),
        what: "web",
    })?)
}

/// Starts the meeting pod for `domain`, serves it at `meet.<domain>` and remembers it is on.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn turn_on(
    state: &AppState,
    domain: &str,
    address: IpAddr,
) -> Result<(), MeetError> {
    let mut kept = saved(state).await?;
    let plan = Plan {
        domain: domain.to_owned(),
        advertise: advertise(&kept.advertise_ips, address, outgoing_ip()),
        turn: kept.turn,
    };
    let web = start(state, &plan).await?;
    hostnames::register(
        state,
        Hostname {
            service: ID.to_owned(),
            prefix: PREFIX.to_owned(),
            upstream: web.to_string(),
            port: None,
        },
    )
    .await?;
    kept.domain = Some(domain.to_owned());
    save(state, &kept).await?;
    chat_button(state, Some(domain)).await;
    info!(domain, "meetings on");
    Ok(())
}

/// Removes the meeting pod and its service host and remembers it is off.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn turn_off(state: &AppState) -> Result<(), MeetError> {
    let runtime = Runtime::from_config(state.config());
    runtime.remove(&pod::any_spec()).await?;
    hostnames::unregister(state, ID).await?;
    let mut kept = saved(state).await?;
    kept.domain = None;
    save(state, &kept).await?;
    chat_button(state, None).await;
    info!("meetings off");
    Ok(())
}

/// The runtime's view of the pod, or `None` when it cannot be asked.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn health(state: &AppState) -> Option<Health> {
    Runtime::from_config(state.config())
        .health(&pod::any_spec())
        .await
        .ok()
}

/// Where the daemon reaches the pod's ports.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn endpoints(state: &AppState) -> Vec<Endpoint> {
    Runtime::from_config(state.config())
        .endpoints(&pod::any_spec())
        .await
        .unwrap_or_default()
}

/// Meetings in the domain flow.
#[derive(Debug, Default)]
pub struct Meet;

impl DomainService for Meet {
    fn id(&self) -> &'static str {
        domain::MEET
    }

    fn label(&self) -> &'static str {
        "Meetings"
    }

    fn enabled<'a>(&'a self, setup: &'a Setup) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            saved(setup.app())
                .await
                .is_ok_and(|kept| kept.domain.is_some())
        })
    }

    fn check<'a>(&'a self, setup: &'a Setup, _domain: &'a str) -> BoxFuture<'a, Vec<String>> {
        Box::pin(async move {
            let kept = saved(setup.app()).await.unwrap_or_default();
            let probe = firewall::probe(health(setup.app()).await).await;
            firewall::advice(&probe, kept.turn.into())
        })
    }

    fn enable<'a>(
        &'a self,
        setup: &'a Setup,
        domain: &'a str,
    ) -> BoxFuture<'a, Result<(), SetupError>> {
        Box::pin(async move {
            turn_on(setup.app(), domain, setup.address())
                .await
                .map_err(SetupError::from)
        })
    }

    fn disable<'a>(&'a self, setup: &'a Setup) -> BoxFuture<'a, Result<(), SetupError>> {
        Box::pin(async move { turn_off(setup.app()).await.map_err(SetupError::from) })
    }
}

/// Adds Meetings to the domain flow, and once the server runs, brings the pod in line with the saved state:
/// started again after a restart or an upgrade, or removed when the domain went away.
#[cfg_attr(test, mutants::skip)]
pub(crate) fn register() {
    static STARTED: Once = Once::new();
    domain::add_service(Arc::new(Meet));
    if STARTED.is_completed() {
        return;
    }
    let Ok(handle) = Handle::try_current() else {
        return;
    };
    let Some(setup) = omz_setup::running() else {
        return;
    };
    STARTED.call_once(|| ());
    handle.spawn(async move {
        let state = setup.app();
        let Ok(kept) = saved(state).await else {
            return;
        };
        let result = match (kept.domain, setup.current_domain()) {
            (Some(_), Some(domain)) => turn_on(state, &domain, setup.address()).await,
            (Some(_), None) => turn_off(state).await,
            (None, _) => Ok(()),
        };
        if let Err(error) = result {
            warn!(error = %error.chain(), "cannot bring meetings in line at start-up");
        }
    });
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, SocketAddr};

    use omz_runtime::Endpoint;

    use super::{Meet, Saved, advertise, endpoint};
    use omz_setup::domain::DomainService;

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    #[test]
    fn the_bridge_advertises_saved_addresses_else_public_and_outgoing() {
        assert_eq!(
            advertise(
                &[ip("198.51.100.7")],
                ip("203.0.113.1"),
                Some(ip("10.0.0.4"))
            ),
            [ip("198.51.100.7")]
        );
        assert_eq!(
            advertise(&[], ip("203.0.113.1"), Some(ip("10.0.0.4"))),
            [ip("203.0.113.1"), ip("10.0.0.4")]
        );
        assert_eq!(
            advertise(&[], ip("10.0.0.4"), Some(ip("10.0.0.4"))),
            [ip("10.0.0.4")]
        );
        assert_eq!(advertise(&[], ip("10.0.0.4"), None), [ip("10.0.0.4")]);
    }

    #[test]
    fn endpoints_are_found_by_port_name() {
        let addr: SocketAddr = "127.0.0.1:8480".parse().unwrap();
        let list = [
            Endpoint {
                name: "colibri".to_owned(),
                addr: "127.0.0.1:8481".parse().unwrap(),
            },
            Endpoint {
                name: "http".to_owned(),
                addr,
            },
        ];
        assert_eq!(endpoint(&list, "http"), Some(addr));
        assert_eq!(endpoint(&list, "jicofo"), None);
    }

    #[test]
    fn meetings_name_themselves_in_the_domain_flow() {
        assert_eq!(Meet.id(), "meet");
        assert_eq!(Meet.label(), "Meetings");
        let old: Saved = serde_json::from_str(r#"{"domain":"work.example.com"}"#).unwrap();
        assert_eq!(old.domain.as_deref(), Some("work.example.com"));
        assert!(!old.turn);
        assert_eq!(old.advertise_ips.len(), 0);
    }
}
