//! Adding hosts, by enrollment or by hand: the connection test, cluster discovery and the saved record.

use std::net::IpAddr;
use std::sync::Arc;

use omz_profile::Certificate;
use sqlx::PgPool;
use url::Url;
use uuid::Uuid;

use crate::ProxmoxError;
use crate::crypto;
use crate::live::{Live, Reach};
use crate::model::{Host, HostStatus, NodeCert};
use crate::pve::{
    Conn, Member, PATIENT, PORT, Pve, Token, Version, normalize_fingerprint, normalize_url,
};
use crate::store::{Endpoint, HostRow, NewHost};

/// What a host says about itself through a working token.
#[derive(Debug, Clone)]
pub(crate) struct Discovered {
    pub(crate) version: String,
    pub(crate) cluster: Option<String>,
    pub(crate) nodes: Vec<Member>,
}

impl Discovered {
    pub(crate) fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.nodes.iter().map(|n| n.name.clone()).collect();
        names.sort();
        names
    }

    /// The node that answered.
    pub(crate) fn local(&self) -> Option<&str> {
        self.nodes.iter().find(|n| n.local).map(|n| n.name.as_str())
    }
}

pub(crate) async fn discover(pve: &Pve) -> Result<Discovered, ProxmoxError> {
    let (version, members) = tokio::try_join!(
        pve.get::<Version>(&["version"], &[], PATIENT),
        pve.get::<Vec<Member>>(&["cluster", "status"], &[], PATIENT),
    )?;
    let cluster = members
        .iter()
        .find(|m| m.kind == "cluster")
        .map(|m| m.name.clone());
    Ok(Discovered {
        version: version.version,
        cluster,
        nodes: members.into_iter().filter(|m| m.kind == "node").collect(),
    })
}

/// The fingerprint to pin: the one given, else none for a certificate the system trusts, else the one first seen.
pub(crate) async fn pin_for(
    url: &Url,
    given: Option<&str>,
) -> Result<Option<String>, ProxmoxError> {
    if let Some(given) = given {
        return normalize_fingerprint(given).map(Some);
    }
    match omz_profile::probe_certificate(url.as_str().trim_end_matches('/')).await {
        Ok(Certificate::Trusted) => Ok(None),
        Ok(Certificate::Untrusted { fingerprint }) => Ok(Some(fingerprint)),
        Err(source) => Err(ProxmoxError::NoAnswer {
            url: url.to_string(),
            source: Box::new(source),
        }),
    }
}

fn node_url(ip: &str) -> Option<String> {
    match ip.parse::<IpAddr>().ok()? {
        IpAddr::V4(v4) => Some(format!("https://{v4}:{PORT}/")),
        IpAddr::V6(v6) => Some(format!("https://[{v6}]:{PORT}/")),
    }
}

/// The cluster's other nodes, each pinned by its own certificate, for when the enrolled node does not answer.
pub(crate) fn endpoints(
    nodes: &[Member],
    certs: &[NodeCert],
    primary: &Url,
    primary_pin: Option<&str>,
) -> Vec<Endpoint> {
    nodes
        .iter()
        .filter_map(|member| {
            let url = node_url(member.ip.as_deref()?)?;
            if url == primary.as_str() {
                return None;
            }
            let fingerprint = if primary_pin.is_none() {
                None
            } else {
                let cert = certs.iter().find(|c| c.name == member.name)?;
                Some(normalize_fingerprint(&cert.fingerprint).ok()?)
            };
            Some(Endpoint {
                node: member.name.clone(),
                url,
                fingerprint,
            })
        })
        .collect()
}

/// A token, an address and a pin that work, ready to save.
#[derive(Debug, Clone)]
pub(crate) struct Checked {
    pub(crate) url: Url,
    pub(crate) fingerprint: Option<String>,
    pub(crate) discovered: Discovered,
}

/// Tries each URL in turn with the token and pin; the first that answers wins.
pub(crate) async fn check(
    urls: &[Url],
    fingerprint: Option<&str>,
    token: &Token,
) -> Result<Checked, ProxmoxError> {
    let mut failure = None;
    for url in urls {
        let pve = Pve::new(url.clone(), fingerprint, token)?;
        match discover(&pve).await {
            Ok(discovered) => {
                return Ok(Checked {
                    url: url.clone(),
                    fingerprint: fingerprint.map(str::to_owned),
                    discovered,
                });
            }
            Err(
                error @ (ProxmoxError::Unreachable { .. }
                | ProxmoxError::FingerprintMismatch { .. }),
            ) => {
                failure = Some(error);
            }
            Err(error) => return Err(error),
        }
    }
    Err(failure.unwrap_or_else(|| ProxmoxError::Unknown {
        what: "an address".to_owned(),
    }))
}

/// The record of a checked host; `node` names it when it is not in a cluster.
pub(crate) async fn record(
    pool: &PgPool,
    checked: &Checked,
    token: &Token,
    certs: &[NodeCert],
    added_by: Option<Uuid>,
) -> omz_core::Result<NewHost> {
    let discovered = &checked.discovered;
    let name = discovered
        .cluster
        .clone()
        .or_else(|| discovered.local().map(str::to_owned))
        .or_else(|| checked.url.host_str().map(str::to_owned))
        .unwrap_or_default();
    Ok(NewHost {
        name,
        url: checked.url.to_string(),
        cluster: discovered.cluster.clone(),
        token_id: token.id.clone(),
        token_secret: crypto::encrypt(pool, token.secret.as_bytes()).await?,
        fingerprint: checked.fingerprint.clone(),
        endpoints: endpoints(
            &discovered.nodes,
            certs,
            &checked.url,
            checked.fingerprint.as_deref(),
        ),
        nodes: discovered.names(),
        added_by,
    })
}

/// The host's token, its secret opened.
pub(crate) async fn token(pool: &PgPool, row: &HostRow) -> omz_core::Result<Token> {
    let secret = crypto::decrypt(pool, &row.token_secret).await?;
    Ok(Token {
        id: row.token_id.clone(),
        secret: String::from_utf8_lossy(&secret).into_owned(),
    })
}

/// The host's API: the enrolled address, then the cluster's other nodes.
pub(crate) async fn connect(pool: &PgPool, row: &HostRow) -> Result<Conn, ProxmoxError> {
    let token = token(pool, row).await?;
    let mut tries = vec![Pve::new(
        normalize_url(&row.url)?,
        row.fingerprint.as_deref(),
        &token,
    )?];
    for endpoint in row.endpoints.iter().filter(|e| e.url != row.url) {
        tries.push(Pve::new(
            normalize_url(&endpoint.url)?,
            endpoint.fingerprint.as_deref(),
            &token,
        )?);
    }
    Ok(Conn::new(tries))
}

/// [`connect`], reusing the connection while the record is unchanged.
pub(crate) async fn conn(
    live: &Live,
    pool: &PgPool,
    row: &HostRow,
) -> Result<Arc<Conn>, ProxmoxError> {
    if let Some(conn) = live.conn(row.id, row.updated_at) {
        return Ok(conn);
    }
    let conn = Arc::new(connect(pool, row).await?);
    live.keep_conn(row.id, row.updated_at, &conn);
    Ok(conn)
}

/// The host as the API shows it, with how its last poll went.
pub(crate) fn view(row: &HostRow, reach: Option<&(Reach, Vec<String>)>) -> Host {
    let (status, last_error, nodes) = match reach {
        Some((Reach::Ok, nodes)) => (HostStatus::Ok, None, nodes.clone()),
        Some((Reach::Unreachable { error, .. }, _)) => (
            HostStatus::Unreachable,
            Some(error.clone()),
            row.nodes.clone(),
        ),
        Some((Reach::Pending, _)) | None => (
            HostStatus::Pending,
            row.last_error.clone(),
            row.nodes.clone(),
        ),
    };
    Host {
        id: row.id,
        name: row.name.clone(),
        url: row.url.trim_end_matches('/').to_owned(),
        cluster: row.cluster.clone(),
        nodes,
        token_id: row.token_id.clone(),
        fingerprint: row.fingerprint.clone(),
        status,
        last_error,
        added_by: row.added_by,
        added_at: row.added_at,
        last_seen: row.last_seen,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;
    use url::Url;

    use super::endpoints;
    use crate::model::NodeCert;
    use crate::pve::Member;

    #[test]
    fn other_nodes_become_pinned_fallbacks() {
        let doc: Value =
            serde_json::from_str(include_str!("../fixtures/cluster_status.json")).unwrap();
        let members: Vec<Member> = serde_json::from_value(doc["data"].clone()).unwrap();
        let nodes: Vec<Member> = members.into_iter().filter(|m| m.kind == "node").collect();
        let primary = Url::parse("https://172.21.20.101:8006/").unwrap();
        let certs = [NodeCert {
            name: "pve-2".to_owned(),
            fingerprint: "0A:DE:7C:6F:27:D3:EB:D7:DA:57:62:C2:65:80:23:F1:F9:B5:65:4B:F8:C8:43:29:57:F9:01:8D:4F:0E:D8:17".to_owned(),
        }];
        let pin = Some("pinned");
        let found = endpoints(&nodes, &certs, &primary, pin);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].node, "pve-2");
        assert_eq!(found[0].url, "https://172.21.20.102:8006/");
        assert_eq!(
            found[0].fingerprint.as_deref(),
            Some("0ade7c6f27d3ebd7da5762c2658023f1f9b5654bf8c8432957f9018d4f0ed817")
        );
        assert_eq!(
            endpoints(&nodes, &[], &primary, pin),
            [],
            "no pin, no fallback"
        );
        let trusted = endpoints(&nodes, &[], &primary, None);
        assert_eq!(trusted.len(), 1);
        assert_eq!(trusted[0].fingerprint, None);
    }
}
