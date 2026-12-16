//! Enrollment: one-time codes, the address and pin a Proxmox node uses to reach this server, and `enroll.sh`.

use std::net::IpAddr;
use std::path::PathBuf;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use omz_core::{AppState, Config};
use omz_setup::Setup;
use rustls::pki_types::CertificateDer;
use rustls::pki_types::pem::PemObject;
use sha2::{Digest, Sha256};
use x509_parser::error::X509Error;
use x509_parser::nom::Err as NomErr;
use x509_parser::prelude::{FromDer, X509Certificate};

use crate::ProxmoxError;
use crate::crypto::random;

/// Crockford's base32: no I, L, O or U to misread.
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// How long a code works.
pub(crate) const CODE_MINUTES: i64 = 30;
const SCRIPT: &str = include_str!("enroll.sh");

/// A new code, `XXXXX-XXXXX`, about 50 bits.
pub(crate) fn new_code() -> omz_core::Result<String> {
    let bytes = random::<10>()?;
    let chars: String = bytes
        .iter()
        .filter_map(|b| ALPHABET.get(usize::from(b % 32)).copied().map(char::from))
        .collect();
    let (head, tail) = chars.split_at_checked(5).unwrap_or((&chars, ""));
    Ok(format!("{head}-{tail}"))
}

/// What is stored for a code: the SHA-256 of its characters, read the way people type them.
pub(crate) fn code_hash(code: &str) -> Vec<u8> {
    let plain: String = code
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .flat_map(char::to_uppercase)
        .map(|c| match c {
            'O' => '0',
            'I' | 'L' => '1',
            other => other,
        })
        .collect();
    Sha256::digest(plain.as_bytes()).to_vec()
}

/// Where a Proxmox node reaches this server, and the `curl --pinnedpubkey` pin when it has no trusted certificate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Base {
    pub(crate) url: String,
    pub(crate) pin: Option<String>,
}

/// A `Host` header as it may appear in a script: a name or address and a port.
fn safe_host(host: &str) -> bool {
    !host.is_empty()
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']'))
}

fn loopback(host: &str) -> bool {
    let name = host
        .rsplit_once(':')
        .filter(|(name, port)| !name.ends_with(':') && port.chars().all(|c| c.is_ascii_digit()))
        .map_or(host, |(name, _)| name);
    let bare = name.trim_start_matches('[').trim_end_matches(']');
    bare.eq_ignore_ascii_case("localhost")
        || bare.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn with_port(ip: IpAddr, port: u16) -> String {
    match ip {
        IpAddr::V4(v4) => format!("{v4}:{port}"),
        IpAddr::V6(v6) => format!("[{v6}]:{port}"),
    }
}

/// Whether `address` ends in a port: `10.0.0.5:7443` and `[fd00::5]:7443` do, `fd00::5` does not.
fn has_port(address: &str) -> bool {
    address.rsplit_once(':').is_some_and(|(name, port)| {
        !port.is_empty()
            && port.chars().all(|c| c.is_ascii_digit())
            && (name.ends_with(']') || !name.contains(':'))
    })
}

/// `address` as the nodes should call it, with `port` when it names none.
pub(crate) fn reachable(address: &str, port: u16) -> Result<String, ProxmoxError> {
    let address = address.trim();
    if !safe_host(address) || loopback(address) {
        return Err(ProxmoxError::Address {
            address: address.to_owned(),
        });
    }
    if has_port(address) {
        return Ok(address.to_owned());
    }
    let bare = address.trim_start_matches('[').trim_end_matches(']');
    Ok(match bare.parse::<IpAddr>() {
        Ok(ip) => with_port(ip, port),
        Err(_name) => format!("{address}:{port}"),
    })
}

/// Where the nodes reach this server: `address` when the admin names one, else the domain when the server
/// has one, else the address the caller used unless that was loopback, else the server's main address.
/// Without a domain the connection is pinned.
pub(crate) fn base(
    state: &AppState,
    host: Option<&str>,
    address: Option<&str>,
) -> Result<Base, ProxmoxError> {
    let port = state.config().listen.port();
    if let Some(address) = address {
        return Ok(Base {
            url: format!("https://{}", reachable(address, port)?),
            pin: Some(pin(state.config())?),
        });
    }
    let setup = omz_setup::running();
    let domain = setup
        .and_then(Setup::current_domain)
        .or_else(|| state.config().domain.clone());
    if let Some(domain) = domain {
        return Ok(Base {
            url: format!("https://{domain}"),
            pin: None,
        });
    }
    let address = setup.map_or(IpAddr::from([127, 0, 0, 1]), Setup::address);
    let host = host
        .filter(|host| safe_host(host) && !loopback(host))
        .map_or_else(|| with_port(address, port), str::to_owned);
    Ok(Base {
        url: format!("https://{host}"),
        pin: Some(pin(state.config())?),
    })
}

fn pinned_cert(config: &Config) -> PathBuf {
    config
        .tls_cert
        .clone()
        .unwrap_or_else(|| config.data_dir.join("tls").join("cert.pem"))
}

/// `sha256//<base64>` of the public key of the certificate clients pin, as `curl --pinnedpubkey` takes it.
pub(crate) fn pin(config: &Config) -> Result<String, ProxmoxError> {
    let path = pinned_cert(config);
    let der =
        CertificateDer::from_pem_file(&path).map_err(|source| ProxmoxError::CertificatePem {
            path: path.clone(),
            source,
        })?;
    spki_pin(&der).map_err(|source| ProxmoxError::CertificateParse { path, source })
}

pub(crate) fn spki_pin(der: &[u8]) -> Result<String, NomErr<X509Error>> {
    let (_, cert) = X509Certificate::from_der(der)?;
    let key = Sha256::digest(cert.tbs_certificate.subject_pki.raw);
    Ok(format!("sha256//{}", STANDARD.encode(key)))
}

/// The one line an admin runs as root on a Proxmox node.
pub(crate) fn command(base: &Base, code: &str) -> String {
    let fetch = match &base.pin {
        Some(pin) => format!("curl -fsSLk --pinnedpubkey '{pin}'"),
        None => "curl -fsSL".to_owned(),
    };
    format!(
        "{fetch} {}/api/v1/proxmox/enroll.sh | bash -s -- {code}",
        base.url
    )
}

/// `enroll.sh` for nodes that reach this server at `base`.
pub(crate) fn script(base: &Base) -> String {
    SCRIPT
        .replace("@OMZ_URL@", &base.url)
        .replace("@OMZ_PIN@", base.pin.as_deref().unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::process::{Command, Stdio};

    use super::{Base, code_hash, command, loopback, new_code, reachable, script, spki_pin};

    #[test]
    fn codes_are_two_groups_of_five_and_forgive_how_they_are_typed() {
        let code = new_code().unwrap();
        assert_eq!(code.len(), 11);
        assert_eq!(code.chars().nth(5), Some('-'));
        assert!(
            code.chars()
                .all(|c| c == '-' || c.is_ascii_digit() || c.is_ascii_uppercase())
        );
        assert_ne!(new_code().unwrap(), code);
        assert_eq!(code_hash("01ABC-DEFGH"), code_hash(" oiabc defgh "));
        assert_eq!(code_hash("01ABC-DEFGH"), code_hash("0LABCDEFGH"));
        assert_ne!(code_hash("01ABC-DEFGH"), code_hash("01ABC-DEFGJ"));
    }

    #[test]
    fn the_command_pins_the_server_only_without_a_trusted_certificate() {
        let pinned = Base {
            url: "https://203.0.113.7:7443".to_owned(),
            pin: Some("sha256//q83vEQ==".to_owned()),
        };
        assert_eq!(
            command(&pinned, "ABCDE-12345"),
            "curl -fsSLk --pinnedpubkey 'sha256//q83vEQ==' https://203.0.113.7:7443/api/v1/proxmox/enroll.sh | bash -s -- ABCDE-12345"
        );
        let trusted = Base {
            url: "https://work.example.com".to_owned(),
            pin: None,
        };
        assert_eq!(
            command(&trusted, "ABCDE-12345"),
            "curl -fsSL https://work.example.com/api/v1/proxmox/enroll.sh | bash -s -- ABCDE-12345"
        );
        let text = script(&pinned);
        assert!(text.contains("OMZ_URL='https://203.0.113.7:7443'"));
        assert!(text.contains("OMZ_PIN='sha256//q83vEQ=='"));
        assert!(script(&trusted).contains("OMZ_PIN=''"));
        assert!(!text.contains("@OMZ_"));
    }

    #[test]
    fn the_script_is_valid_bash() {
        let base = Base {
            url: "https://203.0.113.7:7443".to_owned(),
            pin: None,
        };
        let checked = Command::new("bash")
            .args(["-n", "-c", &script(&base)])
            .status()
            .unwrap();
        assert!(checked.success());
    }

    #[test]
    fn named_addresses_get_the_server_port_unless_they_carry_one() {
        let cases = [
            ("172.21.20.21", "172.21.20.21:7443"),
            (" 172.21.20.21:8443 ", "172.21.20.21:8443"),
            ("omz.lan", "omz.lan:7443"),
            ("omz.lan:443", "omz.lan:443"),
            ("fd00::5", "[fd00::5]:7443"),
            ("[fd00::5]", "[fd00::5]:7443"),
            ("[fd00::5]:9000", "[fd00::5]:9000"),
        ];
        for (typed, wanted) in cases {
            assert_eq!(reachable(typed, 7443).unwrap(), wanted, "{typed}");
        }
        for bad in ["127.0.0.1", "localhost:7443", "a b", "", "x/y"] {
            assert!(reachable(bad, 7443).is_err(), "{bad}");
        }
    }

    #[test]
    fn loopback_hosts_are_not_given_to_other_machines() {
        for host in ["127.0.0.1:7443", "localhost", "[::1]:7443", "LOCALHOST:1"] {
            assert!(loopback(host), "{host}");
        }
        for host in ["203.0.113.7:7443", "work.example.com", "[2001:db8::1]:7443"] {
            assert!(!loopback(host), "{host}");
        }
    }

    #[test]
    fn the_pin_is_the_public_key_hash_curl_checks() {
        let made = rcgen::generate_simple_self_signed(vec!["203.0.113.7".to_owned()]).unwrap();
        let pem = made.cert.pem();
        let ours = spki_pin(made.cert.der()).unwrap();
        let openssl = Command::new("sh")
            .args([
                "-c",
                "openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        openssl
            .stdin
            .as_ref()
            .unwrap()
            .write_all(pem.as_bytes())
            .unwrap();
        let out = openssl.wait_with_output().unwrap();
        let theirs = String::from_utf8(out.stdout).unwrap();
        assert_eq!(ours, format!("sha256//{}", theirs.trim()));
    }
}
