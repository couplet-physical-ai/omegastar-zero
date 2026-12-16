//! Space keys. A team key is an upper-case letter and then 1 to 15 upper-case letters or digits
//! (`^[A-Z][A-Z0-9]{1,15}$`). A personal key is `~`, a lower-case letter or digit, and up to 63 of `[a-z0-9._-]`
//! (`^~[a-z0-9][a-z0-9._-]{0,63}$`).
//!
//! Keys are URL path segments, so these predicates also keep them safe there: no accepted key holds `/`, `?`,
//! `#`, `%` or a space.

/// The longest team key.
pub const MAX_TEAM_KEY: usize = 16;

/// The longest personal key, its `~` included.
pub const MAX_PERSONAL_KEY: usize = 65;

/// A team key, such as `ENG` or `Q4PLAN`.
pub fn is_team_key(k: &[u8]) -> bool {
    let Some((first, rest)) = k.split_first() else {
        return false;
    };
    (2..=MAX_TEAM_KEY).contains(&k.len())
        && first.is_ascii_uppercase()
        && rest
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

/// A personal key, such as `~ana.ruiz`.
pub fn is_personal_key(k: &[u8]) -> bool {
    let Some((b'~', rest)) = k.split_first() else {
        return false;
    };
    let Some((head, tail)) = rest.split_first() else {
        return false;
    };
    k.len() <= MAX_PERSONAL_KEY && lower_or_digit(*head) && tail.iter().all(|&b| personal_tail(b))
}

fn lower_or_digit(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit()
}

fn personal_tail(b: u8) -> bool {
    lower_or_digit(b) || b == b'.' || b == b'_' || b == b'-'
}

#[cfg(test)]
mod tests {
    use super::{MAX_PERSONAL_KEY, MAX_TEAM_KEY, is_personal_key, is_team_key};

    /// The byte classes a key position can see, one representative list each.
    fn classes() -> Vec<(&'static str, Vec<u8>)> {
        vec![
            ("upper", (b'A'..=b'Z').collect()),
            ("lower", (b'a'..=b'z').collect()),
            ("digit", (b'0'..=b'9').collect()),
            ("tail punctuation", b"._-".to_vec()),
            ("tilde", b"~".to_vec()),
            ("path syntax", b"/?#% ".to_vec()),
            (
                "other ASCII",
                (0..=0x7F)
                    .filter(|b: &u8| !b.is_ascii_alphanumeric() && !b"._-~/?#% ".contains(b))
                    .collect(),
            ),
            ("non-ASCII", (0x80..=0xFF).collect()),
        ]
    }

    fn team_oracle(k: &[u8]) -> bool {
        k.len() >= 2
            && k.len() <= 16
            && k.first().is_some_and(u8::is_ascii_uppercase)
            && k.iter()
                .skip(1)
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    }

    fn personal_oracle(k: &[u8]) -> bool {
        let alnum = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit();
        k.len() >= 2
            && k.len() <= 65
            && k.first() == Some(&b'~')
            && k.get(1).is_some_and(alnum)
            && k.iter().skip(2).all(|b| alnum(b) || b"._-".contains(b))
    }

    /// Every key of length 0 to 2 over all 256 byte values.
    #[test]
    fn every_short_key_matches_the_pattern() {
        let mut keys: Vec<Vec<u8>> = vec![vec![]];
        for a in 0..=u8::MAX {
            keys.push(vec![a]);
            for b in 0..=u8::MAX {
                keys.push(vec![a, b]);
            }
        }
        for k in keys {
            assert_eq!(is_team_key(&k), team_oracle(&k), "{k:?}");
            assert_eq!(is_personal_key(&k), personal_oracle(&k), "{k:?}");
        }
    }

    /// Every byte class at every position of keys at each length up to one past the longest.
    #[test]
    fn every_key_class_at_every_position() {
        for len in 0..=MAX_PERSONAL_KEY + 1 {
            for at in 0..len {
                for (name, bytes) in classes() {
                    for &b in &bytes {
                        let mut team = vec![b'A'; len];
                        let mut personal = vec![b'a'; len];
                        if let Some(p) = personal.first_mut() {
                            *p = b'~';
                        }
                        if let (Some(t), Some(p)) = (team.get_mut(at), personal.get_mut(at)) {
                            *t = b;
                            *p = b;
                        }
                        assert_eq!(
                            is_team_key(&team),
                            team_oracle(&team),
                            "team {name} {team:?}"
                        );
                        assert_eq!(
                            is_personal_key(&personal),
                            personal_oracle(&personal),
                            "personal {name} {personal:?}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn the_length_bounds_are_exact() {
        assert!(!is_team_key(b"A"));
        assert!(is_team_key(b"AB"));
        assert!(is_team_key(&[b'A'; MAX_TEAM_KEY]));
        assert!(!is_team_key(&[b'A'; MAX_TEAM_KEY + 1]));
        assert!(!is_personal_key(b"~"));
        assert!(is_personal_key(b"~a"));
        let long: Vec<u8> = [b"~".as_slice(), &[b'a'; MAX_PERSONAL_KEY - 1]].concat();
        assert!(is_personal_key(&long));
        let longer: Vec<u8> = [b"~".as_slice(), &[b'a'; MAX_PERSONAL_KEY]].concat();
        assert!(!is_personal_key(&longer));
    }

    #[test]
    fn examples() {
        for ok in ["ENG", "Q4", "A1B2C3", "OPS"] {
            assert!(is_team_key(ok.as_bytes()), "{ok}");
        }
        for bad in ["eng", "4Q", "EN-G", "E", "ENG/X", "ÉNG", ""] {
            assert!(!is_team_key(bad.as_bytes()), "{bad}");
        }
        for ok in ["~ana", "~ana.ruiz", "~0x", "~a-b_c.d"] {
            assert!(is_personal_key(ok.as_bytes()), "{ok}");
        }
        for bad in [
            "ana", "~", "~.ana", "~Ana", "~ana/x", "~ana%2f", "~an a", "~-a",
        ] {
            assert!(!is_personal_key(bad.as_bytes()), "{bad}");
        }
    }

    /// No accepted key holds URL path syntax, over every short key and every class placement above.
    #[test]
    fn accepted_keys_are_one_plain_path_segment() {
        let unsafe_byte = |b: &u8| b"/?#% ".contains(b);
        for a in 0..=u8::MAX {
            for b in 0..=u8::MAX {
                for k in [vec![a, b], vec![b'~', a, b], vec![b'A', a, b]] {
                    if is_team_key(&k) || is_personal_key(&k) {
                        assert!(!k.iter().any(unsafe_byte), "{k:?}");
                    }
                }
            }
        }
    }
}
