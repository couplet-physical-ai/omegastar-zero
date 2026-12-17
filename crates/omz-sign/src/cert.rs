//! The certificate the engine signs completed documents with.
//! It is a self-signed one made for this server on install, or one an admin brings from a certificate authority.
//! Both are PKCS#12, kept as module secrets.

use std::fmt::Display;

use axum::http::StatusCode;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use chrono::{DateTime, Datelike, Utc};
use omz_core::{AppState, Error, Result};
use p12_keystore::{
    Certificate as P12Certificate, KeyStore, KeyStoreEntry, Pkcs12ImportPolicy, PrivateKey,
    PrivateKeyChain,
};
use rcgen::{
    CertificateParams, DnType, KeyPair, KeyUsagePurpose, PKCS_ECDSA_P256_SHA256, date_time_ymd,
};
use ring::digest::{SHA256, digest};
use ring::rand::{SecureRandom, SystemRandom};
use serde::Serialize;
use utoipa::ToSchema;
use x509_parser::prelude::{FromDer, X509Certificate};

use crate::ID;

const P12: &str = "CERT_P12";
const PASSPHRASE: &str = "CERT_PASSPHRASE";
const SOURCE: &str = "CERT_SOURCE";
const SELF_SIGNED: &str = "self_signed";
const CUSTOM: &str = "custom";
/// How long a self-signed certificate lasts, in years.
const YEARS: i32 = 10;

/// What the engine signs with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Signing {
    pub(crate) p12_base64: String,
    pub(crate) passphrase: String,
}

/// The certificate as admins see it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Certificate {
    /// `self_signed` or `custom`.
    pub(crate) source: String,
    pub(crate) subject: String,
    pub(crate) issuer: String,
    pub(crate) not_after: String,
    /// SHA-256 of the certificate, hex.
    pub(crate) sha256: String,
}

fn failed(what: &str, error: impl Display) -> Error {
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "sign_certificate",
        message: format!("cannot {what}: {error}"),
        hint: "sign.admin_certificate_reset makes a new self-signed certificate.",
    }
}

fn unusable(message: String) -> Error {
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code: "sign_invalid",
        message,
        hint: "Give a PKCS#12 (.p12 or .pfx) file holding the private key and its certificate, and its passphrase.",
    }
}

fn passphrase() -> Result<String> {
    let mut bytes = [0_u8; 24];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|error| failed("draw a passphrase", error))?;
    Ok(hex::encode(bytes))
}

/// A new self-signed signing certificate for `name`, as PKCS#12 sealed with `passphrase`.
pub(crate) fn self_signed(name: &str, passphrase: &str, now: DateTime<Utc>) -> Result<Vec<u8>> {
    let key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)
        .map_err(|error| failed("make a signing key", error))?;
    let mut params = CertificateParams::new(Vec::<String>::new())
        .map_err(|error| failed("describe the certificate", error))?;
    params.distinguished_name.push(DnType::CommonName, name);
    params
        .distinguished_name
        .push(DnType::OrganizationName, name);
    let month = u8::try_from(now.month()).unwrap_or(1);
    let day = u8::try_from(now.day()).unwrap_or(1);
    params.not_before = date_time_ymd(now.year(), month, day);
    params.not_after = date_time_ymd(now.year() + YEARS, month, day.min(28));
    params.key_usages = vec![
        KeyUsagePurpose::DigitalSignature,
        KeyUsagePurpose::ContentCommitment,
    ];
    let cert = params
        .self_signed(&key)
        .map_err(|error| failed("sign the certificate", error))?;
    let chain = PrivateKeyChain::new(
        hex::encode(digest(&SHA256, cert.der()).as_ref()).as_bytes(),
        PrivateKey::from_der(&key.serialize_der())
            .map_err(|error| failed("keep the key", error))?,
        [P12Certificate::from_der(cert.der())
            .map_err(|error| failed("keep the certificate", error))?],
    );
    let mut store = KeyStore::new();
    store.add_entry("signing", KeyStoreEntry::PrivateKeyChain(chain));
    store
        .writer(passphrase)
        .write()
        .map_err(|error| failed("write the certificate", error))
}

/// The leaf certificate of `p12`, checking that it opens with `passphrase` and holds a private key.
pub(crate) fn leaf(p12: &[u8], passphrase: &str) -> Result<Vec<u8>> {
    let store = KeyStore::from_pkcs12(p12, passphrase, Pkcs12ImportPolicy::Relaxed)
        .map_err(|error| unusable(format!("the certificate does not open: {error}")))?;
    let (_, chain) = store
        .private_key_chain()
        .ok_or_else(|| unusable("the file holds no private key".to_owned()))?;
    chain
        .certs()
        .first()
        .map(|cert| cert.as_der().to_vec())
        .ok_or_else(|| unusable("the file holds no certificate for its key".to_owned()))
}

/// How a certificate reads to an admin.
pub(crate) fn describe(source: &str, der: &[u8]) -> Result<Certificate> {
    let (_, cert) = X509Certificate::from_der(der)
        .map_err(|error| unusable(format!("the certificate does not parse: {error}")))?;
    let not_after = DateTime::from_timestamp(cert.validity().not_after.timestamp(), 0)
        .map_or_else(String::new, |at| at.to_rfc3339());
    Ok(Certificate {
        source: source.to_owned(),
        subject: cert.subject().to_string(),
        issuer: cert.issuer().to_string(),
        not_after,
        sha256: hex::encode(digest(&SHA256, der).as_ref()),
    })
}

/// The kept signing certificate, made the first time.
pub(crate) async fn ensure(app: &AppState) -> Result<Signing> {
    let stored = omz_services::secret(app, ID, P12).await?;
    let pass = omz_services::secret(app, ID, PASSPHRASE).await?;
    if let (Some(p12), Some(passphrase)) = (stored, pass)
        && !p12.is_empty()
    {
        return Ok(Signing {
            p12_base64: p12,
            passphrase,
        });
    }
    reset(app).await
}

/// Replaces the certificate with a new self-signed one.
pub(crate) async fn reset(app: &AppState) -> Result<Signing> {
    let passphrase = passphrase()?;
    let p12 = self_signed("Omegastar Zero Sign", &passphrase, Utc::now())?;
    keep(app, &p12, &passphrase, SELF_SIGNED).await
}

/// Replaces the certificate with an admin's, after checking it opens and holds a key.
pub(crate) async fn replace(
    app: &AppState,
    p12_base64: &str,
    passphrase: &str,
) -> Result<Certificate> {
    let p12 = STANDARD
        .decode(p12_base64.trim())
        .map_err(|error| unusable(format!("p12_base64 is not base64: {error}")))?;
    let der = leaf(&p12, passphrase)?;
    let described = describe(CUSTOM, &der)?;
    keep(app, &p12, passphrase, CUSTOM).await?;
    Ok(described)
}

async fn keep(app: &AppState, p12: &[u8], passphrase: &str, source: &str) -> Result<Signing> {
    let encoded = STANDARD.encode(p12);
    omz_services::put_secret(app, ID, P12, &encoded).await?;
    omz_services::put_secret(app, ID, PASSPHRASE, passphrase).await?;
    omz_services::put_secret(app, ID, SOURCE, source).await?;
    Ok(Signing {
        p12_base64: encoded,
        passphrase: passphrase.to_owned(),
    })
}

/// The kept certificate as admins see it; `None` before install.
pub(crate) async fn current(app: &AppState) -> Result<Option<Certificate>> {
    let (Some(p12), Some(passphrase)) = (
        omz_services::secret(app, ID, P12).await?,
        omz_services::secret(app, ID, PASSPHRASE).await?,
    ) else {
        return Ok(None);
    };
    let source = omz_services::secret(app, ID, SOURCE)
        .await?
        .unwrap_or_else(|| SELF_SIGNED.to_owned());
    let bytes = STANDARD
        .decode(p12)
        .map_err(|error| failed("read the kept certificate", error))?;
    let der = leaf(&bytes, &passphrase)?;
    describe(&source, &der).map(Some)
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};

    use super::{describe, leaf, self_signed};

    #[test]
    fn a_self_signed_certificate_opens_with_its_passphrase_and_names_the_server() {
        let now = Utc.with_ymd_and_hms(2026, 12, 16, 12, 0, 0).unwrap();
        let p12 = self_signed("Example Sign", "pass-1", now).unwrap();
        let der = leaf(&p12, "pass-1").unwrap();
        let cert = describe("self_signed", &der).unwrap();
        assert_eq!(cert.source, "self_signed");
        assert!(cert.subject.contains("CN=Example Sign"), "{}", cert.subject);
        assert_eq!(cert.subject, cert.issuer);
        assert!(
            cert.not_after.starts_with("2036-12-16"),
            "{}",
            cert.not_after
        );
        assert_eq!(cert.sha256.len(), 64);
        let wrong = leaf(&p12, "pass-2").unwrap_err().body().error;
        assert_eq!(wrong.code, "sign_invalid");
        assert!(leaf(b"not a p12", "x").is_err());
        assert_ne!(
            self_signed("Example Sign", "pass-1", now).unwrap(),
            p12,
            "a new key each time"
        );
    }
}
