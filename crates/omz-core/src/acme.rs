//! The certificate authority the server asks for domain certificates: Let's Encrypt unless `[acme]` names another.

use std::path::PathBuf;

use serde::Deserialize;

/// Let's Encrypt's production directory.
pub const LETS_ENCRYPT: &str = "https://acme-v02.api.letsencrypt.org/directory";

/// `[acme]` in `server.toml`, for a private or test certificate authority such as pebble.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Acme {
    /// Directory URL of the certificate authority; unset means Let's Encrypt.
    pub directory: Option<String>,
    /// PEM file with the root certificate of the authority's own HTTPS endpoint; unset means the public roots.
    pub ca_root: Option<PathBuf>,
    /// Email the authority may write to about expiring certificates.
    pub contact: Option<String>,
}

impl Acme {
    /// The directory URL to use.
    pub fn directory_url(&self) -> &str {
        self.directory.as_deref().unwrap_or(LETS_ENCRYPT)
    }

    /// Applies `OMZ_ACME_DIRECTORY`, `OMZ_ACME_CA_ROOT` and `OMZ_ACME_CONTACT`.
    pub(crate) fn apply_env(&mut self, env: &impl Fn(&str) -> Option<String>) {
        if let Some(directory) = env("OMZ_ACME_DIRECTORY") {
            self.directory = Some(directory);
        }
        if let Some(root) = env("OMZ_ACME_CA_ROOT") {
            self.ca_root = Some(PathBuf::from(root));
        }
        if let Some(contact) = env("OMZ_ACME_CONTACT") {
            self.contact = Some(contact);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::{Acme, LETS_ENCRYPT};

    #[test]
    fn lets_encrypt_unless_the_file_or_environment_says_otherwise() {
        let mut acme = Acme::default();
        assert_eq!(acme.directory_url(), LETS_ENCRYPT);
        acme.apply_env(&|_: &str| None);
        assert_eq!(acme, Acme::default());

        let mut acme: Acme = toml::from_str(
            "directory = \"https://127.0.0.1:14000/dir\"\nca_root = \"/etc/pebble.pem\"\n",
        )
        .unwrap();
        assert_eq!(acme.directory_url(), "https://127.0.0.1:14000/dir");
        assert_eq!(acme.ca_root, Some(PathBuf::from("/etc/pebble.pem")));
        acme.apply_env(&|var: &str| match var {
            "OMZ_ACME_DIRECTORY" => Some("https://ca.example.com/dir".to_owned()),
            "OMZ_ACME_CA_ROOT" => Some("/root.pem".to_owned()),
            "OMZ_ACME_CONTACT" => Some("ops@example.com".to_owned()),
            _ => None,
        });
        assert_eq!(
            acme,
            Acme {
                directory: Some("https://ca.example.com/dir".to_owned()),
                ca_root: Some(PathBuf::from("/root.pem")),
                contact: Some("ops@example.com".to_owned()),
            }
        );
        assert!(toml::from_str::<Acme>("other = 1").is_err());
    }
}
