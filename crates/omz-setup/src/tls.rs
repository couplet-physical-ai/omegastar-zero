//! The server certificate. A pinned one (self-signed, or `tls_cert`) answers connections by address.
//! With a domain, each of its names gets a certificate from the ACME authority (Let's Encrypt),
//! or from the certificate an admin uploaded when it covers the name.

use std::collections::BTreeMap;
use std::collections::btree_map::Entry;
use std::convert::Infallible;
use std::fmt::{Debug, Display};
use std::fs;
use std::io;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use omz_core::Config;
use omz_core::crypto::crypto_provider;
use rcgen::CertifiedKey as Generated;
use rustls::pki_types::pem::{Error as PemError, PemObject};
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use rustls::{ClientConfig, RootCertStore, ServerConfig};
use rustls_acme::caches::DirCache;
use rustls_acme::{AccountCache, AcmeConfig, AcmeState, CertCache, is_tls_alpn_challenge};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::task::JoinHandle;
use tracing::{info, warn};
use utoipa::ToSchema;
use x509_parser::prelude::{FromDer, GeneralName, X509Certificate};

use crate::SetupError;
use crate::files::{read_text, write_private};

const ACME_ALPN: &[u8] = b"acme-tls/1";
const CUSTOM_CERT: &str = "custom-cert.pem";
const CUSTOM_KEY: &str = "custom-key.pem";

/// The server's TLS identity.
#[derive(Debug, Clone)]
pub struct ServerTls {
    resolver: Arc<CertResolver>,
}

impl ServerTls {
    /// SHA-256 of the pinned leaf certificate's DER, lowercase hex: what clients pin.
    pub fn fingerprint(&self) -> String {
        read(&self.resolver.own).fingerprint.clone()
    }

    pub fn server_config(&self) -> Result<Arc<ServerConfig>, SetupError> {
        let resolver: Arc<dyn ResolvesServerCert> = Arc::<CertResolver>::clone(&self.resolver);
        let mut config = ServerConfig::builder_with_provider(Arc::new(crypto_provider()))
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_cert_resolver(resolver);
        config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec(), ACME_ALPN.to_vec()];
        Ok(Arc::new(config))
    }

    pub fn resolver(&self) -> &Arc<CertResolver> {
        &self.resolver
    }
}

/// Where a certificate comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    /// Made by the server for its addresses; clients pin it.
    SelfSigned,
    /// Issued by the ACME authority, Let's Encrypt unless configured otherwise.
    Acme,
    /// Given by an admin: uploaded, or `tls_cert` in `server.toml`.
    Custom,
}

/// What a certificate says about itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct CertInfo {
    pub source: Source,
    /// DNS names and addresses it covers.
    pub names: Vec<String>,
    /// The issuer's common name, or its whole name when it has none.
    pub issuer: String,
    pub not_after: DateTime<Utc>,
}

impl CertInfo {
    /// Reads the leaf certificate `der`.
    pub fn parse(source: Source, der: &[u8]) -> Result<Self, SetupError> {
        let invalid = |message: String| SetupError::Invalid {
            code: "invalid_certificate",
            message,
        };
        let (_, cert) = X509Certificate::from_der(der)
            .map_err(|error| invalid(format!("the certificate does not parse: {error}")))?;
        let mut names: Vec<String> = Vec::new();
        if let Ok(Some(san)) = cert.subject_alternative_name() {
            names.extend(san.value.general_names.iter().filter_map(san_text));
        }
        if names.is_empty() {
            names.extend(
                cert.subject()
                    .iter_common_name()
                    .filter_map(|cn| cn.as_str().ok())
                    .map(str::to_ascii_lowercase),
            );
        }
        let issuer = cert
            .issuer()
            .iter_common_name()
            .find_map(|cn| cn.as_str().ok())
            .map_or_else(|| cert.issuer().to_string(), str::to_owned);
        let not_after = DateTime::from_timestamp(cert.validity().not_after.timestamp(), 0)
            .ok_or_else(|| invalid("the certificate's expiry is out of range".to_owned()))?;
        Ok(Self {
            source,
            names,
            issuer,
            not_after,
        })
    }

    /// Whether the certificate covers `name`, directly or by a one-label wildcard.
    pub fn covers(&self, name: &str) -> bool {
        let name = name.to_ascii_lowercase();
        self.names.iter().any(|covered| {
            *covered == name
                || covered.strip_prefix("*.").is_some_and(|parent| {
                    name.split_once('.')
                        .is_some_and(|(label, rest)| !label.is_empty() && rest == parent)
                })
        })
    }

    fn expired(&self) -> bool {
        self.not_after <= Utc::now()
    }
}

/// A DNS name or address of the subject alternative names, as text.
fn san_text(name: &GeneralName<'_>) -> Option<String> {
    if let GeneralName::DNSName(dns) = name {
        Some(dns.to_ascii_lowercase())
    } else if let GeneralName::IPAddress(bytes) = name {
        ip_text(bytes)
    } else {
        None
    }
}

fn ip_text(bytes: &[u8]) -> Option<String> {
    let ip = match bytes.len() {
        4 => IpAddr::from(<[u8; 4]>::try_from(bytes).ok()?),
        16 => IpAddr::from(<[u8; 16]>::try_from(bytes).ok()?),
        _ => return None,
    };
    Some(ip.to_string())
}

/// How far the certificate for one name has come.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CertStatus {
    /// Asking the authority; the pinned certificate answers meanwhile.
    Issuing,
    /// Served: issued and not expired, or covered by the uploaded certificate.
    Active,
    /// The last attempt failed; the server keeps retrying with growing pauses.
    Error,
}

/// The certificate state of one DNS name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NameCert {
    pub status: CertStatus,
    pub certificate: Option<CertInfo>,
    pub error: Option<String>,
}

/// What the ACME task of one name has seen.
#[derive(Debug, Clone, Default)]
struct Seen {
    issued: Option<CertInfo>,
    error: Option<String>,
}

impl Seen {
    fn view(&self) -> NameCert {
        let active = self.issued.as_ref().filter(|info| !info.expired());
        let status = match (active, &self.error) {
            (Some(_), _) => CertStatus::Active,
            (None, Some(_)) => CertStatus::Error,
            (None, None) => CertStatus::Issuing,
        };
        NameCert {
            status,
            certificate: self.issued.clone(),
            error: self.error.clone(),
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn read<T>(lock: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(PoisonError::into_inner)
}

fn write<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    lock.write().unwrap_or_else(PoisonError::into_inner)
}

/// The ACME cache in `data_dir/acme`, noting each certificate it loads or stores.
struct Watched {
    dir: DirCache<PathBuf>,
    seen: Arc<Mutex<Seen>>,
}

impl Watched {
    fn note(&self, pem: &[u8]) {
        match issued_info(pem) {
            Ok(info) => lock(&self.seen).issued = Some(info),
            Err(error) => warn!(error = %error.chain(), "cannot read an issued certificate"),
        }
    }
}

/// The leaf of an issued certificate as the ACME cache keeps it: the key and the chain in PEM.
fn issued_info(pem: &[u8]) -> Result<CertInfo, SetupError> {
    let leaf = CertificateDer::pem_slice_iter(pem)
        .next()
        .and_then(Result::ok)
        .ok_or_else(|| SetupError::Invalid {
            code: "invalid_certificate",
            message: "the issued certificate holds no PEM certificate".to_owned(),
        })?;
    CertInfo::parse(Source::Acme, &leaf)
}

#[async_trait]
impl CertCache for Watched {
    type EC = io::Error;

    async fn load_cert(
        &self,
        domains: &[String],
        directory_url: &str,
    ) -> Result<Option<Vec<u8>>, io::Error> {
        let pem = self.dir.load_cert(domains, directory_url).await?;
        if let Some(pem) = &pem {
            self.note(pem);
        }
        Ok(pem)
    }

    async fn store_cert(
        &self,
        domains: &[String],
        directory_url: &str,
        cert: &[u8],
    ) -> Result<(), io::Error> {
        self.note(cert);
        self.dir.store_cert(domains, directory_url, cert).await
    }
}

#[async_trait]
impl AccountCache for Watched {
    type EA = io::Error;

    async fn load_account(
        &self,
        contact: &[String],
        directory_url: &str,
    ) -> Result<Option<Vec<u8>>, io::Error> {
        self.dir.load_account(contact, directory_url).await
    }

    async fn store_account(
        &self,
        contact: &[String],
        directory_url: &str,
        account: &[u8],
    ) -> Result<(), io::Error> {
        self.dir
            .store_account(contact, directory_url, account)
            .await
    }
}

/// The ACME authority and where its account and certificates are kept.
#[derive(Debug, Clone)]
struct Authority {
    directory: String,
    contact: Option<String>,
    /// Trusts only the configured root, for a private or test authority.
    client: Option<Arc<ClientConfig>>,
    cache: PathBuf,
}

impl Authority {
    fn from_config(config: &Config) -> Result<Self, SetupError> {
        let client = match &config.acme.ca_root {
            None => None,
            Some(root) => Some(Arc::new(root_client(root)?)),
        };
        Ok(Self {
            directory: config.acme.directory_url().to_owned(),
            contact: config.acme.contact.clone(),
            client,
            cache: config.data_dir.join("acme"),
        })
    }
}

fn root_client(root: &Path) -> Result<ClientConfig, SetupError> {
    let mut roots = RootCertStore::empty();
    for cert in CertificateDer::pem_file_iter(root).map_err(pem_error(root))? {
        roots.add(cert.map_err(pem_error(root))?)?;
    }
    Ok(
        ClientConfig::builder_with_provider(Arc::new(crypto_provider()))
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots)
            .with_no_client_auth(),
    )
}

/// The certificate task of one name.
#[derive(Debug)]
struct Issuer {
    resolver: Arc<dyn ResolvesServerCert>,
    seen: Arc<Mutex<Seen>>,
    task: Option<JoinHandle<()>>,
}

impl Drop for Issuer {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

/// An uploaded certificate with its key.
#[derive(Debug, Clone)]
pub struct Custom {
    key: Arc<CertifiedKey>,
    pub info: CertInfo,
}

/// What the resolver serves besides the pinned certificate.
#[derive(Debug, Default)]
struct Names {
    domain: Option<String>,
    prefixes: Vec<String>,
    custom: Option<Custom>,
    issuers: BTreeMap<String, Issuer>,
}

impl Names {
    /// The domain and `<prefix>.<domain>` for each prefix, sorted.
    fn wanted(&self) -> Vec<String> {
        let Some(domain) = &self.domain else {
            return Vec::new();
        };
        let mut names = vec![domain.clone()];
        names.extend(
            self.prefixes
                .iter()
                .map(|prefix| format!("{prefix}.{domain}")),
        );
        names.sort();
        names.dedup();
        names
    }
}

/// The pinned certificate, which connections by address get.
#[derive(Debug)]
struct Own {
    key: Arc<CertifiedKey>,
    info: CertInfo,
    fingerprint: String,
}

/// Picks the certificate per connection by the name the client asked for (SNI).
/// The uploaded certificate wins when it covers the name, else the one issued for it, else the pinned one.
/// Connections without a name get the pinned one.
#[derive(Debug)]
pub struct CertResolver {
    own: RwLock<Own>,
    authority: Authority,
    names: RwLock<Names>,
}

impl ResolvesServerCert for CertResolver {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let name = hello.server_name().map(str::to_ascii_lowercase);
        let names = read(&self.names);
        let issuer = name
            .as_ref()
            .and_then(|name| names.issuers.get(name))
            .map(|issuer| Arc::clone(&issuer.resolver));
        if is_tls_alpn_challenge(&hello) {
            return issuer.and_then(|issuer| issuer.resolve(hello));
        }
        if let (Some(name), Some(custom)) = (&name, &names.custom)
            && custom.info.covers(name)
        {
            return Some(Arc::clone(&custom.key));
        }
        drop(names);
        issuer
            .and_then(|issuer| issuer.resolve(hello))
            .or_else(|| Some(self.own_key()))
    }
}

impl CertResolver {
    fn new(own: Own, authority: Authority) -> Self {
        Self {
            own: RwLock::new(own),
            authority,
            names: RwLock::new(Names::default()),
        }
    }

    fn own_key(&self) -> Arc<CertifiedKey> {
        Arc::clone(&read(&self.own).key)
    }

    /// The domain whose names get certificates from the ACME authority (which needs port 443 open to it), or none.
    /// Starts and stops the ACME tasks to match; takes effect for the next connection.
    pub fn set_domain(&self, domain: Option<String>) {
        let mut names = write(&self.names);
        names.domain = domain;
        self.refresh(&mut names);
    }

    /// The service host prefixes: each gets a certificate for `<prefix>.<domain>` while there is a domain.
    pub fn set_prefixes(&self, mut prefixes: Vec<String>) {
        prefixes.sort();
        prefixes.dedup();
        let mut names = write(&self.names);
        names.prefixes = prefixes;
        self.refresh(&mut names);
    }

    /// The uploaded certificate, or none. Names it covers need no ACME certificate.
    pub fn set_custom(&self, custom: Option<Custom>) {
        let mut names = write(&self.names);
        names.custom = custom;
        self.refresh(&mut names);
    }

    pub fn domain(&self) -> Option<String> {
        read(&self.names).domain.clone()
    }

    pub fn custom(&self) -> Option<CertInfo> {
        read(&self.names)
            .custom
            .as_ref()
            .map(|custom| custom.info.clone())
    }

    /// The pinned certificate, which answers connections by address.
    pub fn own_info(&self) -> CertInfo {
        read(&self.own).info.clone()
    }

    /// The names with an ACME task, sorted.
    pub fn acme_names(&self) -> Vec<String> {
        read(&self.names).issuers.keys().cloned().collect()
    }

    /// The certificate state of `name`.
    pub fn name_cert(&self, name: &str) -> NameCert {
        let names = read(&self.names);
        if let Some(custom) = names.custom.as_ref().filter(|c| c.info.covers(name)) {
            let status = if custom.info.expired() {
                CertStatus::Error
            } else {
                CertStatus::Active
            };
            return NameCert {
                status,
                certificate: Some(custom.info.clone()),
                error: custom
                    .info
                    .expired()
                    .then(|| "the uploaded certificate has expired".to_owned()),
            };
        }
        match names.issuers.get(&name.to_ascii_lowercase()) {
            Some(issuer) => lock(&issuer.seen).view(),
            None => NameCert {
                status: CertStatus::Error,
                certificate: None,
                error: Some(format!("{name} has no certificate task")),
            },
        }
    }

    /// Starts an ACME task for each wanted name that the uploaded certificate does not cover; stops the rest.
    fn refresh(&self, names: &mut Names) {
        let wanted: Vec<String> = names
            .wanted()
            .into_iter()
            .filter(|name| !names.custom.as_ref().is_some_and(|c| c.info.covers(name)))
            .collect();
        names.issuers.retain(|name, _| wanted.contains(name));
        for name in wanted {
            if let Entry::Vacant(slot) = names.issuers.entry(name) {
                let issuer = start_issuer(&self.authority, slot.key());
                slot.insert(issuer);
            }
        }
    }

    #[cfg(test)]
    fn set_issuer(
        &self,
        name: &str,
        resolver: Arc<dyn ResolvesServerCert>,
        issued: Option<CertInfo>,
    ) {
        let seen = Arc::new(Mutex::new(Seen {
            issued,
            error: None,
        }));
        write(&self.names).issuers.insert(
            name.to_owned(),
            Issuer {
                resolver,
                seen,
                task: None,
            },
        );
    }
}

/// Starts getting and renewing the certificate for `name` with TLS-ALPN-01.
#[cfg_attr(test, mutants::skip)]
fn start_issuer(authority: &Authority, name: &str) -> Issuer {
    private_dir(&authority.cache);
    let seen = Arc::new(Mutex::new(Seen::default()));
    let cache = Watched {
        dir: DirCache::new(authority.cache.clone()),
        seen: Arc::clone(&seen),
    };
    let state = acme_config(authority, name).cache(cache).state();
    let resolver: Arc<dyn ResolvesServerCert> = state.resolver();
    info!(%name, directory = %authority.directory, "asking for a certificate");
    Issuer {
        resolver,
        task: Some(tokio::spawn(follow(
            state,
            Arc::clone(&seen),
            name.to_owned(),
        ))),
        seen,
    }
}

#[cfg_attr(test, mutants::skip)]
fn acme_config(authority: &Authority, name: &str) -> AcmeConfig<Infallible> {
    let mut config = AcmeConfig::new_with_provider([name], Arc::new(crypto_provider()))
        .directory(&authority.directory);
    if let Some(client) = &authority.client {
        config = config.client_tls_config(Arc::clone(client));
    }
    if let Some(contact) = &authority.contact {
        config = config.contact_push(contact_uri(contact));
    }
    config
}

/// The ACME contact URI for `contact`, written with or without `mailto:`.
fn contact_uri(contact: &str) -> String {
    let address = contact.trim();
    let address = address.strip_prefix("mailto:").unwrap_or(address);
    format!("mailto:{address}")
}

/// Drives the ACME state of `name`, noting the last error until an event succeeds.
#[cfg_attr(test, mutants::skip)]
async fn follow(mut state: AcmeState<io::Error>, seen: Arc<Mutex<Seen>>, name: String) {
    while let Some(event) = state.next().await {
        record(&seen, &name, &event);
    }
}

fn record(seen: &Mutex<Seen>, name: &str, event: &Result<impl Debug, impl Display>) {
    let error = event.as_ref().err().map(ToString::to_string);
    info!(%name, event = ?event.as_ref().ok(), error, "certificate");
    lock(seen).error = error;
}

/// Creates `dir`, mode 0700, warning when it cannot.
#[cfg_attr(test, mutants::skip)]
fn private_dir(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let made = fs::create_dir_all(dir)
        .and_then(|()| fs::set_permissions(dir, fs::Permissions::from_mode(0o700)));
    if let Err(error) = made {
        warn!(%error, path = %dir.display(), "cannot create the certificate cache");
    }
}

/// The names the self-signed certificate covers: every address, loopback and `localhost`.
/// Not the domain: connections by name get the domain's own certificate, and the pinned one never changes with it.
pub fn names(hosts: &[IpAddr]) -> Vec<String> {
    let mut names: Vec<String> = hosts.iter().map(IpAddr::to_string).collect();
    names.extend(["127.0.0.1", "localhost"].map(str::to_owned));
    names.sort();
    names.dedup();
    names
}

/// Uses `tls_cert`/`tls_key` when both are configured.
/// Otherwise uses the pair in `data_dir/tls`, generating a self-signed one for `names` only when there is none.
/// The pair stays when the server's addresses change, so the pin does too; only [`rotate_pinned`] replaces it.
/// Also loads the uploaded certificate, and the ACME authority from `[acme]`.
pub fn load_or_create(config: &Config, names: &[String]) -> Result<ServerTls, SetupError> {
    let authority = Authority::from_config(config)?;
    let tls = if let (Some(cert), Some(key)) = (&config.tls_cert, &config.tls_key) {
        load(cert, key, Source::Custom, authority)?
    } else {
        let (cert, key) = self_signed(&config.data_dir.join("tls"), names)?;
        load(&cert, &key, Source::SelfSigned, authority)?
    };
    match load_custom(&config.data_dir) {
        Ok(custom) => tls.resolver.set_custom(custom),
        Err(error) => warn!(error = %error.chain(), "cannot load the uploaded certificate"),
    }
    Ok(tls)
}

/// The self-signed pair in `dir`, made for `names` only when a file of it is missing.
fn self_signed(dir: &Path, names: &[String]) -> Result<(PathBuf, PathBuf), SetupError> {
    let (cert, key) = pair_paths(dir);
    if !cert.exists() || !key.exists() {
        generate(&cert, &key, names)?;
    }
    Ok((cert, key))
}

fn pair_paths(dir: &Path) -> (PathBuf, PathBuf) {
    (dir.join("cert.pem"), dir.join("key.pem"))
}

fn generate(cert: &Path, key: &Path, names: &[String]) -> Result<(), SetupError> {
    info!(names = %names.join(","), "creating a self-signed certificate");
    let Generated {
        cert: certificate,
        signing_key,
    } = rcgen::generate_simple_self_signed(names.to_vec())?;
    write_private(key, signing_key.serialize_pem().as_bytes())?;
    write_private(cert, certificate.pem().as_bytes())
}

/// Replaces the self-signed pinned pair with a new one for `names`, served from the next connection on.
/// Every client that pinned the old fingerprint has to pin the new one.
/// Refused while `tls_cert`/`tls_key` set the pinned certificate.
pub fn rotate_pinned(config: &Config, tls: &ServerTls, names: &[String]) -> Result<(), SetupError> {
    if config.tls_cert.is_some() && config.tls_key.is_some() {
        return Err(SetupError::PinnedConfigured);
    }
    let (cert, key) = pair_paths(&config.data_dir.join("tls"));
    generate(&cert, &key, names)?;
    *write(&tls.resolver.own) = own(&cert, &key, Source::SelfSigned)?;
    Ok(())
}

fn pem_error(path: &Path) -> impl FnOnce(PemError) -> SetupError + use<> {
    let path = path.to_owned();
    move |source| SetupError::Pem { path, source }
}

/// The certificate chain in `cert` and the fingerprint of its leaf.
fn read_chain(cert: &Path) -> Result<(Vec<CertificateDer<'static>>, String), SetupError> {
    let chain = CertificateDer::pem_file_iter(cert)
        .and_then(Iterator::collect::<Result<Vec<_>, _>>)
        .map_err(pem_error(cert))?;
    let leaf = chain.first().ok_or_else(|| SetupError::NoCertificate {
        path: cert.to_owned(),
    })?;
    let fingerprint = hex::encode(Sha256::digest(leaf));
    Ok((chain, fingerprint))
}

/// The fingerprint clients pin for the server on this machine: of `tls_cert`, or of the self-signed certificate.
pub fn fingerprint(config: &Config) -> Result<String, SetupError> {
    let cert = config
        .tls_cert
        .clone()
        .unwrap_or_else(|| config.data_dir.join("tls").join("cert.pem"));
    read_chain(&cert).map(|(_, fingerprint)| fingerprint)
}

fn load(
    cert: &Path,
    key: &Path,
    source: Source,
    authority: Authority,
) -> Result<ServerTls, SetupError> {
    Ok(ServerTls {
        resolver: Arc::new(CertResolver::new(own(cert, key, source)?, authority)),
    })
}

fn own(cert: &Path, key: &Path, source: Source) -> Result<Own, SetupError> {
    let (chain, fingerprint) = read_chain(cert)?;
    let leaf = chain.first().ok_or_else(|| SetupError::NoCertificate {
        path: cert.to_owned(),
    })?;
    let info = CertInfo::parse(source, leaf)?;
    let key = PrivateKeyDer::from_pem_file(key).map_err(pem_error(key))?;
    let signing = crypto_provider().key_provider.load_private_key(key)?;
    let key = Arc::new(CertifiedKey::new(chain, signing));
    key.keys_match()?;
    Ok(Own {
        key,
        info,
        fingerprint,
    })
}

/// An uploaded chain and key that parse and belong together.
fn build_custom(cert_pem: &str, key_pem: &str) -> Result<Custom, SetupError> {
    let invalid = |field, message: String| SetupError::Field {
        code: "invalid_certificate",
        field,
        message,
    };
    let chain = CertificateDer::pem_slice_iter(cert_pem.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| invalid("cert_pem", format!("cert_pem is not PEM: {error}")))?;
    let leaf = chain
        .first()
        .ok_or_else(|| invalid("cert_pem", "cert_pem holds no CERTIFICATE block".to_owned()))?;
    let info = CertInfo::parse(Source::Custom, leaf).map_err(|error| error.on_field("cert_pem"))?;
    let key = PrivateKeyDer::from_pem_slice(key_pem.as_bytes())
        .map_err(|error| invalid("key_pem", format!("key_pem holds no private key: {error}")))?;
    let signing = crypto_provider()
        .key_provider
        .load_private_key(key)
        .map_err(|error| invalid("key_pem", format!("the private key cannot sign: {error}")))?;
    let key = Arc::new(CertifiedKey::new(chain, signing));
    key.keys_match().map_err(|error| {
        invalid(
            "key_pem",
            format!("the private key does not belong to the certificate: {error}"),
        )
    })?;
    Ok(Custom { key, info })
}

/// Checks an uploaded certificate chain and key: PEM, matching, not expired, naming at least one DNS name.
pub fn parse_custom(cert_pem: &str, key_pem: &str) -> Result<Custom, SetupError> {
    let custom = build_custom(cert_pem, key_pem)?;
    if custom.info.expired() {
        return Err(SetupError::Field {
            code: "certificate_expired",
            field: "cert_pem",
            message: format!(
                "the certificate expired on {}",
                custom.info.not_after.to_rfc3339()
            ),
        });
    }
    if custom
        .info
        .names
        .iter()
        .all(|name| name.parse::<IpAddr>().is_ok())
    {
        return Err(SetupError::Field {
            code: "invalid_certificate",
            field: "cert_pem",
            message: "the certificate names no DNS name; connections by address keep the pinned certificate"
                .to_owned(),
        });
    }
    Ok(custom)
}

/// Saves an uploaded certificate in `data_dir/tls`, mode 0600, so it survives restarts.
pub fn save_custom(data_dir: &Path, cert_pem: &str, key_pem: &str) -> Result<(), SetupError> {
    let dir = data_dir.join("tls");
    write_private(&dir.join(CUSTOM_KEY), key_pem.as_bytes())?;
    write_private(&dir.join(CUSTOM_CERT), cert_pem.as_bytes())
}

/// Deletes the uploaded certificate; a missing one is fine.
pub fn remove_custom(data_dir: &Path) -> Result<(), SetupError> {
    for file in [CUSTOM_CERT, CUSTOM_KEY] {
        let path = data_dir.join("tls").join(file);
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(source) if source.kind() == io::ErrorKind::NotFound => {}
            Err(source) => return Err(SetupError::File { path, source }),
        }
    }
    Ok(())
}

/// The saved uploaded certificate, if any. An expired one still loads, so its state shows.
fn load_custom(data_dir: &Path) -> Result<Option<Custom>, SetupError> {
    let cert = data_dir.join("tls").join(CUSTOM_CERT);
    if !cert.exists() {
        return Ok(None);
    }
    let key = data_dir.join("tls").join(CUSTOM_KEY);
    build_custom(&read_text(&cert)?, &read_text(&key)?).map(Some)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::future::pending;
    use std::io::{self, Read, Write};
    use std::net::IpAddr;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use omz_core::Config;
    use omz_core::acme::Acme;
    use omz_core::crypto::crypto_provider;
    use rcgen::{CertificateParams, KeyPair, date_time_ymd};
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::{CertificateDer, ServerName};
    use rustls::server::{ClientHello, ResolvesServerCert};
    use rustls::sign::CertifiedKey;
    use rustls::{ClientConnection, ServerConfig, ServerConnection};
    use rustls_acme::caches::{DirCache, NoCache};
    use rustls_acme::{AccountCache, AcmeConfig, CertCache};
    use sha2::{Digest, Sha256};
    use tokio::sync::oneshot;
    use tokio::time::{sleep, timeout};

    use super::{
        CertInfo, CertStatus, Issuer, Seen, Source, Watched, contact_uri, fingerprint, ip_text,
        load_custom, load_or_create, names, parse_custom, remove_custom, root_client,
        rotate_pinned, save_custom,
    };
    use crate::SetupError;
    use crate::client::pinned_tls_config;

    #[test]
    fn addresses_in_certificates_read_as_text() {
        assert_eq!(ip_text(&[192, 0, 2, 1]).as_deref(), Some("192.0.2.1"));
        let mut loopback = [0_u8; 16];
        loopback[15] = 1;
        assert_eq!(ip_text(&loopback).as_deref(), Some("::1"));
        assert_eq!(ip_text(&[1, 2, 3]), None);
    }

    #[tokio::test]
    async fn the_acme_cache_keeps_what_it_stores_and_notes_each_certificate() {
        let dir = tempfile::tempdir().unwrap();
        let seen = Arc::new(Mutex::new(Seen::default()));
        let cache = Watched {
            dir: DirCache::new(dir.path().to_owned()),
            seen: Arc::clone(&seen),
        };
        let url = "https://ca.example.com/directory";
        let domains = ["work.example.com".to_owned()];
        assert_eq!(cache.load_cert(&domains, url).await.unwrap(), None);
        let (cert, key) = pem_pair(&["work.example.com"], 2090);
        let pem = format!("{key}{cert}");
        cache
            .store_cert(&domains, url, pem.as_bytes())
            .await
            .unwrap();
        let noted = || seen.lock().unwrap().issued.take().map(|info| info.names);
        let work = Some(vec!["work.example.com".to_owned()]);
        assert_eq!(noted(), work);
        let loaded = cache.load_cert(&domains, url).await.unwrap();
        assert_eq!(loaded, Some(pem.into_bytes()));
        assert_eq!(noted(), work);
        let contact = ["mailto:ops@example.com".to_owned()];
        assert_eq!(cache.load_account(&contact, url).await.unwrap(), None);
        cache
            .store_account(&contact, url, b"account")
            .await
            .unwrap();
        let account = cache.load_account(&contact, url).await.unwrap();
        assert_eq!(account, Some(b"account".to_vec()));
    }

    #[tokio::test]
    async fn dropping_an_issuer_stops_its_task() {
        let (alive, gone) = oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            let _alive = alive;
            pending::<()>().await;
        });
        let dir = tempfile::tempdir().unwrap();
        let tls = load_or_create(&config(dir.path()), &names(&[])).unwrap();
        let issuer = Issuer {
            resolver: Arc::new(Issued(tls.resolver.own_key())),
            seen: Arc::default(),
            task: Some(task),
        };
        drop(issuer);
        let ended = timeout(Duration::from_secs(5), gone).await.unwrap();
        assert!(ended.is_err());
    }

    #[test]
    fn removing_the_uploaded_certificate_reports_what_it_cannot_delete() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("tls/custom-cert.pem")).unwrap();
        assert!(remove_custom(dir.path()).is_err());
    }

    #[test]
    fn the_acme_contact_is_a_mailto_uri_however_it_is_written() {
        assert_eq!(contact_uri("ops@example.com"), "mailto:ops@example.com");
        assert_eq!(
            contact_uri(" mailto:ops@example.com "),
            "mailto:ops@example.com"
        );
    }

    fn contains(der: &[u8], needle: &[u8]) -> bool {
        der.windows(needle.len()).any(|window| window == needle)
    }

    fn config(dir: &Path) -> Config {
        Config {
            data_dir: dir.to_owned(),
            ..Config::default()
        }
    }

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    fn leaf(dir: &Path) -> CertificateDer<'static> {
        CertificateDer::from_pem_file(dir.join("tls/cert.pem")).unwrap()
    }

    /// A certificate and key in PEM for `names`, valid until `year`.
    fn pem_pair(names: &[&str], year: i32) -> (String, String) {
        let mut params =
            CertificateParams::new(names.iter().map(|n| (*n).to_owned()).collect::<Vec<_>>())
                .unwrap();
        params.not_before = date_time_ymd(2020, 1, 1);
        params.not_after = date_time_ymd(year, 1, 1);
        let key = KeyPair::generate().unwrap();
        let cert = params.self_signed(&key).unwrap();
        (cert.pem(), key.serialize_pem())
    }

    fn sha(pem: &str) -> String {
        let der = CertificateDer::from_pem_slice(pem.as_bytes()).unwrap();
        hex::encode(Sha256::digest(der))
    }

    /// Runs a TLS handshake in memory; true only when the server shows the certificate with `fingerprint`.
    fn handshake(server: Arc<ServerConfig>, fingerprint: &str, sni: &str, alpn: &[&[u8]]) -> bool {
        let mut client_config = pinned_tls_config(fingerprint).unwrap();
        client_config.alpn_protocols = alpn.iter().map(|p| p.to_vec()).collect();
        let name = ServerName::try_from(sni.to_owned()).unwrap();
        let mut client = ClientConnection::new(Arc::new(client_config), name).unwrap();
        let mut server = ServerConnection::new(server).unwrap();
        for _ in 0..10 {
            let mut wire = Vec::new();
            client.write_tls(&mut wire).unwrap();
            server.read_tls(&mut wire.as_slice()).unwrap();
            if server.process_new_packets().is_err() {
                return false;
            }
            let mut back = Vec::new();
            server.write_tls(&mut back).unwrap();
            client.read_tls(&mut back.as_slice()).unwrap();
            if client.process_new_packets().is_err() {
                return false;
            }
            if !client.is_handshaking() && !server.is_handshaking() {
                server.writer().write_all(b"ok").unwrap();
                let mut out = Vec::new();
                server.write_tls(&mut out).unwrap();
                client.read_tls(&mut out.as_slice()).unwrap();
                client.process_new_packets().unwrap();
                let mut text = [0; 2];
                client.reader().read_exact(&mut text).unwrap();
                return &text == b"ok";
            }
        }
        false
    }

    #[test]
    fn names_cover_addresses_and_loopback_but_not_the_domain() {
        assert_eq!(
            names(&[ip("203.0.113.7"), ip("127.0.0.1")]),
            ["127.0.0.1", "203.0.113.7", "localhost"]
        );
        assert_eq!(names(&[]), ["127.0.0.1", "localhost"]);
    }

    #[test]
    fn the_pair_is_kept_when_addresses_come_and_go() {
        let dir = tempfile::tempdir().unwrap();
        let first_names = names(&[ip("203.0.113.7"), ip("10.0.0.5")]);
        let first = load_or_create(&config(dir.path()), &first_names).unwrap();
        let again = load_or_create(&config(dir.path()), &first_names).unwrap();
        assert_eq!(first.fingerprint(), again.fingerprint());
        assert_eq!(
            fingerprint(&config(dir.path())).unwrap(),
            first.fingerprint()
        );
        assert_eq!(
            first.fingerprint(),
            hex::encode(Sha256::digest(leaf(dir.path())))
        );
        assert!(contains(&leaf(dir.path()), &[203, 0, 113, 7]));
        assert!(contains(&leaf(dir.path()), &[10, 0, 0, 5]));
        assert!(contains(&leaf(dir.path()), b"localhost"));
        let mode = fs::metadata(dir.path().join("tls/key.pem"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        let info = first.resolver().own_info();
        assert_eq!(info.source, Source::SelfSigned);
        assert_eq!(info.issuer, "rcgen self signed cert");
        assert_eq!(
            info.names,
            ["10.0.0.5", "127.0.0.1", "203.0.113.7", "localhost"]
        );

        let added = names(&[ip("203.0.113.7"), ip("10.0.0.5"), ip("10.251.5.1")]);
        let kept = load_or_create(&config(dir.path()), &added).unwrap();
        assert_eq!(kept.fingerprint(), first.fingerprint());
        assert!(!contains(&leaf(dir.path()), &[10, 251, 5, 1]));

        let moved = names(&[ip("198.51.100.9")]);
        let kept = load_or_create(&config(dir.path()), &moved).unwrap();
        assert_eq!(kept.fingerprint(), first.fingerprint());
        assert_eq!(kept.resolver().own_info().names, info.names);
    }

    #[test]
    fn a_missing_key_makes_a_new_pair() {
        let dir = tempfile::tempdir().unwrap();
        let first = load_or_create(&config(dir.path()), &names(&[])).unwrap();
        fs::remove_file(dir.path().join("tls/key.pem")).unwrap();
        let made = load_or_create(&config(dir.path()), &names(&[])).unwrap();
        assert_ne!(made.fingerprint(), first.fingerprint());
        assert_eq!(
            fingerprint(&config(dir.path())).unwrap(),
            made.fingerprint()
        );
    }

    #[test]
    fn rotating_makes_a_new_pinned_pair_and_serves_it_at_once() {
        let dir = tempfile::tempdir().unwrap();
        let tls = load_or_create(&config(dir.path()), &names(&[])).unwrap();
        let server = tls.server_config().unwrap();
        let old = tls.fingerprint();
        assert!(handshake(Arc::clone(&server), &old, "127.0.0.1", &[]));

        let wanted = names(&[ip("198.51.100.9")]);
        rotate_pinned(&config(dir.path()), &tls, &wanted).unwrap();
        let new = tls.fingerprint();
        assert_ne!(new, old);
        assert_eq!(fingerprint(&config(dir.path())).unwrap(), new);
        assert_eq!(new, hex::encode(Sha256::digest(leaf(dir.path()))));
        assert_eq!(tls.resolver().own_info().names, wanted);
        assert!(handshake(Arc::clone(&server), &new, "127.0.0.1", &[]));
        assert!(!handshake(server, &old, "127.0.0.1", &[]));

        let restarted = load_or_create(&config(dir.path()), &names(&[])).unwrap();
        assert_eq!(restarted.fingerprint(), new);
    }

    #[test]
    fn a_configured_pinned_certificate_is_not_rotated() {
        let generated = tempfile::tempdir().unwrap();
        load_or_create(&config(generated.path()), &names(&[])).unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let config = Config {
            tls_cert: Some(generated.path().join("tls/cert.pem")),
            tls_key: Some(generated.path().join("tls/key.pem")),
            ..config(elsewhere.path())
        };
        let tls = load_or_create(&config, &names(&[])).unwrap();
        let before = tls.fingerprint();
        assert!(matches!(
            rotate_pinned(&config, &tls, &names(&[])),
            Err(SetupError::PinnedConfigured)
        ));
        assert_eq!(tls.fingerprint(), before);
        assert!(!elsewhere.path().join("tls").exists());
    }

    #[test]
    fn tls_cert_without_tls_key_leaves_the_generated_pair_to_rotate() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config {
            tls_cert: Some(dir.path().join("unused.pem")),
            ..config(dir.path())
        };
        let tls = load_or_create(&config, &names(&[])).unwrap();
        let before = tls.fingerprint();
        rotate_pinned(&config, &tls, &names(&[])).unwrap();
        assert_ne!(tls.fingerprint(), before);
    }

    #[test]
    fn pinned_clients_connect_by_an_address_the_certificate_does_not_name() {
        let dir = tempfile::tempdir().unwrap();
        let tls = load_or_create(&config(dir.path()), &names(&[])).unwrap();
        assert!(!tls.resolver().own_info().covers("203.0.113.50"));
        let server = tls.server_config().unwrap();
        assert!(handshake(server, &tls.fingerprint(), "203.0.113.50", &[]));
    }

    #[test]
    fn configured_paths_win_over_the_generated_pair() {
        let generated = tempfile::tempdir().unwrap();
        let own = load_or_create(&config(generated.path()), &names(&[])).unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let config = Config {
            tls_cert: Some(generated.path().join("tls/cert.pem")),
            tls_key: Some(generated.path().join("tls/key.pem")),
            ..config(elsewhere.path())
        };
        let other_names = names(&[ip("203.0.113.7")]);
        let loaded = load_or_create(&config, &other_names).unwrap();
        assert_eq!(loaded.fingerprint(), own.fingerprint());
        assert_eq!(loaded.resolver().own_info().source, Source::Custom);
        assert!(!elsewhere.path().join("tls").exists());
    }

    #[test]
    fn unreadable_mismatched_or_empty_files_are_errors() {
        let dir = tempfile::tempdir().unwrap();
        let empty = dir.path().join("empty.pem");
        fs::write(&empty, "").unwrap();
        let missing = Config {
            tls_cert: Some(dir.path().join("missing.pem")),
            tls_key: Some(empty.clone()),
            ..config(dir.path())
        };
        assert!(matches!(
            load_or_create(&missing, &[]),
            Err(SetupError::Pem { .. })
        ));
        let no_cert = Config {
            tls_cert: Some(empty.clone()),
            tls_key: Some(empty),
            ..config(dir.path())
        };
        assert!(matches!(
            load_or_create(&no_cert, &[]),
            Err(SetupError::NoCertificate { .. })
        ));
        let one = tempfile::tempdir().unwrap();
        let two = tempfile::tempdir().unwrap();
        load_or_create(&config(one.path()), &names(&[])).unwrap();
        load_or_create(&config(two.path()), &names(&[])).unwrap();
        let mixed = Config {
            tls_cert: Some(one.path().join("tls/cert.pem")),
            tls_key: Some(two.path().join("tls/key.pem")),
            ..config(dir.path())
        };
        assert!(matches!(
            load_or_create(&mixed, &[]),
            Err(SetupError::Tls(_))
        ));
        let bad_root = Config {
            acme: Acme {
                ca_root: Some(dir.path().join("no-root.pem")),
                ..Acme::default()
            },
            ..config(one.path())
        };
        assert!(matches!(
            load_or_create(&bad_root, &[]),
            Err(SetupError::Pem { .. })
        ));
    }

    #[test]
    fn a_test_authority_root_is_read_from_its_file() {
        let dir = tempfile::tempdir().unwrap();
        let (cert, _key) = pem_pair(&["ca.example.test"], 2090);
        let root = dir.path().join("root.pem");
        assert!(root_client(&root).is_err());
        fs::write(&root, &cert).unwrap();
        assert!(root_client(&root).is_ok());
    }

    #[test]
    fn serves_the_own_certificate_until_one_is_issued_for_the_name() {
        let dir = tempfile::tempdir().unwrap();
        let tls = load_or_create(&config(dir.path()), &names(&[])).unwrap();
        let server = tls.server_config().unwrap();
        assert_eq!(
            server.alpn_protocols,
            [b"h2".to_vec(), b"http/1.1".to_vec(), b"acme-tls/1".to_vec()]
        );
        let fp = &tls.fingerprint();
        assert!(handshake(
            Arc::clone(&server),
            fp,
            "work.example.com",
            &[b"h2"]
        ));
        assert!(!handshake(
            Arc::clone(&server),
            &"0".repeat(64),
            "localhost",
            &[]
        ));
        assert!(!handshake(
            Arc::clone(&server),
            fp,
            "work.example.com",
            &[b"acme-tls/1"]
        ));

        let state =
            AcmeConfig::new_with_provider(["work.example.com"], Arc::new(crypto_provider()))
                .cache(NoCache::<io::Error, io::Error>::default())
                .state();
        tls.resolver()
            .set_issuer("work.example.com", state.resolver(), None);
        assert!(handshake(
            Arc::clone(&server),
            fp,
            "work.example.com",
            &[b"http/1.1"]
        ));
        assert!(handshake(Arc::clone(&server), fp, "other.example.com", &[]));
        assert!(!handshake(
            Arc::clone(&server),
            fp,
            "work.example.com",
            &[b"acme-tls/1"]
        ));
        assert_eq!(
            tls.resolver().name_cert("work.example.com").status,
            CertStatus::Issuing
        );
    }

    /// Stands in for the ACME authority once it has issued a certificate.
    #[derive(Debug)]
    struct Issued(Arc<CertifiedKey>);

    impl ResolvesServerCert for Issued {
        fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
            Some(Arc::clone(&self.0))
        }
    }

    #[test]
    fn the_issued_certificate_answers_for_its_name_only() {
        let dir = tempfile::tempdir().unwrap();
        let tls = load_or_create(&config(dir.path()), &names(&[])).unwrap();
        let other = tempfile::tempdir().unwrap();
        let issued = load_or_create(&config(other.path()), &names(&[])).unwrap();
        let fake = Arc::new(Issued(issued.resolver.own_key()));
        let info = CertInfo {
            source: Source::Acme,
            ..issued.resolver.own_info()
        };
        tls.resolver()
            .set_issuer("work.example.com", fake, Some(info.clone()));
        let server = tls.server_config().unwrap();
        assert!(handshake(
            Arc::clone(&server),
            &issued.fingerprint(),
            "work.example.com",
            &[]
        ));
        assert!(!handshake(
            Arc::clone(&server),
            &tls.fingerprint(),
            "work.example.com",
            &[]
        ));
        assert!(handshake(
            Arc::clone(&server),
            &tls.fingerprint(),
            "other.example.com",
            &[]
        ));
        assert!(!handshake(
            server,
            &issued.fingerprint(),
            "other.example.com",
            &[]
        ));
        let state = tls.resolver().name_cert("WORK.example.com");
        assert_eq!(state.status, CertStatus::Active);
        assert_eq!(state.certificate, Some(info));
        assert_eq!(
            tls.resolver().name_cert("other.example.com").status,
            CertStatus::Error
        );
    }

    #[test]
    fn an_uploaded_certificate_answers_by_name_and_the_pin_by_address() {
        let dir = tempfile::tempdir().unwrap();
        let tls = load_or_create(&config(dir.path()), &names(&[ip("203.0.113.7")])).unwrap();
        let (cert, key) = pem_pair(&["work.example.com", "*.work.example.com"], 2090);
        let custom = parse_custom(&cert, &key).unwrap();
        assert_eq!(custom.info.source, Source::Custom);
        assert_eq!(
            custom.info.names,
            ["work.example.com", "*.work.example.com"]
        );
        assert_eq!(
            custom.info.not_after.to_rfc3339(),
            "2090-01-01T00:00:00+00:00"
        );
        tls.resolver().set_custom(Some(custom.clone()));
        let server = tls.server_config().unwrap();
        let uploaded = sha(&cert);
        for name in ["work.example.com", "chat.work.example.com"] {
            assert!(
                handshake(Arc::clone(&server), &uploaded, name, &[]),
                "{name}"
            );
        }
        for name in ["a.b.work.example.com", "other.example.com", "203.0.113.7"] {
            assert!(
                handshake(Arc::clone(&server), &tls.fingerprint(), name, &[]),
                "{name}"
            );
        }
        let state = tls.resolver().name_cert("chat.work.example.com");
        assert_eq!(state.status, CertStatus::Active);
        assert_eq!(state.certificate, Some(custom.info));
        assert_eq!(
            tls.resolver().custom().map(|c| c.source),
            Some(Source::Custom)
        );
        tls.resolver().set_custom(None);
        assert!(handshake(
            server,
            &tls.fingerprint(),
            "work.example.com",
            &[]
        ));
        assert_eq!(tls.resolver().custom(), None);
    }

    #[test]
    fn uploads_are_checked() {
        let (cert, key) = pem_pair(&["work.example.com"], 2090);
        let (_other_cert, other_key) = pem_pair(&["work.example.com"], 2090);
        let (old_cert, old_key) = pem_pair(&["work.example.com"], 2021);
        let (ip_cert, ip_key) = pem_pair(&["203.0.113.7"], 2090);
        let code = |cert: &str, key: &str| match parse_custom(cert, key) {
            Err(SetupError::Field { code, field, .. }) => (code, field),
            other => panic!("{other:?}"),
        };
        assert_eq!(code("junk", &key), ("invalid_certificate", "cert_pem"));
        assert_eq!(code(&cert, "junk"), ("invalid_certificate", "key_pem"));
        assert_eq!(code(&cert, &other_key), ("invalid_certificate", "key_pem"));
        assert_eq!(
            code(&old_cert, &old_key),
            ("certificate_expired", "cert_pem")
        );
        assert_eq!(code(&ip_cert, &ip_key), ("invalid_certificate", "cert_pem"));
        assert!(parse_custom(&cert, &key).is_ok());
    }

    #[test]
    fn uploads_are_saved_loaded_and_removed() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load_custom(dir.path()).unwrap().is_none());
        let (cert, key) = pem_pair(&["work.example.com"], 2090);
        save_custom(dir.path(), &cert, &key).unwrap();
        let mode = fs::metadata(dir.path().join("tls/custom-key.pem"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        let tls = load_or_create(&config(dir.path()), &names(&[])).unwrap();
        assert_eq!(
            tls.resolver().custom().map(|c| c.names),
            Some(vec!["work.example.com".to_owned()])
        );
        let (old_cert, old_key) = pem_pair(&["old.example.com"], 2021);
        save_custom(dir.path(), &old_cert, &old_key).unwrap();
        let expired = load_custom(dir.path()).unwrap().unwrap();
        let tls = load_or_create(&config(dir.path()), &names(&[])).unwrap();
        tls.resolver().set_custom(Some(expired));
        let state = tls.resolver().name_cert("old.example.com");
        assert_eq!(state.status, CertStatus::Error);
        assert!(state.error.is_some());
        remove_custom(dir.path()).unwrap();
        remove_custom(dir.path()).unwrap();
        assert!(load_custom(dir.path()).unwrap().is_none());
        fs::write(dir.path().join("tls/custom-cert.pem"), "junk").unwrap();
        assert!(load_custom(dir.path()).is_err());
        assert!(load_or_create(&config(dir.path()), &names(&[])).is_ok());
    }

    #[test]
    fn wildcards_cover_one_label() {
        let info = CertInfo {
            source: Source::Custom,
            names: vec!["*.example.com".to_owned(), "exact.test".to_owned()],
            issuer: "x".to_owned(),
            not_after: chrono::Utc::now(),
        };
        assert!(info.covers("a.example.com"));
        assert!(info.covers("EXACT.test"));
        assert!(!info.covers("example.com"));
        assert!(!info.covers(".example.com"));
        assert!(!info.covers("a.b.example.com"));
        assert!(!info.covers("a.exact.test"));
    }

    #[test]
    fn a_name_is_issuing_until_issued_and_failing_after_an_error_without_one() {
        let mut seen = Seen::default();
        assert_eq!(seen.view().status, CertStatus::Issuing);
        seen.error = Some("refused".to_owned());
        assert_eq!(seen.view().status, CertStatus::Error);
        let mut info = CertInfo {
            source: Source::Acme,
            names: vec!["work.example.com".to_owned()],
            issuer: "x".to_owned(),
            not_after: chrono::Utc::now() + chrono::Duration::days(30),
        };
        seen.issued = Some(info.clone());
        assert_eq!(seen.view().status, CertStatus::Active);
        assert_eq!(seen.view().error.as_deref(), Some("refused"));
        info.not_after = chrono::Utc::now() - chrono::Duration::days(1);
        seen.issued = Some(info);
        assert_eq!(seen.view().status, CertStatus::Error);
    }

    #[tokio::test]
    async fn the_domain_and_prefixes_get_one_task_per_name_not_covered_by_the_upload() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config {
            acme: Acme {
                directory: Some("https://127.0.0.1:1/directory".to_owned()),
                ..Acme::default()
            },
            ..config(dir.path())
        };
        let tls = load_or_create(&config, &names(&[])).unwrap();
        let resolver = tls.resolver();
        resolver.set_prefixes(vec!["chat".to_owned(), "erp".to_owned(), "chat".to_owned()]);
        assert_eq!(resolver.acme_names(), Vec::<String>::new());
        resolver.set_domain(Some("work.example.com".to_owned()));
        assert_eq!(resolver.domain().as_deref(), Some("work.example.com"));
        assert_eq!(
            resolver.acme_names(),
            [
                "chat.work.example.com",
                "erp.work.example.com",
                "work.example.com"
            ]
        );
        let (cert, key) = pem_pair(&["*.work.example.com"], 2090);
        resolver.set_custom(Some(parse_custom(&cert, &key).unwrap()));
        assert_eq!(resolver.acme_names(), ["work.example.com"]);
        let mut status = resolver.name_cert("work.example.com").status;
        for _ in 0..100 {
            if status == CertStatus::Error {
                break;
            }
            sleep(Duration::from_millis(50)).await;
            status = resolver.name_cert("work.example.com").status;
        }
        assert_eq!(status, CertStatus::Error);
        resolver.set_domain(None);
        assert_eq!(resolver.acme_names(), Vec::<String>::new());
    }
}
