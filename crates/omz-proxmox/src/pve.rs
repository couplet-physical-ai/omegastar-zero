//! The Proxmox VE API client and the answers this module reads from it.
//! A host's certificate is pinned by the SHA-256 of its leaf, so self-signed node certificates work.

use std::error::Error as StdError;
use std::fmt;
use std::io::{self, Read};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use flate2::read::GzDecoder;
use hyper::ext::ReasonPhrase;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::header::{AUTHORIZATION, CONTENT_ENCODING};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use url::{ParseError, Url};

use crate::ProxmoxError;

/// The port `pveproxy` listens on.
pub(crate) const PORT: u16 = 8006;
/// Reads in the 5-second loop.
pub(crate) const QUICK: Duration = Duration::from_secs(4);
/// Reads someone waits for: history, tasks, logs.
pub(crate) const PATIENT: Duration = Duration::from_secs(15);
/// `disks/list` runs `smartctl` on every disk.
pub(crate) const SLOW: Duration = Duration::from_secs(45);

const SEGMENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// An API token, `user@realm!name` and its secret.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Token {
    pub(crate) id: String,
    pub(crate) secret: String,
}

impl fmt::Debug for Token {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Token({}, ***)", self.id)
    }
}

impl Token {
    fn header(&self) -> String {
        format!("PVEAPIToken={}={}", self.id, self.secret)
    }
}

/// `https://<host>:8006/` from what an admin typed: a URL, a host or `host:port`.
pub(crate) fn normalize_url(text: &str) -> Result<Url, ProxmoxError> {
    let trimmed = text.trim();
    let full = if trimmed.contains("://") {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    };
    let invalid = |source| ProxmoxError::Url {
        url: text.to_owned(),
        source,
    };
    let mut url = Url::parse(&full).map_err(invalid)?;
    if url.scheme() != "https" || url.host_str().is_none_or(str::is_empty) {
        return Err(invalid(ParseError::EmptyHost));
    }
    let authority = full
        .split_once("://")
        .and_then(|(_, rest)| rest.split(['/', '?', '#']).next())
        .unwrap_or_default();
    if url.port().is_none() && !authority.ends_with(":443") {
        url.set_port(Some(PORT))
            .map_err(|()| invalid(ParseError::InvalidPort))?;
    }
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

/// Lowercase hex without colons, from `AB:CD:…` as `pvenode cert info` and `openssl` print it.
pub(crate) fn normalize_fingerprint(text: &str) -> Result<String, ProxmoxError> {
    let plain: String = text
        .trim()
        .chars()
        .filter(|c| *c != ':')
        .flat_map(char::to_lowercase)
        .collect();
    if plain.len() == 64 && plain.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(plain)
    } else {
        Err(ProxmoxError::Fingerprint)
    }
}

/// One host's API.
#[derive(Debug, Clone)]
pub(crate) struct Pve {
    http: reqwest::Client,
    base: Url,
    auth: String,
}

#[derive(Deserialize)]
struct Envelope<T> {
    data: T,
}

impl Pve {
    /// A client that accepts only the certificate with `fingerprint`, or one the system trusts without it.
    pub(crate) fn new(
        base: Url,
        fingerprint: Option<&str>,
        token: &Token,
    ) -> Result<Self, ProxmoxError> {
        let http = omz_profile::pinned_client(fingerprint).map_err(ProxmoxError::Client)?;
        Ok(Self {
            http,
            base,
            auth: token.header(),
        })
    }

    /// `GET /api2/json/<path…>`: the `data` of the answer.
    pub(crate) async fn get<T: DeserializeOwned>(
        &self,
        path: &[&str],
        query: &[(&str, String)],
        wait: Duration,
    ) -> Result<T, ProxmoxError> {
        let encoded: Vec<String> = path
            .iter()
            .map(|part| utf8_percent_encode(part, SEGMENT).to_string())
            .collect();
        let target = format!("{}api2/json/{}", self.base, encoded.join("/"));
        let answer = self
            .http
            .get(&target)
            .query(query)
            .header(AUTHORIZATION, &self.auth)
            .timeout(wait)
            .send()
            .await
            .map_err(|source| transport(&self.base, source))?;
        let status = answer.status();
        let reason = answer
            .extensions()
            .get::<ReasonPhrase>()
            .map(|reason| String::from_utf8_lossy(reason.as_bytes()).into_owned());
        let gzipped = answer
            .headers()
            .get(CONTENT_ENCODING)
            .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"gzip"));
        let raw = answer
            .bytes()
            .await
            .map_err(|source| transport(&self.base, source))?;
        let body = if gzipped {
            gunzip(&raw).map_err(|source| ProxmoxError::Gzip {
                path: path.join("/"),
                source,
            })?
        } else {
            raw.to_vec()
        };
        if !status.is_success() {
            return Err(refused(status.as_u16(), &body, reason.as_deref()));
        }
        serde_json::from_slice::<Envelope<T>>(&body)
            .map(|envelope| envelope.data)
            .map_err(|source| ProxmoxError::Decode {
                path: path.join("/"),
                source,
            })
    }
}

/// Proxmox gzips some answers, such as the journal, whether or not the client asked.
fn gunzip(bytes: &[u8]) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    GzDecoder::new(bytes).read_to_end(&mut out)?;
    Ok(out)
}

/// A cluster's API: the enrolled node first, then the other nodes when it does not answer.
#[derive(Debug)]
pub(crate) struct Conn {
    tries: Vec<Pve>,
    preferred: AtomicUsize,
}

impl Conn {
    pub(crate) fn new(tries: Vec<Pve>) -> Self {
        Self {
            tries,
            preferred: AtomicUsize::new(0),
        }
    }

    /// [`Pve::get`] on the node that answered last, then on the others while none can be reached.
    pub(crate) async fn get<T: DeserializeOwned>(
        &self,
        path: &[&str],
        query: &[(&str, String)],
        wait: Duration,
    ) -> Result<T, ProxmoxError> {
        let count = self.tries.len();
        let first = self.preferred.load(Ordering::Relaxed);
        let mut last = None;
        for step in 0..count {
            let index = (first + step) % count;
            let Some(pve) = self.tries.get(index) else {
                continue;
            };
            match pve.get(path, query, wait).await {
                Ok(found) => {
                    self.preferred.store(index, Ordering::Relaxed);
                    return Ok(found);
                }
                Err(error @ ProxmoxError::Unreachable { .. }) => last = Some(error),
                Err(error) => return Err(error),
            }
        }
        Err(last.unwrap_or_else(|| ProxmoxError::Unknown {
            what: "an address".to_owned(),
        }))
    }
}

/// The error for a refused request: the message in the body, else the reason Proxmox put in the status line.
fn refused(status: u16, body: &[u8], reason: Option<&str>) -> ProxmoxError {
    let parsed: Option<Value> = serde_json::from_slice(body).ok();
    let message = parsed
        .as_ref()
        .and_then(|value| value.get("message"))
        .and_then(Value::as_str)
        .map_or_else(
            || String::from_utf8_lossy(body).trim().to_owned(),
            |text| text.trim().to_owned(),
        );
    let message = if message.is_empty() || message == "{\"data\":null}" {
        reason
            .map(str::trim)
            .filter(|reason| !reason.is_empty())
            .unwrap_or("no reason given")
            .to_owned()
    } else {
        message
    };
    if status == 401 || status == 403 {
        ProxmoxError::TokenInvalid { status, message }
    } else {
        ProxmoxError::Pve { status, message }
    }
}

fn transport(base: &Url, source: reqwest::Error) -> ProxmoxError {
    let url = base.as_str().trim_end_matches('/').to_owned();
    if rejected_certificate(&source) {
        ProxmoxError::FingerprintMismatch { url, source }
    } else {
        ProxmoxError::Unreachable { url, source }
    }
}

/// Whether TLS refused the host's certificate somewhere down the chain of `error`.
fn rejected_certificate(error: &(dyn StdError + 'static)) -> bool {
    let mut current = Some(error);
    while let Some(cause) = current {
        if let Some(tls) = cause.downcast_ref::<rustls::Error>() {
            return matches!(tls, rustls::Error::InvalidCertificate(_));
        }
        let wrapped = cause
            .downcast_ref::<io::Error>()
            .and_then(io::Error::get_ref);
        current = match wrapped {
            Some(inner) => Some(inner),
            None => cause.source(),
        };
    }
    false
}

/// Numbers and flags as Proxmox writes them: flags as `0`/`1`, some numbers as strings.
pub(crate) mod lenient {
    use serde::{Deserialize, Deserializer};
    use serde_json::Value;

    pub(crate) fn float(value: &Value) -> Option<f64> {
        match value {
            Value::Number(number) => number.as_f64(),
            Value::String(text) => text.trim().parse().ok(),
            Value::Bool(_) | Value::Null | Value::Array(_) | Value::Object(_) => None,
        }
    }

    pub(crate) fn whole(value: &Value) -> Option<u64> {
        match value {
            Value::Number(number) => number.as_u64(),
            Value::String(text) => text.trim().parse().ok(),
            Value::Bool(_) | Value::Null | Value::Array(_) | Value::Object(_) => None,
        }
    }

    pub(crate) fn f64<'de, D: Deserializer<'de>>(d: D) -> Result<Option<f64>, D::Error> {
        Ok(Option::<Value>::deserialize(d)?.as_ref().and_then(float))
    }

    pub(crate) fn u64<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
        Ok(Option::<Value>::deserialize(d)?.as_ref().and_then(whole))
    }

    pub(crate) fn u32<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u32>, D::Error> {
        Ok(Option::<Value>::deserialize(d)?
            .as_ref()
            .and_then(whole)
            .and_then(|n| u32::try_from(n).ok()))
    }

    pub(crate) fn flag<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
        Ok(match Option::<Value>::deserialize(d)? {
            Some(Value::Bool(flag)) => flag,
            Some(Value::Number(number)) => number.as_f64().is_some_and(|n| n != 0.0),
            Some(Value::String(text)) => matches!(text.trim(), "1" | "true" | "yes"),
            Some(Value::Null | Value::Array(_) | Value::Object(_)) | None => false,
        })
    }
}

/// One entry of `/cluster/resources`.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Resource {
    #[serde(rename = "type")]
    pub(crate) kind: String,
    pub(crate) node: Option<String>,
    pub(crate) status: Option<String>,
    pub(crate) name: Option<String>,
    pub(crate) storage: Option<String>,
    pub(crate) plugintype: Option<String>,
    pub(crate) content: Option<String>,
    pub(crate) tags: Option<String>,
    #[serde(default, deserialize_with = "lenient::u32")]
    pub(crate) vmid: Option<u32>,
    #[serde(default, deserialize_with = "lenient::f64")]
    pub(crate) cpu: Option<f64>,
    #[serde(default, deserialize_with = "lenient::u32")]
    pub(crate) maxcpu: Option<u32>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) mem: Option<u64>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) maxmem: Option<u64>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) disk: Option<u64>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) maxdisk: Option<u64>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) netin: Option<u64>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) netout: Option<u64>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) uptime: Option<u64>,
    #[serde(default, deserialize_with = "lenient::flag")]
    pub(crate) template: bool,
    #[serde(default, deserialize_with = "lenient::flag")]
    pub(crate) shared: bool,
}

/// One entry of `/cluster/status`: the cluster itself, or a node.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Member {
    #[serde(rename = "type")]
    pub(crate) kind: String,
    pub(crate) name: String,
    pub(crate) ip: Option<String>,
    #[serde(default, deserialize_with = "lenient::flag")]
    pub(crate) local: bool,
    #[serde(default, deserialize_with = "lenient::flag")]
    pub(crate) quorate: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub(crate) struct Usage {
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) used: Option<u64>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) total: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub(crate) struct CpuInfo {
    #[serde(default, deserialize_with = "lenient::u32")]
    pub(crate) cpus: Option<u32>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub(crate) struct Kernel {
    pub(crate) release: Option<String>,
}

/// `/nodes/{node}/status`.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct NodeStatus {
    #[serde(default, deserialize_with = "lenient::f64")]
    pub(crate) cpu: Option<f64>,
    #[serde(default)]
    pub(crate) cpuinfo: CpuInfo,
    #[serde(default)]
    pub(crate) loadavg: Vec<Value>,
    #[serde(default)]
    pub(crate) memory: Usage,
    #[serde(default)]
    pub(crate) swap: Usage,
    #[serde(default)]
    pub(crate) rootfs: Usage,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) uptime: Option<u64>,
    pub(crate) pveversion: Option<String>,
    pub(crate) kversion: Option<String>,
    #[serde(rename = "current-kernel", default)]
    pub(crate) current_kernel: Kernel,
}

/// One task of `/cluster/tasks` or `/nodes/{node}/tasks`.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct TaskEntry {
    pub(crate) upid: String,
    pub(crate) node: String,
    #[serde(rename = "type")]
    pub(crate) kind: String,
    #[serde(default)]
    pub(crate) id: String,
    #[serde(default)]
    pub(crate) user: String,
    pub(crate) status: Option<String>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) starttime: Option<u64>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) endtime: Option<u64>,
}

/// One line of a task log.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct LogLine {
    #[serde(default)]
    pub(crate) t: String,
}

/// One entry of `/cluster/log`.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct ClusterLogEntry {
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) time: Option<u64>,
    #[serde(default)]
    pub(crate) node: String,
    #[serde(default)]
    pub(crate) tag: String,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) pid: Option<u64>,
    #[serde(default)]
    pub(crate) msg: String,
}

/// One disk of `/nodes/{node}/disks/list`.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct DiskEntry {
    pub(crate) devpath: String,
    pub(crate) model: Option<String>,
    pub(crate) serial: Option<String>,
    #[serde(rename = "type")]
    pub(crate) kind: Option<String>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) size: Option<u64>,
    pub(crate) health: Option<String>,
    #[serde(default, deserialize_with = "lenient::u32")]
    pub(crate) wearout: Option<u32>,
    pub(crate) used: Option<String>,
}

/// One pool of `/nodes/{node}/disks/zfs`.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct PoolEntry {
    pub(crate) name: String,
    pub(crate) health: Option<String>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) size: Option<u64>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) alloc: Option<u64>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) free: Option<u64>,
    #[serde(default, deserialize_with = "lenient::u64")]
    pub(crate) frag: Option<u64>,
}

/// One entry of `/cluster/ha/status/current`.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct HaEntry {
    pub(crate) id: String,
    #[serde(rename = "type")]
    pub(crate) kind: Option<String>,
    pub(crate) node: Option<String>,
    pub(crate) status: Option<String>,
    pub(crate) state: Option<String>,
    pub(crate) sid: Option<String>,
}

/// `/version`.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Version {
    pub(crate) version: String,
}

#[cfg(test)]
mod tests {
    use super::{ProxmoxError, normalize_fingerprint, normalize_url};

    #[test]
    fn urls_default_to_https_on_8006_with_no_path() {
        let cases = [
            ("pve1.lab", "https://pve1.lab:8006/"),
            ("10.0.0.11:8006", "https://10.0.0.11:8006/"),
            ("https://pve1.lab:8006/#v1:0", "https://pve1.lab:8006/"),
            ("https://pve.example.com/", "https://pve.example.com:8006/"),
            (
                "https://pve.example.com:443/api2/json",
                "https://pve.example.com/",
            ),
            (" https://[fd00::11]:8006 ", "https://[fd00::11]:8006/"),
        ];
        for (typed, url) in cases {
            assert_eq!(normalize_url(typed).unwrap().as_str(), url, "{typed}");
        }
        for bad in ["http://pve1:8006", "https://", "ftp://x", ""] {
            assert!(
                matches!(normalize_url(bad), Err(ProxmoxError::Url { .. })),
                "{bad}"
            );
        }
    }

    #[test]
    fn fingerprints_are_kept_as_lowercase_hex() {
        let colons = "AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89";
        let plain = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
        assert_eq!(normalize_fingerprint(colons).unwrap(), plain);
        assert_eq!(normalize_fingerprint(plain).unwrap(), plain);
        for bad in ["AB:CD", &format!("{plain}00"), &plain.replace('a', "g")] {
            assert!(matches!(
                normalize_fingerprint(bad),
                Err(ProxmoxError::Fingerprint)
            ));
        }
    }
}
