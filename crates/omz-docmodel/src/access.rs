//! Page access rules: which callers carry principals, the level lattice, which ACL governs a page,
//! and the effective level once the admin overrides apply.
//!
//! A restriction replaces inheritance: the nearest page on the path with its own ACL governs, else the space's.
//! Every rule is total over a small domain (`u8` levels, a caller kind, a few flags), so the tests enumerate
//! every input.

/// No access.
pub const NONE: u8 = 0;
/// Read the page.
pub const VIEW: u8 = 1;
/// Read and comment.
pub const COMMENT: u8 = 2;
/// Read, comment and edit.
pub const EDIT: u8 = 3;
/// Everything, the page's ACL included.
pub const ADMIN: u8 = 4;

/// A stored grant level is one of view, comment, edit, admin.
pub fn is_level(l: u8) -> bool {
    (VIEW..=ADMIN).contains(&l)
}

/// How the caller reached the server, as far as page access cares.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Via {
    /// No credential at all.
    Anonymous,
    /// The first-run setup token, which belongs to nobody.
    Setup,
    /// A signed-in person: a session cookie or the person's own bearer token.
    Person,
    /// An API key. It always has an owner and acts as that owner, within its scopes.
    ApiKey,
}

/// Whether the caller carries its person's principals: everyone, person, department, team, group and role.
/// Anonymous and setup callers carry none, so only the public share links reach them.
pub fn carries_principals(via: Via) -> bool {
    match via {
        Via::Person | Via::ApiKey => true,
        Via::Anonymous | Via::Setup => false,
    }
}

/// The caller's level in one ACL: the highest level among the grants that match its principals.
/// No matching grant is [`NONE`].
pub fn max_level(levels: &[u8]) -> u8 {
    levels.iter().copied().max().unwrap_or(NONE)
}

/// The ACL governing a page. `owns` holds the own-ACL flag of the page, then of each ancestor up to the root.
/// The answer is the index of the first page with its own ACL, or `None` for the space's ACL.
pub fn governing(owns: &[bool]) -> Option<usize> {
    owns.iter().position(|&own| own)
}

/// What raises a caller above its ACL level.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Override {
    /// Nothing: the ACL level stands.
    None,
    /// An admin of the page's space.
    SpaceAdmin,
    /// A server admin, signed in as a person.
    SuperAdmin,
}

/// The effective level: the level in the governing ACL, raised to [`ADMIN`] by an override.
/// A level above [`ADMIN`] is read as [`ADMIN`], so the answer is always a level or [`NONE`].
pub fn effective(acl_level: u8, by: Override) -> u8 {
    match by {
        Override::SpaceAdmin | Override::SuperAdmin => ADMIN,
        Override::None => acl_level.min(ADMIN),
    }
}

/// `level` permits an action that needs `needed`, a real level. [`NONE`] permits nothing.
pub fn allows(level: u8, needed: u8) -> bool {
    is_level(needed) && level >= needed
}

#[cfg(test)]
mod tests {
    use super::{
        ADMIN, COMMENT, EDIT, NONE, Override, VIEW, Via, allows, carries_principals, effective,
        governing, is_level, max_level,
    };

    const VIAS: [Via; 4] = [Via::Anonymous, Via::Setup, Via::Person, Via::ApiKey];
    const OVERRIDES: [Override; 3] = [Override::None, Override::SpaceAdmin, Override::SuperAdmin];

    #[test]
    fn the_levels_are_a_chain_from_view_to_admin() {
        assert_eq!([NONE, VIEW, COMMENT, EDIT, ADMIN], [0, 1, 2, 3, 4]);
        for l in 0..=u8::MAX {
            assert_eq!(is_level(l), (1..=4).contains(&l), "{l}");
        }
    }

    #[test]
    fn only_people_and_their_keys_carry_principals() {
        for via in VIAS {
            let expected = via == Via::Person || via == Via::ApiKey;
            assert_eq!(carries_principals(via), expected, "{via:?}");
        }
    }

    /// Every list of up to three levels drawn from `0..=5`: the answer bounds each grant and is one of them.
    #[test]
    fn the_acl_level_is_the_highest_matching_grant() {
        assert_eq!(max_level(&[]), NONE);
        let mut lists: Vec<Vec<u8>> = vec![vec![]];
        for a in 0..=5 {
            lists.push(vec![a]);
            for b in 0..=5 {
                lists.push(vec![a, b]);
                for c in 0..=5 {
                    lists.push(vec![a, b, c]);
                }
            }
        }
        for l in lists {
            let m = max_level(&l);
            assert!(l.iter().all(|&v| v <= m), "{l:?} -> {m}");
            assert!(l.is_empty() || l.contains(&m), "{l:?} -> {m}");
        }
        assert_eq!(max_level(&[u8::MAX, 0]), u8::MAX);
    }

    /// Every path of up to ten pages: the nearest page with its own ACL governs, and `None` means none has one.
    #[test]
    fn the_nearest_restriction_governs() {
        for len in 0..=10_u32 {
            for bits in 0..(1_u32 << len) {
                let owns: Vec<bool> = (0..len).map(|i| bits & (1 << i) != 0).collect();
                match governing(&owns) {
                    Some(i) => {
                        assert_eq!(owns.get(i), Some(&true), "{owns:?}");
                        assert!(owns.iter().take(i).all(|&o| !o), "{owns:?} -> {i}");
                    }
                    None => assert!(owns.iter().all(|&o| !o), "{owns:?}"),
                }
            }
        }
    }

    /// Every level byte with every override: overrides only raise, and the answer never exceeds admin.
    #[test]
    fn overrides_only_raise_to_admin() {
        for acl in 0..=u8::MAX {
            for by in OVERRIDES {
                let e = effective(acl, by);
                assert!(e <= ADMIN, "{acl} {by:?}");
                if acl <= ADMIN {
                    assert!(e >= acl, "{acl} {by:?}");
                }
                match by {
                    Override::None => assert_eq!(e, acl.min(ADMIN), "{acl}"),
                    Override::SpaceAdmin | Override::SuperAdmin => {
                        assert_eq!(e, ADMIN, "{acl} {by:?}");
                    }
                }
            }
        }
    }

    /// Every level pair: a level allows exactly the real levels at or below it.
    #[test]
    fn a_level_allows_every_lesser_level_and_none_allows_nothing() {
        for level in 0..=u8::MAX {
            for needed in 0..=u8::MAX {
                let ok = allows(level, needed);
                assert_eq!(
                    ok,
                    (1..=4).contains(&needed) && level >= needed,
                    "{level} {needed}"
                );
                if ok {
                    for lesser in VIEW..=needed {
                        assert!(allows(level, lesser), "{level} {needed} {lesser}");
                    }
                }
            }
            assert!(!allows(level, NONE), "{level}");
            assert!(!allows(NONE, level), "{level}");
        }
    }

    #[test]
    fn the_named_levels_allow_what_their_names_say() {
        assert!(allows(VIEW, VIEW) && !allows(VIEW, COMMENT));
        assert!(allows(COMMENT, VIEW) && allows(COMMENT, COMMENT) && !allows(COMMENT, EDIT));
        assert!(allows(EDIT, COMMENT) && allows(EDIT, EDIT) && !allows(EDIT, ADMIN));
        assert!(allows(ADMIN, EDIT) && allows(ADMIN, ADMIN));
        assert!(allows(effective(NONE, Override::SpaceAdmin), ADMIN));
        assert!(!allows(effective(NONE, Override::None), VIEW));
    }
}
