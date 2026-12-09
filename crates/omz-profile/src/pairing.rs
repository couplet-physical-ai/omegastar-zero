use std::str::FromStr;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};

use crate::{ProfileError, Result};

/// Every version 1 pairing code starts with this.
pub const PREFIX: &str = "OMZ1-";

/// A decoded pairing code, as described in `contract/pairing.md`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairingCode {
    #[serde(rename = "v")]
    pub version: u32,
    /// Server addresses, public ones first.
    #[serde(rename = "h")]
    pub hosts: Vec<String>,
    #[serde(rename = "p")]
    pub port: u16,
    /// The setup token sent as `Authorization: Setup <token>`.
    #[serde(rename = "t")]
    pub token: String,
    /// SHA-256 of the server's leaf certificate DER, lowercase hex.
    #[serde(rename = "f")]
    pub fingerprint: String,
}

impl PairingCode {
    /// The code as the server prints it.
    pub fn encode(&self) -> Result<String> {
        let json = serde_json::to_vec(self)?;
        Ok(format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(json)))
    }

    /// `https://<host>:<port>` for every address, in order; IPv6 addresses get brackets.
    pub fn urls(&self) -> Vec<String> {
        self.hosts
            .iter()
            .map(|host| {
                if host.contains(':') {
                    format!("https://[{host}]:{}", self.port)
                } else {
                    format!("https://{host}:{}", self.port)
                }
            })
            .collect()
    }
}

impl FromStr for PairingCode {
    type Err = ProfileError;

    /// Accepts surrounding whitespace, since codes are pasted.
    fn from_str(code: &str) -> Result<Self> {
        let body = code
            .trim()
            .strip_prefix(PREFIX)
            .ok_or(ProfileError::PairingPrefix)?;
        let code: Self = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(body)?)?;
        if code.version != 1 {
            return Err(ProfileError::PairingVersion(code.version));
        }
        if code.hosts.is_empty() {
            return Err(ProfileError::PairingNoHosts);
        }
        Ok(code)
    }
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;

    use super::PairingCode;
    use crate::ProfileError;

    fn code(json: &str) -> String {
        format!("OMZ1-{}", URL_SAFE_NO_PAD.encode(json))
    }

    #[test]
    fn decodes_the_contract_example() {
        let text =
            code(r#"{"v":1,"h":["203.0.113.7","10.0.0.5"],"p":7443,"t":"dG9rZW4","f":"ab12"}"#);
        let decoded: PairingCode = format!("  {text}\n").parse().unwrap();
        assert_eq!(decoded.version, 1);
        assert_eq!(decoded.hosts, ["203.0.113.7", "10.0.0.5"]);
        assert_eq!(decoded.port, 7443);
        assert_eq!(decoded.token, "dG9rZW4");
        assert_eq!(decoded.fingerprint, "ab12");
        assert_eq!(
            decoded.urls(),
            ["https://203.0.113.7:7443", "https://10.0.0.5:7443"]
        );
        assert_eq!(
            decoded.encode().unwrap().parse::<PairingCode>().unwrap(),
            decoded
        );
    }

    #[test]
    fn ipv6_hosts_get_brackets() {
        let decoded: PairingCode = code(r#"{"v":1,"h":["2001:db8::1"],"p":9,"t":"x","f":"y"}"#)
            .parse()
            .unwrap();
        assert_eq!(decoded.urls(), ["https://[2001:db8::1]:9"]);
    }

    #[test]
    fn rejects_bad_codes() {
        type Check = fn(&ProfileError) -> bool;
        let cases: Vec<(String, Check)> = vec![
            ("OMZ2-abc".into(), |e| {
                matches!(e, ProfileError::PairingPrefix)
            }),
            ("OMZ1-***".into(), |e| {
                matches!(e, ProfileError::PairingBase64(_))
            }),
            (code("[1,2]"), |e| matches!(e, ProfileError::PairingJson(_))),
            (code(r#"{"v":2,"h":["a"],"p":1,"t":"x","f":"y"}"#), |e| {
                matches!(e, ProfileError::PairingVersion(2))
            }),
            (code(r#"{"v":1,"h":[],"p":1,"t":"x","f":"y"}"#), |e| {
                matches!(e, ProfileError::PairingNoHosts)
            }),
        ];
        for (text, expected) in cases {
            let error = text.parse::<PairingCode>().unwrap_err();
            assert!(expected(&error), "{text}: {error:?}");
        }
    }
}
