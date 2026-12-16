//! The domain after setup: the preflight check, the change itself, and what the server shows about it.

use std::fmt::Debug;
use std::future::Future;
use std::io::ErrorKind;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use omz_core::{AppState, settings};
use serde::Serialize;
use tokio::net::{TcpListener, TcpStream, lookup_host};
use tokio::sync::Mutex as Turn;
use tokio::time::timeout;
use tracing::{info, warn};
use utoipa::ToSchema;

use crate::hostnames::HostnameView;
use crate::machine::Setup;
use crate::tls::{CertInfo, CertStatus};
use crate::{SetupError, peers, upgrade};

/// omz-identity's setting that says whether Google sign-in is on; read here, written there.
pub(crate) const GOOGLE_SETTING: &str = "access.google";
const REALM_SETTING: &str = "access.realm";
const DEFAULT_REALM: &str = "omz";
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// Whether port 443 answers on the server's public address.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Port {
    /// Something answered on it, seen from this server.
    Open,
    /// The address refused the connection.
    Closed,
    /// No answer in time: a firewall may drop it, or the network cannot reach its own public address.
    Unknown,
}

/// The DNS answer for one service host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct NameCheck {
    pub name: String,
    pub resolves_to: Vec<String>,
    pub matches: bool,
}

/// The preflight answer: whether certificates can be issued for the domain, and what to fix otherwise.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Check {
    pub domain: String,
    /// This server's addresses; the domain's A/AAAA records must name only these.
    pub expected_ips: Vec<String>,
    pub resolves_to: Vec<String>,
    /// The domain resolves, to this server only.
    pub matches: bool,
    pub port_443: Port,
    /// `matches` and port 443 not closed; `PUT /api/v1/server/domain` refuses otherwise unless `skip_checks`.
    pub ready: bool,
    /// Plain-language next steps, empty when there is nothing to do.
    pub advice: Vec<String>,
    /// The `<prefix>.<domain>` of each service host; these do not block `ready`.
    pub hostnames: Vec<NameCheck>,
}

/// What the DNS and port probes found, before judging.
#[derive(Debug, Clone)]
pub(crate) struct Found {
    pub(crate) domain: String,
    pub(crate) expected: Vec<IpAddr>,
    pub(crate) resolved: Vec<IpAddr>,
    pub(crate) port: Port,
    pub(crate) hostnames: Vec<(String, Vec<IpAddr>)>,
}

fn texts(ips: &[IpAddr]) -> Vec<String> {
    ips.iter().map(IpAddr::to_string).collect()
}

/// `203-0-113-7.sslip.io` for `203.0.113.7`: a name that resolves to the address without any DNS setup.
pub fn sslip_name(ip: IpAddr) -> String {
    let dashed = ip.to_string().replace(['.', ':'], "-");
    format!("{dashed}.sslip.io")
}

fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            !(v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_documentation()
                || matches!(v4.octets(), [100, second, ..] if second & 0xc0 == 64))
        }
        IpAddr::V6(v6) => {
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_unique_local()
                || v6.is_unicast_link_local())
        }
    }
}

/// The advice about the domain's records, and whether they name this server only.
fn dns_advice(found: &Found, primary: &str, advice: &mut Vec<String>) -> bool {
    let domain = &found.domain;
    let foreign: Vec<&IpAddr> = found
        .resolved
        .iter()
        .filter(|ip| !found.expected.contains(ip))
        .collect();
    if found.resolved.is_empty() {
        advice.push(format!(
            "{domain} has no DNS record yet. Add an A record for {domain} pointing to {primary}; new records can take a few minutes to show up."
        ));
        return false;
    }
    for ip in &foreign {
        let kind = if ip.is_ipv6() { "AAAA" } else { "A" };
        advice.push(format!(
            "{domain} has an {kind} record for {ip}, which is not this server. Point it to {primary}, or delete it."
        ));
    }
    if !foreign.is_empty() {
        return false;
    }
    if !found.resolved.iter().copied().any(is_public) {
        advice.push(format!(
            "{domain} points to a private address, which a public certificate authority cannot reach. Let's Encrypt cannot issue a certificate for it: upload your own with server.certificate.set (PUT /api/v1/server/certificate)."
        ));
    }
    true
}

fn port_advice(port: Port, primary: &str) -> Option<String> {
    match port {
        Port::Open => None,
        Port::Closed => Some(format!(
            "Port 443 on {primary} refused the connection. Allow inbound TCP 443 in the firewall or cloud security group: the certificate authority connects there to check the domain, and browsers use it."
        )),
        Port::Unknown => Some(format!(
            "Could not confirm from this server that port 443 on {primary} is open to the internet. Make sure inbound TCP 443 is allowed; certificates are issued and renewed through it."
        )),
    }
}

/// Turns what the probes found into the answer and its advice.
pub(crate) fn judge(found: Found) -> Check {
    let primary = found
        .expected
        .first()
        .map_or_else(|| "this server's address".to_owned(), IpAddr::to_string);
    let mut advice = Vec::new();
    let matches = dns_advice(&found, &primary, &mut advice);
    advice.extend(port_advice(found.port, &primary));
    let hostnames: Vec<NameCheck> = found
        .hostnames
        .iter()
        .map(|(name, resolved)| NameCheck {
            name: name.clone(),
            resolves_to: texts(resolved),
            matches: !resolved.is_empty() && resolved.iter().all(|ip| found.expected.contains(ip)),
        })
        .collect();
    let missing: Vec<&str> = hostnames
        .iter()
        .filter(|check| !check.matches)
        .map(|check| check.name.as_str())
        .collect();
    if !missing.is_empty() {
        advice.push(format!(
            "Service hosts {} do not point to {primary} yet. Add one wildcard record *.{} pointing to {primary}, or one record per name.",
            missing.join(", "),
            found.domain
        ));
    }
    if !matches && let Some(ip) = found.expected.first() {
        advice.push(format!(
            "To try it without DNS, use {}: it always resolves to {ip}.",
            sslip_name(*ip)
        ));
    }
    Check {
        ready: matches && found.port != Port::Closed,
        domain: found.domain,
        expected_ips: texts(&found.expected),
        resolves_to: texts(&found.resolved),
        matches,
        port_443: found.port,
        advice,
        hostnames,
    }
}

/// The addresses `name` resolves to, sorted, through the system resolver.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn resolve(name: &str) -> Vec<IpAddr> {
    let answer = timeout(PROBE_TIMEOUT, lookup_host((name, 443))).await;
    let mut ips: Vec<IpAddr> = match answer {
        Ok(Ok(addrs)) => addrs.map(|addr| addr.ip()).collect(),
        Ok(Err(error)) => {
            info!(%name, %error, "no DNS answer");
            Vec::new()
        }
        Err(_elapsed) => Vec::new(),
    };
    ips.sort();
    ips.dedup();
    ips
}

/// Connects to `target:443`, holding a listener there when nothing listens.
/// The answer is then about the network alone: whether it lets connections through.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn probe_443(target: IpAddr) -> Port {
    let any = if target.is_ipv6() {
        IpAddr::from([0u16; 8])
    } else {
        IpAddr::from([0u8; 4])
    };
    // The kernel completes the handshake from the backlog; nothing needs to accept.
    let _listener = TcpListener::bind(SocketAddr::new(any, 443)).await.ok();
    match timeout(PROBE_TIMEOUT, TcpStream::connect((target, 443))).await {
        Ok(Ok(_stream)) => Port::Open,
        Ok(Err(error)) if error.kind() == ErrorKind::ConnectionRefused => Port::Closed,
        Ok(Err(_)) | Err(_) => Port::Unknown,
    }
}

/// Runs the DNS and port checks for `domain` and the service hosts under it.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn preflight(setup: &Setup, domain: &str, wanted: &Wanted) -> Check {
    let expected = setup.hosts().to_vec();
    let resolved = resolve(domain).await;
    let target = resolved
        .iter()
        .copied()
        .find(|ip| expected.contains(ip))
        .or_else(|| expected.first().copied());
    let port = match target {
        Some(ip) => probe_443(ip).await,
        None => Port::Unknown,
    };
    let mut hostnames = Vec::new();
    for entry in setup.hostnames().entries() {
        let name = format!("{}.{domain}", entry.prefix);
        let ips = resolve(&name).await;
        hostnames.push((name, ips));
    }
    let mut check = judge(Found {
        domain: domain.to_owned(),
        expected,
        resolved,
        port,
        hostnames,
    });
    for service in services() {
        if wanted.on.iter().any(|on| on == service.id()) {
            check.advice.extend(service.check(setup, domain).await);
        }
    }
    check
}

/// How far the domain's certificate has come.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DomainStatus {
    /// No domain: the server answers by address with the pinned certificate.
    None,
    Issuing,
    Active,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Problem {
    pub code: String,
    pub message: String,
}

/// Google sign-in, and what the Google OAuth client must allow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Google {
    pub enabled: bool,
    /// The authorized redirect URI to add to the OAuth client in Google Cloud; null without a domain.
    pub redirect_uri: Option<String>,
}

/// Where moving the services to a new address stands.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ApplyStatus {
    #[default]
    Idle,
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, ToSchema)]
pub struct ApplyState {
    pub status: ApplyStatus,
    pub detail: String,
}

/// The server's domain, certificates and Google sign-in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct DomainView {
    pub domain: Option<String>,
    pub status: DomainStatus,
    /// What browsers get: the domain's certificate, or the pinned one without a domain.
    pub certificate: Option<CertInfo>,
    /// SHA-256 of the pinned certificate, which connections by address get.
    pub fingerprint: String,
    pub public_ip: String,
    pub public_url: String,
    pub error: Option<Problem>,
    pub google: Google,
    /// The uploaded certificate, if any; it answers for the names it covers.
    pub custom_certificate: Option<CertInfo>,
    /// Keycloak, Vaultwarden and Zulip moving to a changed address in the background.
    pub apply: ApplyState,
    pub hostnames: Vec<HostnameView>,
    /// Core services that need the domain, such as Meetings.
    pub services: Vec<ServiceView>,
}

/// The redirect URI Google sends people back to: Keycloak's broker endpoint on the domain.
pub fn redirect_uri(domain: &str, realm: &str) -> String {
    format!("https://{domain}/kc/realms/{realm}/broker/google/endpoint")
}

pub(crate) async fn google(app: &AppState, domain: Option<&str>) -> Google {
    let (enabled, realm) = match app.db() {
        Ok(db) => (
            settings::get::<bool>(db.pool(), GOOGLE_SETTING)
                .await
                .ok()
                .flatten()
                .unwrap_or(false),
            settings::get::<String>(db.pool(), REALM_SETTING)
                .await
                .ok()
                .flatten(),
        ),
        Err(_not_ready) => (false, None),
    };
    Google {
        enabled,
        redirect_uri: domain
            .map(|domain| redirect_uri(domain, realm.as_deref().unwrap_or(DEFAULT_REALM))),
    }
}

pub(crate) async fn view(setup: &Setup) -> DomainView {
    let domain = setup.current_domain();
    let resolver = setup.tls().resolver();
    let (status, certificate, error) = match &domain {
        None => (DomainStatus::None, Some(resolver.own_info()), None),
        Some(name) => {
            let state = resolver.name_cert(name);
            let status = match state.status {
                CertStatus::Issuing => DomainStatus::Issuing,
                CertStatus::Active => DomainStatus::Active,
                CertStatus::Error => DomainStatus::Error,
            };
            let error = state.error.map(|message| Problem {
                code: "certificate_failed".to_owned(),
                message,
            });
            (status, state.certificate, error)
        }
    };
    DomainView {
        google: google(setup.app(), domain.as_deref()).await,
        hostnames: setup.hostname_views(),
        services: service_views(setup).await,
        status,
        certificate,
        fingerprint: setup.tls().fingerprint(),
        public_ip: setup.address().to_string(),
        public_url: setup.public().base_url,
        error,
        custom_certificate: resolver.custom(),
        apply: setup.apply().state(),
        domain,
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The background job that moves the services to the current address; one runs at a time, the last change wins.
#[derive(Debug, Default)]
pub(crate) struct Apply {
    state: Mutex<(u64, ApplyState)>,
    pub(crate) turn: Turn<()>,
}

impl Apply {
    pub(crate) fn state(&self) -> ApplyState {
        lock(&self.state).1.clone()
    }

    fn begin(&self, detail: &str) -> u64 {
        let mut state = lock(&self.state);
        state.0 += 1;
        state.1 = ApplyState {
            status: ApplyStatus::Running,
            detail: detail.to_owned(),
        };
        state.0
    }

    /// Records the outcome of job `generation` unless a later change started another.
    fn finish(&self, generation: u64, outcome: Result<String, &SetupError>) {
        let mut state = lock(&self.state);
        if state.0 == generation {
            state.1 = match outcome {
                Ok(detail) => ApplyState {
                    status: ApplyStatus::Done,
                    detail,
                },
                Err(error) => ApplyState {
                    status: ApplyStatus::Failed,
                    detail: error.chain(),
                },
            };
        }
    }
}

/// Moves Keycloak, Vaultwarden and Zulip to the current public URL in the background,
/// then turns the domain services on and off as `wanted` says.
pub(crate) fn reconfigure(setup: &Setup, wanted: Wanted) {
    let detail = "moving sign-in, passwords and chat to the new address";
    spawn_job(setup, detail, |setup| async move {
        reconfigure_services(&setup, &wanted).await
    });
}

/// Turns the domain services on and off as `wanted` says, in the background; for the end of setup.
pub(crate) fn switch_services(setup: &Setup, wanted: Wanted) {
    let detail = "turning on the services that need the domain";
    spawn_job(setup, detail, |setup| async move {
        apply_services(&setup, &wanted)
            .await
            .map(|done| done.join("; "))
    });
}

/// Runs `job` as the apply job, after the one before it.
fn spawn_job<F, Fut>(setup: &Setup, detail: &str, job: F)
where
    F: FnOnce(Setup) -> Fut + Send + 'static,
    Fut: Future<Output = Result<String, SetupError>> + Send,
{
    let generation = setup.apply().begin(detail);
    let setup = setup.clone();
    tokio::spawn(async move {
        let _turn = setup.apply().turn.lock().await;
        let outcome = job(setup.clone()).await;
        if let Err(error) = &outcome {
            warn!(error = %error.chain(), "cannot apply the domain change");
        }
        setup
            .apply()
            .finish(generation, outcome.as_ref().map(Clone::clone));
    });
}

#[cfg_attr(test, mutants::skip)]
async fn reconfigure_services(setup: &Setup, wanted: &Wanted) -> Result<String, SetupError> {
    let url = setup.public().base_url;
    reconfigure_identity(setup.app(), &url).await?;
    upgrade::reconcile(setup).await?;
    let mut done = vec![format!("services use {url}")];
    done.extend(apply_services(setup, wanted).await?);
    Ok(done.join("; "))
}

/// Points sign-in at `url` through [`omz_identity::reconfigure`]: Keycloak's client, redirect URIs, frontend URL,
/// Google sign-in's state and the passkey policy, whose relying party is the new domain.
#[cfg_attr(test, mutants::skip)]
async fn reconfigure_identity(app: &AppState, url: &str) -> Result<(), SetupError> {
    peers::set_public_url(app, url)
        .await
        .map_err(SetupError::from)
}

/// A boxed future, for [`DomainService`] methods.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The id of Meetings, the core service that `meetings` in `PUT /api/v1/server/domain` turns on.
pub const MEET: &str = "meet";

/// A core service that needs the domain, such as Meetings (`meet`).
/// Setting a domain can turn it on in the same step, and removing the domain turns it off.
/// Its owner registers it once with [`add_service`].
/// Every method must be idempotent; they run in the background job that `apply` in the view follows.
pub trait DomainService: Send + Sync + Debug {
    /// Stable id, e.g. `meet`.
    fn id(&self) -> &'static str;
    /// What people call it, e.g. `Meetings`.
    fn label(&self) -> &'static str;
    /// Whether it is on now.
    fn enabled<'a>(&'a self, setup: &'a Setup) -> BoxFuture<'a, bool>;
    /// Extra preflight advice for `domain`, e.g. that UDP 10000 must be open; never blocks `ready`.
    fn check<'a>(&'a self, setup: &'a Setup, domain: &'a str) -> BoxFuture<'a, Vec<String>>;
    /// Turns it on for `domain`: registers its service host, starts its containers.
    fn enable<'a>(
        &'a self,
        setup: &'a Setup,
        domain: &'a str,
    ) -> BoxFuture<'a, Result<(), SetupError>>;
    /// Turns it off: stops its containers, unregisters its service host.
    fn disable<'a>(&'a self, setup: &'a Setup) -> BoxFuture<'a, Result<(), SetupError>>;
}

type Services = Vec<Arc<dyn DomainService>>;

static SERVICES: Mutex<Services> = Mutex::new(Vec::new());

/// Registers `service`, replacing one with the same id.
pub fn add_service(service: Arc<dyn DomainService>) {
    let mut services = lock(&SERVICES);
    services.retain(|known| known.id() != service.id());
    services.push(service);
}

pub(crate) fn services() -> Services {
    lock(&SERVICES).clone()
}

/// A domain service in the view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct ServiceView {
    pub id: String,
    pub label: String,
    pub enabled: bool,
}

pub(crate) async fn service_views(setup: &Setup) -> Vec<ServiceView> {
    let mut views = Vec::new();
    for service in services() {
        views.push(ServiceView {
            id: service.id().to_owned(),
            label: service.label().to_owned(),
            enabled: service.enabled(setup).await,
        });
    }
    views
}

/// What the domain services should become in a change: on, off, or left as they are.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Wanted {
    pub(crate) on: Vec<String>,
    pub(crate) off: Vec<String>,
}

impl Wanted {
    /// Every domain service off, for a removed domain.
    pub(crate) fn all_off() -> Self {
        Self {
            on: Vec::new(),
            off: services().iter().map(|s| s.id().to_owned()).collect(),
        }
    }

    /// Meetings on or off as `asked`, else as `default` (on for a new domain), else unchanged.
    pub(crate) fn meetings(asked: Option<bool>, default: Option<bool>) -> Self {
        match asked.or(default) {
            Some(true) => Self {
                on: vec![MEET.to_owned()],
                off: Vec::new(),
            },
            Some(false) => Self {
                on: Vec::new(),
                off: vec![MEET.to_owned()],
            },
            None => Self::default(),
        }
    }
}

/// Turns the domain services on and off as `wanted` says, for the current domain.
#[cfg_attr(test, mutants::skip)]
async fn apply_services(setup: &Setup, wanted: &Wanted) -> Result<Vec<String>, SetupError> {
    let mut done = Vec::new();
    let domain = setup.current_domain();
    for service in services() {
        let id = service.id();
        if let (true, Some(domain)) = (wanted.on.iter().any(|on| on == id), &domain) {
            service.enable(setup, domain).await?;
            done.push(format!("{} on", service.label()));
        } else if wanted.off.iter().any(|off| off == id) {
            service.disable(setup).await?;
            done.push(format!("{} off", service.label()));
        }
    }
    Ok(done)
}

#[cfg(test)]
mod tests {
    use std::net::IpAddr;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use tokio::time::sleep;

    use super::{
        Apply, ApplyStatus, BoxFuture, DomainService, Found, MEET, Port, ServiceView, Wanted,
        add_service, apply_services, is_public, judge, redirect_uri, service_views, services,
        sslip_name, switch_services,
    };
    use crate::SetupError;
    use crate::machine::Setup;
    use crate::testing::fixture;

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    fn found(resolved: &[&str], port: Port) -> Found {
        Found {
            domain: "work.example.com".to_owned(),
            expected: vec![ip("34.120.0.7"), ip("10.0.0.4")],
            resolved: resolved.iter().map(|text| ip(text)).collect(),
            port,
            hostnames: Vec::new(),
        }
    }

    #[test]
    fn sslip_names_resolve_to_the_address_they_spell() {
        assert_eq!(sslip_name(ip("18.234.146.232")), "18-234-146-232.sslip.io");
        assert_eq!(sslip_name(ip("2001:db8::1")), "2001-db8--1.sslip.io");
    }

    #[test]
    fn private_and_special_addresses_are_not_public() {
        for text in [
            "10.1.2.3",
            "192.168.1.1",
            "172.16.0.1",
            "127.0.0.1",
            "169.254.1.1",
            "0.0.0.0",
            "192.0.2.1",
            "100.64.0.1",
            "100.127.255.255",
            "::1",
            "::",
            "fd00::1",
            "fe80::1",
        ] {
            assert!(!is_public(ip(text)), "{text}");
        }
        for text in ["18.234.146.232", "100.128.0.1", "100.63.255.255", "2600::1"] {
            assert!(is_public(ip(text)), "{text}");
        }
    }

    #[test]
    fn a_domain_pointing_here_with_443_open_is_ready_without_advice() {
        let check = judge(found(&["34.120.0.7"], Port::Open));
        assert!(check.matches);
        assert!(check.ready);
        assert_eq!(check.advice, Vec::<String>::new());
        assert_eq!(check.expected_ips, ["34.120.0.7", "10.0.0.4"]);
        assert_eq!(check.resolves_to, ["34.120.0.7"]);
        assert_eq!(check.port_443, Port::Open);
    }

    #[test]
    fn a_missing_record_names_the_address_to_use_and_an_sslip_name() {
        let check = judge(found(&[], Port::Open));
        assert!(!check.matches);
        assert!(!check.ready);
        let advice = check.advice.join("\n");
        assert!(advice.contains("has no DNS record yet"), "{advice}");
        assert!(advice.contains("A record for work.example.com pointing to 34.120.0.7"));
        assert!(advice.contains("34-120-0-7.sslip.io"), "{advice}");
    }

    #[test]
    fn a_record_for_another_address_is_named_by_kind() {
        let check = judge(found(
            &["34.120.0.7", "203.0.113.9", "2001:db8::9"],
            Port::Open,
        ));
        assert!(!check.matches);
        assert!(!check.ready);
        let advice = check.advice.join("\n");
        assert!(advice.contains("an A record for 203.0.113.9"), "{advice}");
        assert!(
            advice.contains("an AAAA record for 2001:db8::9"),
            "{advice}"
        );
        assert!(advice.contains("sslip.io"));
    }

    #[test]
    fn a_closed_port_blocks_and_an_unknown_one_only_warns() {
        let closed = judge(found(&["34.120.0.7"], Port::Closed));
        assert!(closed.matches);
        assert!(!closed.ready);
        assert!(closed.advice.join(" ").contains("refused the connection"));
        let unknown = judge(found(&["34.120.0.7"], Port::Unknown));
        assert!(unknown.ready);
        assert!(unknown.advice.join(" ").contains("Could not confirm"));
        assert!(!unknown.advice.join(" ").contains("sslip.io"));
    }

    #[test]
    fn a_private_address_suggests_an_uploaded_certificate() {
        let check = judge(found(&["10.0.0.4"], Port::Open));
        assert!(check.matches);
        assert!(check.ready);
        assert!(check.advice.join(" ").contains("private address"));
        let public = judge(found(&["10.0.0.4", "34.120.0.7"], Port::Open));
        assert_eq!(public.advice, Vec::<String>::new());
    }

    #[test]
    fn service_hosts_are_checked_but_do_not_block() {
        let mut found = found(&["34.120.0.7"], Port::Open);
        found.hostnames = vec![
            ("chat.work.example.com".to_owned(), vec![ip("34.120.0.7")]),
            ("erp.work.example.com".to_owned(), Vec::new()),
            (
                "old.work.example.com".to_owned(),
                vec![ip("34.120.0.7"), ip("203.0.113.1")],
            ),
        ];
        let check = judge(found);
        assert!(check.ready);
        let flags: Vec<(&str, bool)> = check
            .hostnames
            .iter()
            .map(|name| (name.name.as_str(), name.matches))
            .collect();
        assert_eq!(
            flags,
            [
                ("chat.work.example.com", true),
                ("erp.work.example.com", false),
                ("old.work.example.com", false)
            ]
        );
        let advice = check.advice.join(" ");
        assert!(
            advice.contains("erp.work.example.com, old.work.example.com"),
            "{advice}"
        );
        assert!(advice.contains("*.work.example.com"));
    }

    #[test]
    fn no_known_address_still_advises() {
        let mut found = found(&[], Port::Unknown);
        found.expected.clear();
        let check = judge(found);
        assert!(!check.ready);
        assert!(check.advice.join(" ").contains("this server's address"));
    }

    #[test]
    fn the_redirect_uri_is_keycloaks_google_broker_endpoint() {
        assert_eq!(
            redirect_uri("work.example.com", "omz"),
            "https://work.example.com/kc/realms/omz/broker/google/endpoint"
        );
    }

    #[test]
    fn meetings_follow_the_request_then_the_default() {
        let on = Wanted {
            on: vec![MEET.to_owned()],
            off: Vec::new(),
        };
        let off = Wanted {
            on: Vec::new(),
            off: vec![MEET.to_owned()],
        };
        assert_eq!(Wanted::meetings(None, Some(true)), on);
        assert_eq!(Wanted::meetings(Some(false), Some(true)), off);
        assert_eq!(Wanted::meetings(Some(true), None), on);
        assert_eq!(Wanted::meetings(None, None), Wanted::default());
    }

    #[test]
    fn a_later_change_wins_over_an_earlier_job() {
        let apply = Apply::default();
        assert_eq!(apply.state().status, ApplyStatus::Idle);
        let first = apply.begin("one");
        assert_eq!(apply.state().status, ApplyStatus::Running);
        assert_eq!(apply.state().detail, "one");
        let second = apply.begin("two");
        apply.finish(first, Ok("old".to_owned()));
        assert_eq!(apply.state().status, ApplyStatus::Running);
        apply.finish(second, Err(&SetupError::NotRoot));
        assert_eq!(apply.state().status, ApplyStatus::Failed);
        assert_ne!(apply.state().detail, "");
        let third = apply.begin("three");
        apply.finish(third, Ok("done".to_owned()));
        assert_eq!(apply.state().status, ApplyStatus::Done);
        assert_eq!(apply.state().detail, "done");
    }

    #[derive(Debug, Default)]
    struct Fake {
        id: &'static str,
        calls: Mutex<Vec<String>>,
    }

    impl DomainService for Fake {
        fn id(&self) -> &'static str {
            self.id
        }
        fn label(&self) -> &'static str {
            "Fake"
        }
        fn enabled<'a>(&'a self, _setup: &'a Setup) -> BoxFuture<'a, bool> {
            Box::pin(async { false })
        }
        fn check<'a>(&'a self, _setup: &'a Setup, domain: &'a str) -> BoxFuture<'a, Vec<String>> {
            Box::pin(async move { vec![format!("open UDP 10000 for {domain}")] })
        }
        fn enable<'a>(
            &'a self,
            _setup: &'a Setup,
            domain: &'a str,
        ) -> BoxFuture<'a, Result<(), SetupError>> {
            self.calls.lock().unwrap().push(format!("on {domain}"));
            Box::pin(async { Ok(()) })
        }
        fn disable<'a>(&'a self, _setup: &'a Setup) -> BoxFuture<'a, Result<(), SetupError>> {
            self.calls.lock().unwrap().push("off".to_owned());
            Box::pin(async { Ok(()) })
        }
    }

    #[tokio::test]
    async fn domain_services_turn_on_with_a_domain_and_off_when_asked() {
        let fake = Arc::new(Fake {
            id: "fake-switch",
            ..Fake::default()
        });
        add_service(Arc::<Fake>::clone(&fake));
        add_service(Arc::<Fake>::clone(&fake));
        assert_eq!(
            services()
                .iter()
                .filter(|s| s.id() == "fake-switch")
                .count(),
            1
        );
        let fx = fixture(&[]);
        let on = Wanted {
            on: vec!["fake-switch".to_owned()],
            off: Vec::new(),
        };
        assert_eq!(
            apply_services(&fx.setup, &on).await.unwrap(),
            Vec::<String>::new()
        );
        fx.setup.announce_domain("work.example.com");
        assert_eq!(apply_services(&fx.setup, &on).await.unwrap(), ["Fake on"]);
        let off = Wanted::all_off();
        assert!(off.off.contains(&"fake-switch".to_owned()));
        assert_eq!(apply_services(&fx.setup, &off).await.unwrap(), ["Fake off"]);
        assert_eq!(*fake.calls.lock().unwrap(), ["on work.example.com", "off"]);
        let view = ServiceView {
            id: "fake-switch".to_owned(),
            label: "Fake".to_owned(),
            enabled: false,
        };
        assert!(service_views(&fx.setup).await.contains(&view));
        switch_services(&fx.setup, on);
        while fx.setup.apply().state().status == ApplyStatus::Running {
            sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(fx.setup.apply().state().detail, "Fake on");
        assert_eq!(fake.calls.lock().unwrap().len(), 3);
    }
}
