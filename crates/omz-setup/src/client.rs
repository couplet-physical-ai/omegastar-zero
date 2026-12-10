//! A client for a server whose certificate is pinned by fingerprint, and the setup progress read with it.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use omz_core::crypto::crypto_provider;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, ClientConfig, DigitallySignedStruct, SignatureScheme};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::state::SetupState;

/// Accepts exactly the certificate whose DER hashes to the pinned SHA-256; names and dates are not checked.
#[derive(Debug)]
struct Pinned {
    fingerprint: String,
    provider: Arc<CryptoProvider>,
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
        if hex::encode(Sha256::digest(end_entity)) == self.fingerprint {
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
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// A rustls client configuration that trusts only the certificate with `fingerprint` (SHA-256 hex of its DER).
pub fn pinned_tls_config(fingerprint: &str) -> Result<ClientConfig, rustls::Error> {
    let provider = Arc::new(crypto_provider());
    let verifier = Arc::new(Pinned {
        fingerprint: fingerprint.trim().to_ascii_lowercase(),
        provider: Arc::clone(&provider),
    });
    Ok(ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth())
}

#[derive(Debug, thiserror::Error)]
pub enum ClientError {
    #[error("cannot set up TLS")]
    Tls(#[from] rustls::Error),
    #[error("request to the server failed")]
    Http(#[from] reqwest::Error),
    #[error("the server answered {status}: {body}")]
    Status { status: u16, body: String },
}

/// An HTTPS client for a server pinned by certificate fingerprint, as the pairing code gives it.
pub fn pinned_client(fingerprint: &str) -> Result<reqwest::Client, ClientError> {
    Ok(reqwest::Client::builder()
        .tls_backend_preconfigured(pinned_tls_config(fingerprint)?)
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(20))
        .build()?)
}

/// `GET /healthz`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Health {
    pub ok: bool,
    pub version: String,
    pub mode: String,
    /// Each bundled service's state, `up` or `starting`, once setup is complete.
    #[serde(default)]
    pub services: BTreeMap<String, String>,
}

pub async fn health(client: &reqwest::Client, base: &str) -> Result<Health, ClientError> {
    get(client, &format!("{base}/healthz"), None).await
}

/// `GET /api/setup/state`. With the setup token the answer includes the pairing code.
pub async fn fetch_state(
    client: &reqwest::Client,
    base: &str,
    token: Option<&str>,
) -> Result<SetupState, ClientError> {
    get(client, &format!("{base}/api/setup/state"), token).await
}

async fn get<T: for<'de> Deserialize<'de>>(
    client: &reqwest::Client,
    url: &str,
    token: Option<&str>,
) -> Result<T, ClientError> {
    let mut request = client.get(url);
    if let Some(token) = token {
        request = request.header("authorization", format!("Setup {token}"));
    }
    let response = request.send().await?;
    let status = response.status();
    if status.is_success() {
        Ok(response.json().await?)
    } else {
        Err(ClientError::Status {
            status: status.as_u16(),
            body: response.text().await.unwrap_or_default(),
        })
    }
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, TcpListener};

    use axum::http::{HeaderMap, StatusCode};
    use axum::response::{IntoResponse, Response};
    use axum::routing::get;
    use axum::{Json, Router};
    use axum_server::tls_rustls::RustlsConfig;
    use omz_core::Config;
    use omz_core::crypto::install_crypto_provider;
    use serde_json::json;

    use super::{ClientError, Health, fetch_state, health, pinned_client};
    use crate::state::{SetupState, Step, StepId};
    use crate::tls;

    async fn state(headers: HeaderMap) -> Response {
        let mut state = SetupState::from_steps(vec![Step::new(StepId::Images)]);
        match headers
            .get("authorization")
            .map(|value| value.to_str().unwrap_or_default())
        {
            None => Json(state).into_response(),
            Some("Setup tok") => {
                state.pairing_code = Some("OMZ1-x".into());
                Json(state).into_response()
            }
            Some(_) => (StatusCode::UNAUTHORIZED, "wrong token").into_response(),
        }
    }

    #[tokio::test]
    async fn the_pinned_client_trusts_only_its_certificate() {
        install_crypto_provider();
        let dir = tempfile::tempdir().unwrap();
        let config = Config {
            data_dir: dir.path().to_owned(),
            ..Config::default()
        };
        let loopback = IpAddr::from([127, 0, 0, 1]);
        let tls = tls::load_or_create(&config, &tls::names(&[loopback], None)).unwrap();
        let app = Router::new()
            .route(
                "/healthz",
                get(|| async {
                    Json(json!({"ok": true, "version": "1.2.3", "mode": "starting",
                        "services": {"zulip": "starting"}}))
                }),
            )
            .route("/api/setup/state", get(state));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = format!("https://{}", listener.local_addr().unwrap());
        let rustls = RustlsConfig::from_config(tls.server_config().unwrap());
        let server = axum_server::from_tcp_rustls(listener, rustls).unwrap();
        tokio::spawn(server.serve(app.into_make_service()));

        let client = pinned_client(&format!(" {} ", tls.fingerprint.to_uppercase())).unwrap();
        let expected = Health {
            ok: true,
            version: "1.2.3".into(),
            mode: "starting".into(),
            services: [("zulip".to_owned(), "starting".to_owned())].into(),
        };
        assert_eq!(health(&client, &base).await.unwrap(), expected);
        let anonymous = fetch_state(&client, &base, None).await.unwrap();
        assert_eq!(anonymous.pairing_code, None);
        assert_eq!(anonymous.steps.len(), 1);
        let holder = fetch_state(&client, &base, Some("tok")).await.unwrap();
        assert_eq!(holder.pairing_code.as_deref(), Some("OMZ1-x"));
        let refused = fetch_state(&client, &base, Some("bad")).await.unwrap_err();
        assert!(
            matches!(&refused, ClientError::Status { status: 401, body } if body == "wrong token"),
            "{refused:?}"
        );

        let stranger = pinned_client(&"ab".repeat(32)).unwrap();
        assert!(matches!(
            health(&stranger, &base).await,
            Err(ClientError::Http(_))
        ));
    }
}
