//! Release versions, `MAJOR.MINOR.PATCH` with an optional pre-release, ordered the way semantic versioning orders them.

use std::cmp::Ordering;
use std::fmt;
use std::str::FromStr;

use crate::UpdateError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    /// The dot-separated identifiers after `-`; empty for a release.
    pub pre: Vec<String>,
}

impl Version {
    /// Whether `self` is a release, not a pre-release.
    pub fn is_release(&self) -> bool {
        self.pre.is_empty()
    }
}

fn number(part: Option<&str>) -> Option<u64> {
    part.filter(|text| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|text| text.parse().ok())
}

fn identifiers(text: &str) -> Option<Vec<String>> {
    let valid =
        |id: &str| !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    text.split('.')
        .map(|id| valid(id).then(|| id.to_owned()))
        .collect()
}

impl FromStr for Version {
    type Err = UpdateError;

    /// `1.2.3`, `v1.2.3`, `1.2.3-rc.1`; build metadata after `+` is dropped.
    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let invalid = || UpdateError::Version {
            text: text.to_owned(),
        };
        let bare = text.trim();
        let bare = bare.strip_prefix('v').unwrap_or(bare);
        let bare = bare.split_once('+').map_or(bare, |(version, _)| version);
        let (core, pre) = match bare.split_once('-') {
            Some((core, pre)) => (core, identifiers(pre).ok_or_else(invalid)?),
            None => (bare, Vec::new()),
        };
        let mut parts = core.split('.');
        let (Some(major), Some(minor), Some(patch), None) = (
            number(parts.next()),
            number(parts.next()),
            number(parts.next()),
            parts.next(),
        ) else {
            return Err(invalid());
        };
        Ok(Self {
            major,
            minor,
            patch,
            pre,
        })
    }
}

fn compare_identifier(a: &str, b: &str) -> Ordering {
    match (a.parse::<u64>(), b.parse::<u64>()) {
        (Ok(a), Ok(b)) => a.cmp(&b),
        (Ok(_), Err(_)) => Ordering::Less,
        (Err(_), Ok(_)) => Ordering::Greater,
        (Err(_), Err(_)) => a.cmp(b),
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> Ordering {
        let core =
            (self.major, self.minor, self.patch).cmp(&(other.major, other.minor, other.patch));
        if core != Ordering::Equal {
            return core;
        }
        match (self.pre.is_empty(), other.pre.is_empty()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Greater,
            (false, true) => Ordering::Less,
            (false, false) => self
                .pre
                .iter()
                .zip(&other.pre)
                .map(|(a, b)| compare_identifier(a, b))
                .find(|order| *order != Ordering::Equal)
                .unwrap_or_else(|| self.pre.len().cmp(&other.pre.len())),
        }
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.pre.is_empty() {
            write!(f, "-{}", self.pre.join("."))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::cmp::Ordering;

    use super::Version;

    fn v(text: &str) -> Version {
        text.parse().unwrap()
    }

    #[test]
    fn versions_parse_with_or_without_the_v_and_drop_build_metadata() {
        assert_eq!(
            v("v0.2.4"),
            Version {
                major: 0,
                minor: 2,
                patch: 4,
                pre: vec![]
            }
        );
        assert_eq!(v("1.10.0-rc.1+abc").pre, ["rc", "1"]);
        assert_eq!(v(" 2.0.0 ").to_string(), "2.0.0");
        assert_eq!(v("0.2.4-test").to_string(), "0.2.4-test");
        assert!(v("0.2.4").is_release());
        assert!(!v("0.2.4-test").is_release());
        for bad in [
            "",
            "1",
            "1.2",
            "1.2.3.4",
            "1.x.3",
            "1.2.3-",
            "1.2.3-a..b",
            "-1.2.3",
            "1.2.+3",
        ] {
            assert!(bad.parse::<Version>().is_err(), "{bad:?}");
        }
    }

    #[test]
    fn versions_order_as_semver_does() {
        let ordered = [
            "0.2.3",
            "0.2.4-alpha",
            "0.2.4-alpha.1",
            "0.2.4-alpha.beta",
            "0.2.4-beta.2",
            "0.2.4-beta.11",
            "0.2.4-rc.1",
            "0.2.4",
            "0.2.10",
            "0.10.0",
            "1.0.0",
        ];
        for pair in ordered.windows(2) {
            let [a, b] = pair else { continue };
            assert!(v(a) < v(b), "{a} < {b}");
            assert!(v(b) > v(a), "{b} > {a}");
        }
        assert_eq!(v("1.2.3"), v("v1.2.3+build"));
        assert_eq!(v("1.2.3").cmp(&v("1.2.3")), Ordering::Equal);
    }
}
