use std::sync::{Arc, Mutex};
use std::time::Duration;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{
    CryptoProvider, WebPkiSupportedAlgorithms, ring, verify_tls12_signature, verify_tls13_signature,
};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, ClientConfig, DigitallySignedStruct, SignatureScheme};
use rustls_platform_verifier::Verifier;
use sha2::{Digest, Sha256};

use crate::{PairingCode, ProfileError, Result};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(300);
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

#[expect(
    deprecated,
    reason = "ring cross-compiles to every release target; rustls deprecated it only for lacking post-quantum key exchange"
)]
fn provider() -> CryptoProvider {
    ring::default_provider()
}

/// Lowercase hex SHA-256 of a certificate's DER bytes: the value clients pin.
pub fn fingerprint_of(der: &[u8]) -> String {
    hex::encode(Sha256::digest(der))
}

/// An HTTPS client for one server.
/// With a fingerprint it accepts exactly the leaf certificate whose SHA-256 matches,
/// whatever its name or issuer.
/// Without one it verifies certificates against the system's trusted roots.
pub fn pinned_client(fingerprint: Option<&str>) -> Result<reqwest::Client> {
    let builder = reqwest::Client::builder()
        .user_agent(concat!("omegastar-zero/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT);
    let builder = if let Some(fingerprint) = fingerprint.filter(|f| !f.is_empty()) {
        builder.tls_backend_preconfigured(pinned_config(fingerprint)?)
    } else {
        if CryptoProvider::get_default().is_none() {
            drop(provider().install_default());
        }
        builder
    };
    builder.build().map_err(ProfileError::Client)
}

/// The TLS settings of `pinned_client`, for connections reqwest does not open, such as web sockets.
/// A fingerprint pins the leaf certificate exactly as `pinned_client` does;
/// without one the platform verifies the certificate.
pub fn tls_config(fingerprint: Option<&str>) -> Result<ClientConfig> {
    if let Some(fingerprint) = fingerprint.filter(|f| !f.is_empty()) {
        return pinned_config(fingerprint);
    }
    let provider = Arc::new(provider());
    let verifier = Verifier::new(Arc::clone(&provider))?;
    let mut config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(config)
}

fn pinned_config(fingerprint: &str) -> Result<ClientConfig> {
    let plain: String = fingerprint.chars().filter(|c| *c != ':').collect();
    let pin: [u8; 32] = hex::decode(plain)
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or(ProfileError::Fingerprint)?;
    let provider = provider();
    let verifier = Pinned {
        pin,
        algorithms: provider.signature_verification_algorithms,
    };
    let mut config = ClientConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(config)
}

#[derive(Debug)]
struct Pinned {
    pin: [u8; 32],
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if Sha256::digest(end_entity).as_slice() == self.pin {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::InvalidCertificate(
                CertificateError::ApplicationVerificationFailure,
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

/// What a server's certificate is, seen before trusting it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Certificate {
    /// A certificate the system's trusted roots accept: nothing to pin.
    Trusted,
    /// Any other certificate, with the SHA-256 of its leaf to show and pin.
    Untrusted { fingerprint: String },
}

/// Connects to `url`'s `/healthz` and reports its certificate, without trusting it for anything else.
pub async fn probe_certificate(url: &str) -> Result<Certificate> {
    let health = format!("{}/healthz", url.trim_end_matches('/'));
    let trusted = pinned_client(None)?
        .get(&health)
        .timeout(PROBE_TIMEOUT)
        .send()
        .await;
    if trusted.is_ok() {
        return Ok(Certificate::Trusted);
    }
    let seen = Arc::new(Mutex::new(None));
    let provider = provider();
    let verifier = Capture {
        seen: Arc::clone(&seen),
        algorithms: provider.signature_verification_algorithms,
    };
    let mut config = ClientConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .tls_backend_preconfigured(config)
        .build()
        .map_err(ProfileError::Client)?;
    let answer = client.get(&health).timeout(PROBE_TIMEOUT).send().await;
    let leaf = seen.lock().ok().and_then(|mut slot| slot.take());
    match (leaf, answer) {
        (Some(der), _) => Ok(Certificate::Untrusted {
            fingerprint: fingerprint_of(&der),
        }),
        (None, Err(error)) => Err(ProfileError::Unreachable {
            tried: format!("{url} ({error})"),
        }),
        (None, Ok(_)) => Err(ProfileError::Unreachable {
            tried: format!("{url} (no certificate)"),
        }),
    }
}

/// Accepts any certificate and keeps the leaf, for `probe_certificate` only.
#[derive(Debug)]
struct Capture {
    seen: Arc<Mutex<Option<Vec<u8>>>>,
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for Capture {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if let Ok(mut slot) = self.seen.lock() {
            *slot = Some(end_entity.to_vec());
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

/// A server reached through a pairing code.
#[derive(Debug, Clone)]
pub struct Connected {
    /// `https://<host>:<port>` of the first address that answered.
    pub url: String,
    pub client: reqwest::Client,
}

/// Tries every address of `code` in order and returns the first whose `/healthz` answers
/// over a connection that presents the pinned certificate.
pub async fn connect(code: &PairingCode) -> Result<Connected> {
    let client = pinned_client(Some(&code.fingerprint))?;
    let mut tried = Vec::new();
    for url in code.urls() {
        let probe = client
            .get(format!("{url}/healthz"))
            .timeout(PROBE_TIMEOUT)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status);
        match probe {
            Ok(_) => return Ok(Connected { url, client }),
            Err(error) => tried.push(format!("{url} ({error})")),
        }
    }
    Err(ProfileError::Unreachable {
        tried: tried.join("; "),
    })
}

#[cfg(test)]
mod tests {
    use std::net::{SocketAddr, TcpListener};
    use std::sync::Arc;

    use axum::Router;
    use axum::routing::get;
    use axum_server::tls_rustls::RustlsConfig;
    use rcgen::CertifiedKey;
    use rustls::ServerConfig;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};

    use super::{
        Certificate, connect, fingerprint_of, pinned_client, probe_certificate, provider,
        tls_config,
    };
    use crate::{PairingCode, ProfileError};

    struct Server {
        addr: SocketAddr,
        fingerprint: String,
    }

    fn server() -> Server {
        let CertifiedKey { cert, signing_key } =
            rcgen::generate_simple_self_signed(vec!["not-this-host.example".into()]).unwrap();
        let der = CertificateDer::from(cert.der().to_vec());
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(signing_key.serialize_der()));
        let config = ServerConfig::builder_with_provider(Arc::new(provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![der.clone()], key)
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().route("/healthz", get(|| async { "{\"ok\":true}" }));
        let tls = RustlsConfig::from_config(Arc::new(config));
        tokio::spawn(async move {
            axum_server::from_tcp_rustls(listener, tls)
                .unwrap()
                .serve(app.into_make_service())
                .await
                .unwrap();
        });
        Server {
            addr,
            fingerprint: fingerprint_of(&der),
        }
    }

    fn code(hosts: &[&str], server: &Server, fingerprint: &str) -> PairingCode {
        PairingCode {
            version: 1,
            hosts: hosts.iter().map(|h| (*h).to_owned()).collect(),
            port: server.addr.port(),
            token: "t".into(),
            fingerprint: fingerprint.to_owned(),
        }
    }

    #[tokio::test]
    async fn pinned_client_accepts_only_the_pinned_leaf() {
        let server = server();
        let url = format!("https://{}/healthz", server.addr);
        let good = pinned_client(Some(&server.fingerprint)).unwrap();
        assert_eq!(good.get(&url).send().await.unwrap().status(), 200);
        let colons = server
            .fingerprint
            .as_bytes()
            .chunks(2)
            .map(|pair| String::from_utf8_lossy(pair).to_uppercase())
            .collect::<Vec<_>>()
            .join(":");
        let openssl_style = pinned_client(Some(&colons)).unwrap();
        assert_eq!(openssl_style.get(&url).send().await.unwrap().status(), 200);
        let wrong = pinned_client(Some(&"00".repeat(32))).unwrap();
        assert!(wrong.get(&url).send().await.is_err());
        let unpinned = pinned_client(None).unwrap();
        assert!(unpinned.get(&url).send().await.is_err());
    }

    #[tokio::test]
    async fn tls_config_pins_like_the_client_and_falls_back_to_the_platform() {
        let server = server();
        let url = format!("https://{}/healthz", server.addr);
        let client = |fingerprint: Option<&str>| {
            reqwest::Client::builder()
                .tls_backend_preconfigured(tls_config(fingerprint).unwrap())
                .build()
                .unwrap()
        };
        let pinned = client(Some(&server.fingerprint));
        assert_eq!(pinned.get(&url).send().await.unwrap().status(), 200);
        assert!(
            client(Some(&"00".repeat(32)))
                .get(&url)
                .send()
                .await
                .is_err()
        );
        assert!(client(Some("")).get(&url).send().await.is_err());
        assert!(client(None).get(&url).send().await.is_err());
        for fingerprint in [Some(server.fingerprint.as_str()), None] {
            let config = tls_config(fingerprint).unwrap();
            assert_eq!(config.alpn_protocols, vec![b"http/1.1".to_vec()]);
        }
        assert!(matches!(
            tls_config(Some("abcd")),
            Err(ProfileError::Fingerprint)
        ));
    }

    #[test]
    fn malformed_fingerprints_are_rejected() {
        for bad in ["zz", "abcd", &"0".repeat(63)] {
            assert!(
                matches!(pinned_client(Some(bad)), Err(ProfileError::Fingerprint)),
                "{bad}"
            );
        }
    }

    #[tokio::test]
    async fn connect_returns_the_first_address_that_answers() {
        let server = server();
        let paired = code(&["127.0.0.2", "127.0.0.1"], &server, &server.fingerprint);
        let connected = connect(&paired).await.unwrap();
        assert_eq!(
            connected.url,
            format!("https://127.0.0.1:{}", server.addr.port())
        );
        let health = connected
            .client
            .get(format!("{}/healthz", connected.url))
            .send()
            .await
            .unwrap();
        assert_eq!(health.status(), 200);
    }

    #[tokio::test]
    async fn connect_fails_when_no_address_presents_the_pinned_cert() {
        let server = server();
        let paired = code(&["127.0.0.2", "127.0.0.1"], &server, &"11".repeat(32));
        let Err(ProfileError::Unreachable { tried }) = connect(&paired).await else {
            panic!("expected Unreachable");
        };
        assert!(tried.contains("https://127.0.0.2:"), "{tried}");
        assert!(tried.contains("; https://127.0.0.1:"), "{tried}");
    }

    #[tokio::test]
    async fn probing_shows_the_fingerprint_of_an_untrusted_certificate() {
        let server = server();
        let url = format!("https://{}/", server.addr);
        assert_eq!(
            probe_certificate(&url).await.unwrap(),
            Certificate::Untrusted {
                fingerprint: server.fingerprint.clone()
            }
        );
        let closed = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let Err(ProfileError::Unreachable { tried }) =
            probe_certificate(&format!("https://{closed}")).await
        else {
            panic!("expected Unreachable");
        };
        assert!(tried.starts_with(&format!("https://{closed} (")), "{tried}");
    }
}
