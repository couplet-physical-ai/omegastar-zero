//! The URL and address policy (`omz_docmodel::netpolicy`) applied to strings, `url::Url` and resolved socket
//! addresses. Every fetch hop goes through [`check`] and [`public_addr`].

use std::net::SocketAddr;

use omz_docmodel::netpolicy::{self as rules, Scheme, UrlParts};
use url::Url;

/// A URL the policy accepts: lower-case scheme and host, port 80 or 443, no userinfo, no fragment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SafeUrl {
    pub url: Url,
    pub host: String,
    pub port: u16,
    /// `scheme://host[:port]/path?query` exactly as checked
    pub key: String,
}

impl SafeUrl {
    /// The host without a leading `www.`.
    pub fn domain(&self) -> &str {
        self.host.strip_prefix("www.").unwrap_or(&self.host)
    }
}

/// The URL when the policy accepts it, surrounding whitespace ignored, scheme and host case-folded.
/// Hosts at or under a `blocked` name are refused.
pub fn check(raw: &str, blocked: &[&str]) -> Option<SafeUrl> {
    let lowered = lower_head(raw.trim());
    let blocked: Vec<&[u8]> = blocked.iter().map(|name| name.as_bytes()).collect();
    let parts = rules::check_url(lowered.as_bytes(), &blocked)?;
    build(&lowered, &parts)
}

/// `raw` resolved against `base`, then checked; `//host/x` takes https.
pub fn resolve(raw: &str, base: &Url, blocked: &[&str]) -> Option<SafeUrl> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > rules::MAX_URL {
        return None;
    }
    let joined = match raw.strip_prefix("//") {
        Some(rest) => Url::parse(&format!("https://{rest}")),
        None => base.join(raw),
    };
    check(joined.ok()?.as_str(), blocked)
}

/// True only for an answer a fetch may connect to (an IPv6 zone id is always link-local).
pub fn public_addr(addr: &SocketAddr) -> bool {
    match addr {
        SocketAddr::V4(v4) => rules::is_public_v4(u32::from(*v4.ip())),
        SocketAddr::V6(v6) => v6.scope_id() == 0 && rules::is_public_v6(u128::from(*v6.ip())),
    }
}

// The policy wants a lower-case scheme and host; the path and query keep their case.
fn lower_head(s: &str) -> String {
    let start = s.find("://").map_or(0, |i| i + 3);
    let end = s
        .get(start..)
        .and_then(|tail| tail.find(['/', '?', '#']))
        .map_or(s.len(), |i| start + i);
    let (head, tail) = s.split_at_checked(end).unwrap_or((s, ""));
    let mut out = head.to_ascii_lowercase();
    out.push_str(tail);
    out
}

fn build(s: &str, parts: &UrlParts) -> Option<SafeUrl> {
    let host = s.get(parts.host_start..parts.host_end)?;
    let rest = s.get(parts.rest_start..parts.rest_end)?;
    let scheme = if parts.scheme == Scheme::Https {
        "https"
    } else {
        "http"
    };
    let port = if parts.port == parts.scheme.default_port() {
        String::new()
    } else {
        format!(":{}", parts.port)
    };
    let slash = if rest.starts_with('/') { "" } else { "/" };
    let key = format!("{scheme}://{host}{port}{slash}{rest}");
    let url = Url::parse(&key).ok()?;
    let same = url.host_str() == Some(host) && url.port_or_known_default() == Some(parts.port);
    same.then(|| SafeUrl {
        url,
        host: host.to_owned(),
        port: parts.port,
        key,
    })
}

#[cfg(test)]
mod tests {
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV6};

    use url::Url;

    use omz_docmodel::netpolicy::{Scheme, UrlParts};

    use super::{build, check, public_addr, resolve};

    #[test]
    fn url_policy_table() {
        let ok = [
            (
                "https://Example.COM/A?b=C#frag",
                "https://example.com/A?b=C",
            ),
            ("  http://www.example.org  ", "http://www.example.org/"),
            ("https://example.com:443/x", "https://example.com/x"),
            ("http://example.com:443/x", "http://example.com:443/x"),
        ];
        for (raw, key) in ok {
            assert_eq!(
                check(raw, &[]).map(|safe| safe.key),
                Some(key.to_owned()),
                "{raw}"
            );
        }
        let refused = [
            "ftp://example.com/",
            "https://127.0.0.1/",
            "https://[::1]/",
            "https://localhost/",
            "https://printer.local/",
            "https://intranet.internal/",
            "https://example.com:8080/",
            "https://user:pw@example.com/",
            "https://exa mple.com/",
            "javascript:alert(1)",
            "https://example/",
            "https://0x7f.0.0.1/",
            "https://2130706433/",
            "https://work.example.com/",
            "https://docs.work.example.com/x",
        ];
        for raw in refused {
            assert_eq!(check(raw, &["work.example.com"]), None, "{raw}");
        }
        assert!(check("https://notwork.example.com/", &["work.example.com"]).is_some());
        assert_eq!(
            check("HTTP://AB.IO/Path", &[]).map(|safe| safe.key),
            Some("http://ab.io/Path".to_owned())
        );
        assert_eq!(
            check("HTTP://A.IO/Path", &[]).map(|safe| safe.key),
            Some("http://a.io/Path".to_owned())
        );
        let long = format!("https://example.com/{}", "a".repeat(2100));
        assert_eq!(check(&long, &[]), None);
        assert_eq!(
            check("https://www.example.com/", &[]).map(|safe| safe.domain().to_owned()),
            Some("example.com".to_owned())
        );
        assert_eq!(
            check("https://example.com/", &[]).map(|safe| safe.domain().to_owned()),
            Some("example.com".to_owned())
        );
    }

    #[test]
    fn redirects_resolve_against_the_page() {
        let base = Url::parse("https://example.com/a/b").unwrap();
        let key = |raw| resolve(raw, &base, &["work.example.com"]).map(|safe| safe.key);
        assert_eq!(key("c"), Some("https://example.com/a/c".to_owned()));
        assert_eq!(key("/root"), Some("https://example.com/root".to_owned()));
        assert_eq!(
            key("//other.example.org/x"),
            Some("https://other.example.org/x".to_owned())
        );
        assert_eq!(key("http://127.0.0.1/"), None);
        assert_eq!(key("https://work.example.com/"), None);
        assert_eq!(key("   "), None);
        let edge = format!("https://example.com/{}", "a".repeat(2048 - 20));
        assert_eq!(edge.len(), 2048);
        assert_eq!(key(&edge), Some(edge.clone()));
        assert_eq!(key(&format!("/{}", "a".repeat(2100))), None);
    }

    #[test]
    fn address_policy_blocks_every_special_range() {
        let v4 = |a, b, c, d| SocketAddr::from((Ipv4Addr::new(a, b, c, d), 443));
        for blocked in [
            v4(127, 0, 0, 1),
            v4(10, 1, 2, 3),
            v4(172, 16, 0, 1),
            v4(192, 168, 1, 1),
            v4(169, 254, 169, 254),
            v4(100, 64, 0, 1),
            v4(0, 0, 0, 0),
            v4(224, 0, 0, 1),
            v4(255, 255, 255, 255),
        ] {
            assert!(!public_addr(&blocked), "{blocked}");
        }
        assert!(public_addr(&v4(93, 184, 216, 34)));
        let v6 = |ip: &str, scope| {
            SocketAddr::V6(SocketAddrV6::new(
                ip.parse::<Ipv6Addr>().unwrap(),
                443,
                0,
                scope,
            ))
        };
        for blocked in [
            "::1",
            "fe80::1",
            "fc00::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "64:ff9b::a00:1",
        ] {
            assert!(!public_addr(&v6(blocked, 0)), "{blocked}");
        }
        assert!(public_addr(&v6("2606:4700::1111", 0)));
        assert!(
            !public_addr(&v6("2606:4700::1111", 3)),
            "a zone id is link-local"
        );
    }

    #[test]
    fn the_parser_must_see_the_checked_origin() {
        let parts = |s: &str, host: &str| {
            let host_start = s.find(host).unwrap();
            UrlParts {
                scheme: Scheme::Https,
                host_start,
                host_end: host_start + host.len(),
                last_dot: host_start + host.rfind('.').unwrap(),
                port: 443,
                rest_start: host_start + host.len(),
                rest_end: s.len(),
            }
        };
        let ok = "https://example.com/x";
        assert_eq!(
            build(ok, &parts(ok, "example.com")).map(|safe| safe.key),
            Some(ok.to_owned())
        );
        let upper = "https://EXAMPLE.com/x";
        assert_eq!(build(upper, &parts(upper, "EXAMPLE.com")), None);
        let userinfo = "https://u@example.com/x";
        assert_eq!(build(userinfo, &parts(userinfo, "u@example.com")), None);
        let wrong_port = UrlParts {
            port: 80,
            ..parts(ok, "example.com")
        };
        assert_eq!(
            build(ok, &wrong_port).map(|safe| safe.key),
            Some("https://example.com:80/x".to_owned())
        );
    }
}
