//! The server certificate: a self-signed one for the server's addresses, and with a domain, one from Let's Encrypt.

use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use futures_util::StreamExt;
use omz_core::Config;
use omz_core::crypto::crypto_provider;
use rcgen::CertifiedKey as Generated;
use rustls::ServerConfig;
use rustls::pki_types::pem::{Error as PemError, PemObject};
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use rustls_acme::caches::DirCache;
use rustls_acme::{AcmeConfig, is_tls_alpn_challenge};
use sha2::{Digest, Sha256};
use tokio::task::JoinHandle;
use tracing::{info, warn};

use crate::SetupError;
use crate::files::{read_text, write_private};

const ACME_ALPN: &[u8] = b"acme-tls/1";

/// The server's TLS identity.
#[derive(Debug, Clone)]
pub struct ServerTls {
    /// SHA-256 of the self-signed leaf certificate's DER, lowercase hex: what clients pin.
    pub fingerprint: String,
    resolver: Arc<CertResolver>,
}

impl ServerTls {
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

/// Picks the certificate per connection: the Let's Encrypt one for the domain once issued, the self-signed one otherwise.
#[derive(Debug)]
pub struct CertResolver {
    own: Arc<CertifiedKey>,
    acme: RwLock<Option<Acme>>,
}

#[derive(Debug)]
struct Acme {
    domain: String,
    resolver: Arc<dyn ResolvesServerCert>,
    task: Option<JoinHandle<()>>,
}

impl ResolvesServerCert for CertResolver {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let challenge = is_tls_alpn_challenge(&hello);
        if let Ok(guard) = self.acme.read()
            && let Some(acme) = guard.as_ref()
            && (challenge || hello.server_name() == Some(acme.domain.as_str()))
        {
            let issued = acme.resolver.resolve(hello);
            if issued.is_some() || challenge {
                return issued;
            }
        }
        Some(Arc::clone(&self.own))
    }
}

impl CertResolver {
    /// Starts getting and renewing a certificate for `domain` with TLS-ALPN-01, which needs port 443 open to the internet.
    /// Account and certificates are cached in `cache`.
    #[cfg_attr(test, mutants::skip)]
    pub fn enable_acme(&self, domain: &str, cache: PathBuf) {
        let mut state = AcmeConfig::new_with_provider([domain], Arc::new(crypto_provider()))
            .cache(DirCache::new(cache))
            .directory_lets_encrypt(true)
            .state();
        let resolver: Arc<dyn ResolvesServerCert> = state.resolver();
        let domain_name = domain.to_owned();
        let task = tokio::spawn(async move {
            while let Some(event) = state.next().await {
                let failure = event.as_ref().err().map(ToString::to_string);
                info!(domain = %domain_name, event = ?event.ok(), error = failure, "certificate");
            }
        });
        self.set_acme(domain, resolver, Some(task));
    }

    fn set_acme(
        &self,
        domain: &str,
        resolver: Arc<dyn ResolvesServerCert>,
        task: Option<JoinHandle<()>>,
    ) {
        let acme = Acme {
            domain: domain.to_owned(),
            resolver,
            task,
        };
        match self.acme.write() {
            Ok(mut slot) => {
                if let Some(old) = slot.replace(acme).and_then(|old| old.task) {
                    old.abort();
                }
            }
            Err(error) => warn!(%error, "cannot switch the certificate"),
        }
    }
}

/// The names the self-signed certificate covers: every address, loopback, `localhost` and the domain.
pub fn names(hosts: &[IpAddr], domain: Option<&str>) -> Vec<String> {
    let mut names: Vec<String> = hosts.iter().map(IpAddr::to_string).collect();
    names.extend(["127.0.0.1", "localhost"].map(str::to_owned));
    names.extend(domain.map(str::to_owned));
    names.sort();
    names.dedup();
    names
}

/// Uses `tls_cert`/`tls_key` when both are configured. Otherwise uses the pair in `data_dir/tls`,
/// generating a self-signed one when there is none or when `names` changed since it was made.
pub fn load_or_create(config: &Config, names: &[String]) -> Result<ServerTls, SetupError> {
    if let (Some(cert), Some(key)) = (&config.tls_cert, &config.tls_key) {
        return load(cert, key);
    }
    let dir = config.data_dir.join("tls");
    let cert = dir.join("cert.pem");
    let key = dir.join("key.pem");
    let names_file = dir.join("names");
    let wanted = names.join("\n");
    let current = read_text(&names_file).unwrap_or_default();
    if !cert.exists() || current != wanted {
        info!(names = %wanted.replace('\n', ","), "creating a self-signed certificate");
        let Generated {
            cert: certificate,
            signing_key,
        } = rcgen::generate_simple_self_signed(names.to_vec())?;
        write_private(&key, signing_key.serialize_pem().as_bytes())?;
        write_private(&cert, certificate.pem().as_bytes())?;
        write_private(&names_file, wanted.as_bytes())?;
    }
    load(&cert, &key)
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

fn load(cert: &Path, key: &Path) -> Result<ServerTls, SetupError> {
    let (chain, fingerprint) = read_chain(cert)?;
    let key = PrivateKeyDer::from_pem_file(key).map_err(pem_error(key))?;
    let signing = crypto_provider().key_provider.load_private_key(key)?;
    let own = Arc::new(CertifiedKey::new(chain, signing));
    own.keys_match()?;
    Ok(ServerTls {
        fingerprint,
        resolver: Arc::new(CertResolver {
            own,
            acme: RwLock::new(None),
        }),
    })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::{self, Read, Write};
    use std::net::IpAddr;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::sync::Arc;

    use omz_core::Config;
    use omz_core::crypto::crypto_provider;
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::{CertificateDer, ServerName};
    use rustls::server::{ClientHello, ResolvesServerCert};
    use rustls::sign::CertifiedKey;
    use rustls::{ClientConnection, ServerConfig, ServerConnection};
    use rustls_acme::AcmeConfig;
    use rustls_acme::caches::NoCache;
    use sha2::{Digest, Sha256};

    use super::{fingerprint, load_or_create, names};
    use crate::SetupError;
    use crate::client::pinned_tls_config;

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
    fn names_cover_addresses_loopback_and_domain_once() {
        assert_eq!(
            names(
                &[ip("203.0.113.7"), ip("127.0.0.1")],
                Some("work.example.com")
            ),
            ["127.0.0.1", "203.0.113.7", "localhost", "work.example.com"]
        );
        assert_eq!(names(&[], None), ["127.0.0.1", "localhost"]);
    }

    #[test]
    fn the_pair_is_reused_until_the_names_change() {
        let dir = tempfile::tempdir().unwrap();
        let first_names = names(&[ip("203.0.113.7"), ip("10.0.0.5")], None);
        let first = load_or_create(&config(dir.path()), &first_names).unwrap();
        let again = load_or_create(&config(dir.path()), &first_names).unwrap();
        assert_eq!(first.fingerprint, again.fingerprint);
        assert_eq!(fingerprint(&config(dir.path())).unwrap(), first.fingerprint);
        assert_eq!(
            first.fingerprint,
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

        let moved = names(&[ip("198.51.100.9"), ip("10.0.0.5")], None);
        let changed = load_or_create(&config(dir.path()), &moved).unwrap();
        assert_ne!(changed.fingerprint, first.fingerprint);
        assert!(contains(&leaf(dir.path()), &[198, 51, 100, 9]));
        assert!(!contains(&leaf(dir.path()), &[203, 0, 113, 7]));
    }

    #[test]
    fn configured_paths_win_over_the_generated_pair() {
        let generated = tempfile::tempdir().unwrap();
        let own = load_or_create(&config(generated.path()), &names(&[], None)).unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let config = Config {
            tls_cert: Some(generated.path().join("tls/cert.pem")),
            tls_key: Some(generated.path().join("tls/key.pem")),
            ..config(elsewhere.path())
        };
        let other_names = names(&[ip("203.0.113.7")], None);
        assert_eq!(
            load_or_create(&config, &other_names).unwrap().fingerprint,
            own.fingerprint
        );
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
        load_or_create(&config(one.path()), &names(&[], None)).unwrap();
        load_or_create(&config(two.path()), &names(&[], None)).unwrap();
        let mixed = Config {
            tls_cert: Some(one.path().join("tls/cert.pem")),
            tls_key: Some(two.path().join("tls/key.pem")),
            ..config(dir.path())
        };
        assert!(matches!(
            load_or_create(&mixed, &[]),
            Err(SetupError::Tls(_))
        ));
    }

    #[test]
    fn serves_the_own_certificate_until_one_is_issued_for_the_domain() {
        let dir = tempfile::tempdir().unwrap();
        let tls = load_or_create(&config(dir.path()), &names(&[], None)).unwrap();
        let server = tls.server_config().unwrap();
        assert_eq!(
            server.alpn_protocols,
            [b"h2".to_vec(), b"http/1.1".to_vec(), b"acme-tls/1".to_vec()]
        );
        let fp = &tls.fingerprint;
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
        assert!(handshake(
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
            .set_acme("work.example.com", state.resolver(), None);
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
    }

    /// Stands in for Let's Encrypt once it has issued a certificate.
    #[derive(Debug)]
    struct Issued(Arc<CertifiedKey>);

    impl ResolvesServerCert for Issued {
        fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
            Some(Arc::clone(&self.0))
        }
    }

    #[test]
    fn the_issued_certificate_answers_for_the_domain_only() {
        let dir = tempfile::tempdir().unwrap();
        let tls = load_or_create(&config(dir.path()), &names(&[], None)).unwrap();
        let other = tempfile::tempdir().unwrap();
        let issued =
            load_or_create(&config(other.path()), &names(&[], Some("work.example.com"))).unwrap();
        let fake = Arc::new(Issued(Arc::clone(&issued.resolver.own)));
        tls.resolver().set_acme("work.example.com", fake, None);
        let server = tls.server_config().unwrap();
        assert!(handshake(
            Arc::clone(&server),
            &issued.fingerprint,
            "work.example.com",
            &[]
        ));
        assert!(!handshake(
            Arc::clone(&server),
            &tls.fingerprint,
            "work.example.com",
            &[]
        ));
        assert!(handshake(
            Arc::clone(&server),
            &tls.fingerprint,
            "other.example.com",
            &[]
        ));
        assert!(!handshake(
            server,
            &issued.fingerprint,
            "other.example.com",
            &[]
        ));
    }
}
