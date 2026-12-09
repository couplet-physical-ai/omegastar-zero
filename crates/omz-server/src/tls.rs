use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use omz_core::Config;
use omz_core::crypto::crypto_provider;
use rcgen::CertifiedKey;
use rustls::ServerConfig;
use rustls::pki_types::pem::{self, PemObject};
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use sha2::{Digest, Sha256};

#[derive(Debug, thiserror::Error)]
pub enum TlsError {
    #[error("cannot write {path}")]
    Write {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("cannot read PEM from {path}")]
    Pem {
        path: PathBuf,
        #[source]
        source: pem::Error,
    },
    #[error("{path} holds no certificate")]
    NoCertificate { path: PathBuf },
    #[error("cannot generate a self-signed certificate")]
    Generate(#[from] rcgen::Error),
    #[error("the certificate and key do not make a TLS configuration")]
    Config(#[from] rustls::Error),
}

#[derive(Debug)]
pub(crate) struct Tls {
    pub(crate) config: Arc<ServerConfig>,
    /// SHA-256 of the leaf certificate's DER, lowercase hex: what clients pin.
    pub(crate) fingerprint: String,
}

/// Uses `tls_cert`/`tls_key` when both are configured. Otherwise uses the pair in `data_dir/tls`,
/// generating a self-signed one on first start.
pub(crate) fn load_or_create(config: &Config) -> Result<Tls, TlsError> {
    if let (Some(cert), Some(key)) = (&config.tls_cert, &config.tls_key) {
        return load(cert, key);
    }
    let dir = config.data_dir.join("tls");
    let cert = dir.join("cert.pem");
    let key = dir.join("key.pem");
    if !cert.exists() {
        generate(&dir, &cert, &key, config.domain.as_deref())?;
    }
    load(&cert, &key)
}

fn generate(dir: &Path, cert: &Path, key: &Path, domain: Option<&str>) -> Result<(), TlsError> {
    let names: Vec<String> = ["localhost"]
        .into_iter()
        .chain(domain)
        .map(str::to_owned)
        .collect();
    let CertifiedKey {
        cert: certificate,
        signing_key,
    } = rcgen::generate_simple_self_signed(names)?;
    fs::create_dir_all(dir).map_err(|source| TlsError::Write {
        path: dir.to_owned(),
        source,
    })?;
    write_private(key, signing_key.serialize_pem().as_bytes())?;
    write_private(cert, certificate.pem().as_bytes())
}

fn write_private(path: &Path, contents: &[u8]) -> Result<(), TlsError> {
    OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
        .and_then(|mut file| file.write_all(contents))
        .map_err(|source| TlsError::Write {
            path: path.to_owned(),
            source,
        })
}

fn load(cert: &Path, key: &Path) -> Result<Tls, TlsError> {
    let pem_error = |path: &Path| {
        let path = path.to_owned();
        move |source| TlsError::Pem { path, source }
    };
    let chain = CertificateDer::pem_file_iter(cert)
        .and_then(Iterator::collect::<Result<Vec<_>, _>>)
        .map_err(pem_error(cert))?;
    let leaf = chain.first().ok_or_else(|| TlsError::NoCertificate {
        path: cert.to_owned(),
    })?;
    let fingerprint = hex::encode(Sha256::digest(leaf));
    let key = PrivateKeyDer::from_pem_file(key).map_err(pem_error(key))?;
    let mut config = ServerConfig::builder_with_provider(Arc::new(crypto_provider()))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(chain, key)?;
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(Tls {
        config: Arc::new(config),
        fingerprint,
    })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    use omz_core::Config;
    use rustls::pki_types::CertificateDer;
    use rustls::pki_types::pem::PemObject;
    use sha2::{Digest, Sha256};

    use super::{TlsError, load_or_create};

    fn config(dir: &Path) -> Config {
        Config {
            data_dir: dir.to_owned(),
            domain: Some("work.example.com".into()),
            ..Config::default()
        }
    }

    #[test]
    fn first_start_generates_a_pair_that_later_starts_reuse() {
        let dir = tempfile::tempdir().unwrap();
        let first = load_or_create(&config(dir.path())).unwrap();
        let second = load_or_create(&config(dir.path())).unwrap();
        assert_eq!(first.fingerprint, second.fingerprint);

        let cert = dir.path().join("tls/cert.pem");
        let der = CertificateDer::from_pem_file(&cert).unwrap();
        assert_eq!(first.fingerprint, hex::encode(Sha256::digest(&der)));
        assert_eq!(first.fingerprint.len(), 64);
        let key_mode = fs::metadata(dir.path().join("tls/key.pem"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(key_mode & 0o777, 0o600);
        assert_eq!(
            first.config.alpn_protocols,
            [b"h2".to_vec(), b"http/1.1".to_vec()]
        );
    }

    #[test]
    fn configured_paths_win_over_the_generated_pair() {
        let generated = tempfile::tempdir().unwrap();
        let own = load_or_create(&config(generated.path())).unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let config = Config {
            tls_cert: Some(generated.path().join("tls/cert.pem")),
            tls_key: Some(generated.path().join("tls/key.pem")),
            ..config(elsewhere.path())
        };
        assert_eq!(
            load_or_create(&config).unwrap().fingerprint,
            own.fingerprint
        );
        assert!(!elsewhere.path().join("tls").exists());
    }

    #[test]
    fn unreadable_or_empty_files_are_errors() {
        let dir = tempfile::tempdir().unwrap();
        let empty = dir.path().join("empty.pem");
        fs::write(&empty, "").unwrap();
        let missing = Config {
            tls_cert: Some(dir.path().join("missing.pem")),
            tls_key: Some(empty.clone()),
            ..config(dir.path())
        };
        assert!(matches!(
            load_or_create(&missing),
            Err(TlsError::Pem { .. })
        ));
        let no_cert = Config {
            tls_cert: Some(empty.clone()),
            tls_key: Some(empty),
            ..config(dir.path())
        };
        assert!(matches!(
            load_or_create(&no_cert),
            Err(TlsError::NoCertificate { .. })
        ));
    }
}
