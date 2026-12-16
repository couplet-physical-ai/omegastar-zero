//! The link preview fetch policy: which URLs a link preview or the image proxy may fetch, and which resolved
//! addresses a fetch may connect to. Every redirect hop checks both.
//!
//! Each rule is a plain predicate over bytes or an address.
//! So the tests can sweep the address space and the URL grammar around every boundary.

/// The longest URL the policy accepts.
pub const MAX_URL: usize = 2048;

/// The longest host name (RFC 1035).
pub const MAX_HOST: usize = 253;

/// The longest label of a host name.
pub const MAX_LABEL: usize = 63;

// ---- IP addresses -------------------------------------------------------------------------------------

/// Blocked IPv4 networks as `(network, mask)`.
const V4_BLOCKED: [(u32, u32); 15] = [
    (0x0000_0000, 0xFF00_0000), // 0/8, this network
    (0x0A00_0000, 0xFF00_0000), // 10/8
    (0x6440_0000, 0xFFC0_0000), // 100.64/10, CGNAT and Tailscale
    (0x7F00_0000, 0xFF00_0000), // 127/8, loopback
    (0xA9FE_0000, 0xFFFF_0000), // 169.254/16, link-local and cloud metadata
    (0xAC10_0000, 0xFFF0_0000), // 172.16/12
    (0xC000_0000, 0xFFFF_FF00), // 192.0.0/24, IETF protocol assignments
    (0xC000_0200, 0xFFFF_FF00), // 192.0.2/24, documentation
    (0xC058_6300, 0xFFFF_FF00), // 192.88.99/24, 6to4 relay
    (0xC0A8_0000, 0xFFFF_0000), // 192.168/16
    (0xC612_0000, 0xFFFE_0000), // 198.18/15, benchmarking
    (0xC633_6400, 0xFFFF_FF00), // 198.51.100/24, documentation
    (0xCB00_7100, 0xFFFF_FF00), // 203.0.113/24, documentation
    (0xE000_0000, 0xF000_0000), // 224/4, multicast
    (0xF000_0000, 0xF000_0000), // 240/4, reserved
];

/// `2000::/3`, the only global unicast block.
const V6_GLOBAL: (u128, u128) = (0x2000 << 112, 0xE000 << 112);

/// Blocks inside `2000::/3` that hold no ordinary host, as `(network, mask)`.
const V6_SPECIAL: [(u128, u128); 5] = [
    (0x2001_0000 << 96, 0xFFFF_FE00 << 96), // 2001::/23, IETF, Teredo among it
    (0x2001_0DB8 << 96, 0xFFFF_FFFF << 96), // 2001:db8::/32, documentation
    (0x2002_0000 << 96, 0xFFFF_0000 << 96), // 2002::/16, 6to4
    (0x3FFE_0000 << 96, 0xFFFF_0000 << 96), // 3ffe::/16, the returned 6bone
    (0x3FFF_0000 << 96, 0xFFFF_F000 << 96), // 3fff::/20, documentation
];

/// True only for an IPv4 address a fetch may connect to. `a` is the address as a big-endian `u32`.
pub fn is_public_v4(a: u32) -> bool {
    !V4_BLOCKED.iter().any(|&(net, mask)| a & mask == net)
}

/// True only for an IPv6 address a fetch may connect to. `a` is the address as a big-endian `u128`.
/// Everything outside `2000::/3` is refused: loopback, unspecified, IPv4-mapped, NAT64, ULA, link-local,
/// multicast and the unassigned blocks.
pub fn is_public_v6(a: u128) -> bool {
    let (net, mask) = V6_GLOBAL;
    a & mask == net && !V6_SPECIAL.iter().any(|&(net, mask)| a & mask == net)
}

// ---- URL bytes ----------------------------------------------------------------------------------------

/// Printable ASCII except `\`: no control byte, space, DEL or non-ASCII byte.
fn url_byte(b: u8) -> bool {
    (0x21..=0x7E).contains(&b) && b != b'\\'
}

/// A lower-case letter or a digit.
fn alnum(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit()
}

/// A byte a host name may hold: a lower-case letter, a digit, `-`, `_` or `.`.
/// So never `@`, `:`, `[` or `]`.
fn host_byte(b: u8) -> bool {
    alnum(b) || b == b'-' || b == b'_' || b == b'.'
}

/// `/`, `?` or `#`: where the authority ends.
fn delim(b: u8) -> bool {
    b == b'/' || b == b'?' || b == b'#'
}

/// The index of the first byte of `s` that `stop` accepts, else the length of `s`.
fn first(s: &[u8], stop: impl Fn(u8) -> bool) -> usize {
    s.iter().position(|&b| stop(b)).unwrap_or(s.len())
}

// ---- scheme and port ----------------------------------------------------------------------------------

/// The scheme of an accepted URL.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scheme {
    /// `http://`
    Http,
    /// `https://`
    Https,
}

impl Scheme {
    /// The port a URL of this scheme reaches when it names none.
    pub fn default_port(self) -> u16 {
        match self {
            Scheme::Http => 80,
            Scheme::Https => 443,
        }
    }
}

/// The scheme `s` starts with and where its host starts.
fn scheme(s: &[u8]) -> Option<(Scheme, usize)> {
    if s.starts_with(b"https://") {
        Some((Scheme::Https, 8))
    } else if s.starts_with(b"http://") {
        Some((Scheme::Http, 7))
    } else {
        None
    }
}

/// The authority after the host: nothing (the scheme's port), `:80` or `:443`.
fn port(after_host: &[u8], scheme: Scheme) -> Option<u16> {
    match after_host {
        b"" => Some(scheme.default_port()),
        b":80" => Some(80),
        b":443" => Some(443),
        _ => None,
    }
}

// ---- host name ----------------------------------------------------------------------------------------

/// The host as a dotted name of two labels or more: host bytes only, every label 1 to [`MAX_LABEL`] bytes
/// with a letter or digit at both ends. Answers the index of the last dot.
fn labels(host: &[u8]) -> Option<usize> {
    if host.len() > MAX_HOST || !host.iter().all(|&b| host_byte(b)) {
        return None;
    }
    for label in host.split(|&b| b == b'.') {
        let (Some(&head), Some(&tail)) = (label.first(), label.last()) else {
            return None;
        };
        if label.len() > MAX_LABEL || !alnum(head) || !alnum(tail) {
            return None;
        }
    }
    host.iter().rposition(|&b| b == b'.')
}

/// A label a URL parser reads as a number (WHATWG "ends in a number"): digits, or `0x` and hex digits.
fn numeric(label: &[u8]) -> bool {
    let hex = |b: &u8| b.is_ascii_digit() || (b'a'..=b'f').contains(b);
    (!label.is_empty() && label.iter().all(u8::is_ascii_digit))
        || label.strip_prefix(b"0x").is_some_and(|h| h.iter().all(hex))
}

/// The host is `name` or ends with `.name`.
fn under(host: &[u8], name: &[u8]) -> bool {
    host == name || host.strip_suffix(name).is_some_and(|p| p.ends_with(b"."))
}

/// `localhost` and the local-network suffixes (RFC 6761, 6762, ICANN's `.internal`), private-use suffixes,
/// `.arpa` (which holds `home.arpa`, RFC 8375) and the reserved top-level names (RFC 2606, 7686).
const BLOCKED_NAMES: [&[u8]; 14] = [
    b"localhost",
    b"local",
    b"localdomain",
    b"internal",
    b"intranet",
    b"private",
    b"corp",
    b"home",
    b"lan",
    b"arpa",
    b"test",
    b"example",
    b"invalid",
    b"onion",
];

/// The host when it is a name a preview may fetch: answers its last dot.
fn named_host(host: &[u8], blocked: &[&[u8]]) -> Option<usize> {
    let dot = labels(host)?;
    let last = host.get(dot + 1..)?;
    let refused = numeric(last)
        || BLOCKED_NAMES
            .iter()
            .chain(blocked)
            .any(|name| under(host, name));
    (!refused).then_some(dot)
}

// ---- the URL ------------------------------------------------------------------------------------------

/// An accepted URL's parts as byte offsets: the host is `host_start..host_end`, the path and query
/// `rest_start..rest_end`. The fragment is left out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UrlParts {
    /// The URL's scheme.
    pub scheme: Scheme,
    /// Where the host starts.
    pub host_start: usize,
    /// Where the host ends.
    pub host_end: usize,
    /// The host's last dot, so its last label is `last_dot + 1..host_end`.
    pub last_dot: usize,
    /// 80 or 443.
    pub port: u16,
    /// Where the path and query start.
    pub rest_start: usize,
    /// Where the path and query end: the first `#`, else the end.
    pub rest_end: usize,
}

/// The URL policy. It accepts http and https on port 80 or 443, and at most [`MAX_URL`] bytes of ASCII.
/// Control bytes, spaces and `\` are refused, and so is userinfo. The host must be a lower-case dotted name, never an IP
/// literal, and under no blocked name.
///
/// `blocked` adds names the deployment refuses too, such as the server's own domain: fetched from the server,
/// they would reach its private services. A name blocks itself and every host under it.
pub fn check_url(s: &[u8], blocked: &[&[u8]]) -> Option<UrlParts> {
    if s.len() > MAX_URL || !s.iter().all(|&b| url_byte(b)) {
        return None;
    }
    let (scheme, host_start) = scheme(s)?;
    let rest_start = host_start + first(s.get(host_start..)?, delim);
    let authority = s.get(host_start..rest_start)?;
    if authority.contains(&b'@') {
        return None;
    }
    let host_end = host_start + first(authority, |b| b == b':');
    let port = port(s.get(host_end..rest_start)?, scheme)?;
    let last_dot = host_start + named_host(s.get(host_start..host_end)?, blocked)?;
    let rest_end = rest_start + first(s.get(rest_start..)?, |b| b == b'#');
    Some(UrlParts {
        scheme,
        host_start,
        host_end,
        last_dot,
        port,
        rest_start,
        rest_end,
    })
}

#[cfg(test)]
mod tests {
    use std::net::{Ipv4Addr, Ipv6Addr};
    use std::sync::LazyLock;

    use proptest::collection;
    use proptest::prelude::*;
    use regex::Regex;

    use super::{
        MAX_HOST, MAX_LABEL, MAX_URL, Scheme, UrlParts, check_url, is_public_v4, is_public_v6,
    };

    fn v4(a: &str) -> u32 {
        u32::from(a.parse::<Ipv4Addr>().unwrap())
    }

    fn v6(a: &str) -> u128 {
        u128::from(a.parse::<Ipv6Addr>().unwrap())
    }

    /// Every blocked IPv4 range as a plain address interval, first and last address.
    const V4_RANGES: [(&str, &str); 15] = [
        ("0.0.0.0", "0.255.255.255"),
        ("10.0.0.0", "10.255.255.255"),
        ("100.64.0.0", "100.127.255.255"),
        ("127.0.0.0", "127.255.255.255"),
        ("169.254.0.0", "169.254.255.255"),
        ("172.16.0.0", "172.31.255.255"),
        ("192.0.0.0", "192.0.0.255"),
        ("192.0.2.0", "192.0.2.255"),
        ("192.88.99.0", "192.88.99.255"),
        ("192.168.0.0", "192.168.255.255"),
        ("198.18.0.0", "198.19.255.255"),
        ("198.51.100.0", "198.51.100.255"),
        ("203.0.113.0", "203.0.113.255"),
        ("224.0.0.0", "239.255.255.255"),
        ("240.0.0.0", "255.255.255.255"),
    ];

    /// The IPv6 ranges a fetch may reach, as plain address intervals: `2000::/3` minus the special blocks.
    const V6_PUBLIC: [(&str, &str); 5] = [
        ("2000::", "2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff"),
        ("2001:200::", "2001:db7:ffff:ffff:ffff:ffff:ffff:ffff"),
        ("2001:db9::", "2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff"),
        ("2003::", "3ffd:ffff:ffff:ffff:ffff:ffff:ffff:ffff"),
        ("3fff:1000::", "3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"),
    ];

    fn v4_oracle(a: u32) -> bool {
        !V4_RANGES
            .iter()
            .any(|&(lo, hi)| (v4(lo)..=v4(hi)).contains(&a))
    }

    /// Every /24 network, each probed at a low byte that varies with the network. No blocked range is finer
    /// than a /24, so this covers every block and every gap between blocks.
    #[test]
    fn every_ipv4_network_matches_the_blocked_intervals() {
        let ranges: Vec<(u32, u32)> = V4_RANGES.iter().map(|&(lo, hi)| (v4(lo), v4(hi))).collect();
        for net in 0..(1_u32 << 24) {
            let a = (net << 8) | ((net ^ (net >> 8)) & 0xFF);
            let public = !ranges.iter().any(|&(lo, hi)| lo <= a && a <= hi);
            assert_eq!(is_public_v4(a), public, "{}", Ipv4Addr::from(a));
        }
    }

    /// The first and last address of every blocked range are refused, and their neighbours follow the oracle.
    #[test]
    fn every_ipv4_range_edge_is_exact() {
        for (lo, hi) in V4_RANGES {
            let (lo, hi) = (v4(lo), v4(hi));
            assert!(!is_public_v4(lo) && !is_public_v4(hi), "{lo:#x} {hi:#x}");
            for a in [lo.wrapping_sub(1), hi.wrapping_add(1)] {
                assert_eq!(is_public_v4(a), v4_oracle(a), "{}", Ipv4Addr::from(a));
            }
        }
    }

    /// Every top 16 bits, crossed with the second 16 bits at each block edge and three host halves.
    /// No special block is finer than a /32.
    #[test]
    fn every_ipv6_prefix_matches_the_public_intervals() {
        let second: [u128; 12] = [
            0, 1, 0x01FF, 0x0200, 0x0DB7, 0x0DB8, 0x0DB9, 0x0FFF, 0x1000, 0x7FFF, 0xFFFE, 0xFFFF,
        ];
        let low: [u128; 3] = [0, 1, u128::MAX >> 32];
        let public: Vec<(u128, u128)> =
            V6_PUBLIC.iter().map(|&(lo, hi)| (v6(lo), v6(hi))).collect();
        for top in 0..=0xFFFF_u128 {
            for s in second {
                for l in low {
                    let a = (top << 112) | (s << 96) | l;
                    let expected = public.iter().any(|&(lo, hi)| lo <= a && a <= hi);
                    assert_eq!(is_public_v6(a), expected, "{}", Ipv6Addr::from(a));
                }
            }
        }
    }

    #[test]
    fn named_ipv4_addresses() {
        let refused = [
            "0.0.0.0",
            "0.1.2.3",
            "10.0.0.1",
            "10.255.255.255",
            "100.64.0.1",
            "100.127.255.255",
            "127.0.0.1",
            "127.255.255.254",
            "169.254.169.254",
            "169.254.170.2",
            "172.16.0.1",
            "172.31.255.255",
            "192.0.0.9",
            "192.0.2.1",
            "192.88.99.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.19.255.255",
            "198.51.100.7",
            "203.0.113.5",
            "224.0.0.1",
            "239.255.255.250",
            "240.0.0.1",
            "255.255.255.255",
        ];
        let public = [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.216.34",
            "100.63.255.255",
            "100.128.0.0",
            "172.15.255.255",
            "172.32.0.0",
            "192.0.1.1",
            "192.88.98.1",
            "192.169.0.1",
            "198.17.255.255",
            "198.20.0.0",
            "203.0.114.1",
            "223.255.255.255",
        ];
        for a in refused {
            assert!(!is_public_v4(v4(a)), "{a} must be refused");
        }
        for a in public {
            assert!(is_public_v4(v4(a)), "{a} is public");
        }
    }

    #[test]
    fn named_ipv6_addresses() {
        let refused = [
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:8.8.8.8",
            "::127.0.0.1",
            "64:ff9b::808:808",
            "64:ff9b:1::1",
            "100::1",
            "2001::1",
            "2001:0:4136:e378:8000:63bf:3fff:fdd2",
            "2001:db8::1",
            "2002:c000:204::1",
            "2002:808:808::1",
            "fc00::1",
            "fd00:ec2::254",
            "fd00:ec2::23",
            "fe80::1",
            "fec0::1",
            "ff02::1",
            "3fff::1",
            "3ffe::1",
            "4000::1",
            "1000::1",
        ];
        let public = [
            "2606:4700:4700::1111",
            "2001:4860:4860::8888",
            "2a00:1450:4001::1",
            "2001:200::1",
            "2400:cb00::1",
        ];
        for a in refused {
            assert!(!is_public_v6(v6(a)), "{a} must be refused");
        }
        for a in public {
            assert!(is_public_v6(v6(a)), "{a} is public");
        }
    }

    // ---- URLs -----------------------------------------------------------------------------------------

    /// A deployment's own domain, refused through the `blocked` argument.
    const OWN: &[&[u8]] = &[b"intra.example.org"];

    const REFUSED: &[&str] = &[
        "",
        "   ",
        "ftp://example.com/",
        "javascript:alert(1)",
        "data:image/png;base64,AAAA",
        "file:///etc/passwd",
        "//example.com/x",
        "example.com",
        "http://",
        "http:///path",
        "http://127.0.0.1/",
        "HTTP://127.0.0.1/",
        "HTTPS://EXAMPLE.COM/",
        "http://127.1/",
        "http://0x7f.0.0.1/",
        "http://0x7f000001/",
        "http://2130706433/",
        "http://017700000001/",
        "http://1.2.3.4.5/",
        "http://www.0x1f/",
        "http://a.0x/",
        "http://[::1]/",
        "http://[::ffff:127.0.0.1]/",
        "http://[fd00:ec2::254]/",
        "http://169.254.169.254/latest/meta-data/",
        "http://user@example.com/",
        "http://user:pass@example.com/",
        "http://example.com@evil.com/",
        "http://evil.com:80@example.com/",
        "http://example.com:8080/",
        "https://example.com:8443/",
        "http://example.com:0/",
        "http://example.com:/",
        "http://example.com:080/",
        "http://example.com:80:80/",
        "http://localhost/",
        "http://LOCALHOST:80/",
        "http://foo.localhost/",
        "http://printer.local/",
        "http://db.internal/",
        "http://x.localdomain/",
        "http://wiki.intranet/",
        "http://a.private/",
        "http://hr.corp/",
        "http://nas.home/",
        "http://router.lan/",
        "http://x.home.arpa/",
        "http://1.0.0.127.in-addr.arpa/",
        "http://site.test/",
        "http://www.example/",
        "https://unresolved.invalid/cfref/1",
        "http://abcdefgh.onion/",
        "https://intra.example.org/",
        "https://wiki.intra.example.org/page",
        "http://example.com./",
        "http://.example.com/",
        "http://exa..mple.com/",
        "http://-bad.example.com/",
        "http://bad-.example.com/",
        "http://example.com_/",
        "http://a%62.com/",
        "http://a!b.com/",
        "http://a[b.com/",
        "http://Example.com/",
        "http://exa~mple.com/",
        "http://single/",
        "http://bücher.de/",
        "http://例え.jp/",
        "http://exa mple.com/",
        "http://example.com/a b",
        "http://example.com\\@evil.com/",
        "http://example.com/a\\b",
        "http://example.com/\u{1}",
        "http://example.com/\u{7f}",
    ];

    #[test]
    fn refused_urls() {
        assert!(REFUSED.len() >= 40);
        for raw in REFUSED {
            assert_eq!(
                check_url(raw.as_bytes(), OWN),
                None,
                "{raw:?} must be refused"
            );
        }
    }

    /// The URL, then its host, port and path with query.
    const ACCEPTED: &[(&str, &str, u16, &str)] = &[
        ("https://example.com", "example.com", 443, ""),
        (
            "https://www.example.com/Path?Q=1#frag",
            "www.example.com",
            443,
            "/Path?Q=1",
        ),
        ("https://example.com#frag", "example.com", 443, ""),
        ("http://example.com/x", "example.com", 80, "/x"),
        ("http://example.com:80/x", "example.com", 80, "/x"),
        ("https://example.com:443/x", "example.com", 443, "/x"),
        ("http://example.com:443/x", "example.com", 443, "/x"),
        ("https://xn--bcher-kva.de/", "xn--bcher-kva.de", 443, "/"),
        (
            "https://medium.com/@user/post",
            "medium.com",
            443,
            "/@user/post",
        ),
        ("https://a_b.example.org/", "a_b.example.org", 443, "/"),
        (
            "https://www.example.net/about",
            "www.example.net",
            443,
            "/about",
        ),
        ("https://example.com?x=1", "example.com", 443, "?x=1"),
        ("https://1.2.3.example.com/", "1.2.3.example.com", 443, "/"),
        ("https://0x7f.example.net/", "0x7f.example.net", 443, "/"),
        ("https://123.com/", "123.com", 443, "/"),
        ("https://shop.latest/", "shop.latest", 443, "/"),
        (
            "https://example.org/intra.example.org",
            "example.org",
            443,
            "/intra.example.org",
        ),
        ("https://a.b/~x/%20?y#z#w", "a.b", 443, "/~x/%20?y"),
    ];

    #[test]
    fn accepted_urls() {
        for &(raw, host, port, rest) in ACCEPTED {
            let s = raw.as_bytes();
            let p = check_url(s, OWN).unwrap_or_else(|| panic!("{raw:?} must pass"));
            assert_eq!(&s[p.host_start..p.host_end], host.as_bytes(), "{raw:?}");
            assert_eq!(&s[p.rest_start..p.rest_end], rest.as_bytes(), "{raw:?}");
            assert_eq!(p.port, port, "{raw:?}");
            let scheme = if raw.starts_with("https") {
                Scheme::Https
            } else {
                Scheme::Http
            };
            assert_eq!(p.scheme, scheme, "{raw:?}");
            assert_lemmas(s, &p);
        }
        assert_eq!(Scheme::Http.default_port(), 80);
        assert_eq!(Scheme::Https.default_port(), 443);
    }

    #[test]
    fn the_deployment_names_block_only_themselves_and_below() {
        let url = b"https://wiki.intra.example.org/";
        assert!(check_url(url, &[]).is_some());
        assert!(check_url(url, OWN).is_none());
        assert!(check_url(b"https://xintra.example.org/", OWN).is_some());
    }

    #[test]
    fn the_length_bounds_are_exact() {
        let url = |n: usize| format!("https://example.com/{}", "a".repeat(n - 20));
        assert_eq!(url(MAX_URL).len(), MAX_URL);
        assert!(check_url(url(MAX_URL).as_bytes(), &[]).is_some());
        assert!(check_url(url(MAX_URL + 1).as_bytes(), &[]).is_none());

        let label = |n: usize| format!("https://{}.com/", "a".repeat(n));
        assert!(check_url(label(MAX_LABEL).as_bytes(), &[]).is_some());
        assert!(check_url(label(MAX_LABEL + 1).as_bytes(), &[]).is_none());
        let last = format!("https://a.{}/", "b".repeat(MAX_LABEL + 1));
        assert!(check_url(last.as_bytes(), &[]).is_none());

        let host = |n: usize| {
            let mut h = String::new();
            while h.len() + 64 < n {
                h.push_str(&"a".repeat(63));
                h.push('.');
            }
            h.push_str(&"b".repeat(n - h.len()));
            format!("https://{h}/")
        };
        assert!(check_url(host(MAX_HOST).as_bytes(), &[]).is_some());
        assert!(check_url(host(MAX_HOST + 1).as_bytes(), &[]).is_none());
    }

    /// What an accepted URL never is, checked on its parts.
    fn assert_lemmas(s: &[u8], p: &UrlParts) {
        let prefix: &[u8] = match p.scheme {
            Scheme::Https => b"https://",
            Scheme::Http => b"http://",
        };
        assert_eq!(&s[..p.host_start], prefix);
        assert!(s.len() <= MAX_URL);
        assert!(s.iter().all(|&b| (0x21..=0x7E).contains(&b) && b != b'\\'));
        assert!(
            !s[p.host_start..p.rest_start].contains(&b'@'),
            "no userinfo"
        );
        assert!(p.port == 80 || p.port == 443);
        assert_host_lemmas(s, p);
        assert!(p.rest_start == s.len() || b"/?#".contains(&s[p.rest_start]));
        assert!(!s[p.rest_start..p.rest_end].contains(&b'#'));
        assert!(p.rest_end == s.len() || s[p.rest_end] == b'#');
    }

    /// The host is a name: no literal syntax, no IPv4 literal in any form, two labels or more.
    fn assert_host_lemmas(s: &[u8], p: &UrlParts) {
        let host = &s[p.host_start..p.host_end];
        assert!(
            host.iter().all(|b| !b"[]:@".contains(b)),
            "no literal syntax"
        );
        assert!(
            !host.iter().all(|&b| b.is_ascii_digit() || b == b'.'),
            "no dotted IPv4"
        );
        assert!(p.host_start < p.last_dot && p.last_dot + 1 < p.host_end);
        assert_eq!(s[p.last_dot], b'.');
        let last = &s[p.last_dot + 1..p.host_end];
        assert!(!last.contains(&b'.'));
        let hex = |b: &u8| b.is_ascii_digit() || (b'a'..=b'f').contains(b);
        let number = last.iter().all(u8::is_ascii_digit)
            || last.strip_prefix(b"0x").is_some_and(|h| h.iter().all(hex));
        assert!(!number, "the last label is no number");
    }

    /// A dotted name of two labels or more, each 1 to 63 bytes with a letter or digit at both ends.
    static NAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^([a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?$")
            .unwrap()
    });

    /// A label a URL parser reads as a number.
    static NUMBER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^([0-9]+|0x[0-9a-f]*)$").unwrap());

    /// The host grammar as regular expressions, the independent statement of the name rules.
    fn host_oracle(host: &str) -> bool {
        let last = host.rsplit('.').next().unwrap_or("");
        NAME.is_match(host) && host.len() <= MAX_HOST && !NUMBER.is_match(last)
    }

    /// Every host up to five bytes over the bytes that matter to the name rules.
    /// Each one is tried behind both schemes and every port form.
    #[test]
    fn every_short_host_matches_the_name_grammar() {
        let alphabet = ["a", "x", "0", "-", "_", ".", "@", ":", "%", "A"];
        let mut hosts = vec![String::new()];
        let mut level = vec![String::new()];
        for _ in 0..5 {
            level = level
                .iter()
                .flat_map(|h| alphabet.iter().map(move |c| format!("{h}{c}")))
                .collect();
            hosts.extend(level.iter().cloned());
        }
        assert_eq!(hosts.len(), 111_111);
        for host in &hosts {
            for (url, port) in [
                (format!("http://{host}/"), 80),
                (format!("https://{host}"), 443),
                (format!("https://{host}:80?q"), 80),
            ] {
                let got = check_url(url.as_bytes(), &[]);
                assert_eq!(got.is_some(), host_oracle(host), "{url}");
                if let Some(p) = got {
                    assert_eq!(p.port, port, "{url}");
                    assert_lemmas(url.as_bytes(), &p);
                }
            }
        }
    }

    fn url_strategy() -> impl Strategy<Value = String> {
        let scheme = prop_oneof![
            Just("http://"),
            Just("https://"),
            Just("HTTP://"),
            Just("ftp://"),
            Just("")
        ];
        let piece = prop_oneof![
            Just("a"),
            Just("x"),
            Just("0"),
            Just("9"),
            Just("-"),
            Just("_"),
            Just("."),
            Just("@"),
            Just(":"),
            Just(":80"),
            Just(":443"),
            Just("["),
            Just("]"),
            Just("/"),
            Just("?"),
            Just("#"),
            Just("%"),
            Just("\\"),
            Just(" "),
            Just("com"),
            Just("local"),
            Just("0x"),
            Just("é"),
        ];
        (scheme, collection::vec(piece, 0..16)).prop_map(|(s, p)| format!("{s}{}", p.concat()))
    }

    proptest! {
        #[test]
        fn every_accepted_url_keeps_the_lemmas(url in url_strategy()) {
            if let Some(p) = check_url(url.as_bytes(), &[]) {
                assert_lemmas(url.as_bytes(), &p);
                let host = url.get(p.host_start..p.host_end).unwrap();
                assert!(host_oracle(host), "{url}");
            }
        }
    }
}
