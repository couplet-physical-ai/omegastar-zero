//! Moving a profile from the server's address to its domain once the domain has a trusted certificate
//! (`contract/profile.md`).

use std::net::IpAddr;
use std::time::Duration;

use crate::{Profile, pinned_client};

/// The response header that names the server's domain URL once its certificate is active.
pub const PUBLIC_URL_HEADER: &str = "x-omz-public-url";
const CHECK_TIMEOUT: Duration = Duration::from_secs(10);

/// The host of an `https://` URL, without brackets around an IPv6 address.
fn host_of(url: &str) -> Option<&str> {
    let rest = url.strip_prefix("https://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    match authority.strip_prefix('[') {
        Some(v6) => v6.split(']').next(),
        None => authority.split(':').next(),
    }
}

fn is_dns_name(host: &str) -> bool {
    host.contains('.')
        && host.parse::<IpAddr>().is_err()
        && host.split('.').all(|label| {
            !label.is_empty() && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        })
}

/// The URL to move `profile` to when the server says `public_url`.
/// Only an address URL moves, and only to an `https://` URL with a DNS name; `None` otherwise.
pub fn switch_target(profile: &Profile, public_url: &str) -> Option<String> {
    host_of(&profile.url)?.parse::<IpAddr>().ok()?;
    let target = public_url.trim().trim_end_matches('/');
    host_of(target)
        .filter(|host| is_dns_name(host))
        .map(|_| target.to_owned())
}

/// The profile for the server's domain, without a pinned certificate.
/// It is given when the server named the domain in [`PUBLIC_URL_HEADER`],
/// and answers there with a certificate the platform trusts.
/// `None` when there is nothing to move, or the domain does not verify yet.
#[cfg_attr(test, mutants::skip)] // needs a certificate the platform trusts; the live test covers it
pub async fn domain_switch(profile: &Profile, public_url: &str) -> Option<Profile> {
    let target = switch_target(profile, public_url)?;
    let client = pinned_client(None).ok()?;
    let answer = client
        .get(format!("{target}/healthz"))
        .timeout(CHECK_TIMEOUT)
        .send()
        .await
        .ok()?;
    answer.status().is_success().then(|| Profile {
        url: target,
        fingerprint: None,
        ..profile.clone()
    })
}

#[cfg(test)]
mod tests {
    use super::{domain_switch, host_of, switch_target};
    use crate::Profile;

    fn at(url: &str) -> Profile {
        Profile {
            url: url.to_owned(),
            fingerprint: Some("ab".repeat(32)),
            ..Profile::default()
        }
    }

    #[test]
    fn hosts_come_out_of_https_urls_only() {
        assert_eq!(host_of("https://203.0.113.7:7443"), Some("203.0.113.7"));
        assert_eq!(host_of("https://[2001:db8::1]:7443/x"), Some("2001:db8::1"));
        assert_eq!(
            host_of("https://work.example.com/"),
            Some("work.example.com")
        );
        assert_eq!(host_of("http://work.example.com"), None);
    }

    #[test]
    fn only_address_profiles_move_and_only_to_a_dns_name() {
        let target = switch_target(
            &at("https://203.0.113.7:7443"),
            " https://work.example.com/ ",
        );
        assert_eq!(target.as_deref(), Some("https://work.example.com"));
        let v6 = switch_target(
            &at("https://[2001:db8::1]:7443"),
            "https://work.example.com",
        );
        assert_eq!(v6.as_deref(), Some("https://work.example.com"));
        for (from, to) in [
            ("https://old.example.com", "https://work.example.com"),
            ("https://203.0.113.7:7443", "http://work.example.com"),
            ("https://203.0.113.7:7443", "https://198.51.100.1"),
            ("https://203.0.113.7:7443", "https://localhost"),
            ("https://203.0.113.7:7443", "https://bad..example.com"),
            ("https://203.0.113.7:7443", "https://a_b.example.com"),
            ("https://203.0.113.7:7443", ""),
        ] {
            assert_eq!(switch_target(&at(from), to), None, "{from} -> {to}");
        }
    }

    #[tokio::test]
    async fn a_domain_that_does_not_verify_leaves_the_profile_alone() {
        let profile = at("https://203.0.113.7:7443");
        assert_eq!(
            domain_switch(&profile, "https://w2.example.invalid").await,
            None
        );
        assert_eq!(domain_switch(&profile, "https://198.51.100.1").await, None);
    }
}
