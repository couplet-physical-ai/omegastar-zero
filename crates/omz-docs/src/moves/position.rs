//! Sibling order keys, fractional indexing over base 62.
//! `between(a, b)` is a key that sorts strictly between `a` and `b` byte-wise,
//! so placing a page rewrites no sibling.

use omz_core::{Error, Result};

const DIGITS: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ZERO: u8 = b'0';
const TOP: u8 = b'z';
const SMALLEST_INT: &str = "A00000000000000000000000000";

fn bad(why: &str) -> Error {
    Error::BadRequest {
        code: "docs_position_invalid",
        message: format!("order key: {why}"),
    }
}

fn digit(c: u8) -> Option<usize> {
    DIGITS.iter().position(|d| *d == c)
}

fn at(i: usize) -> u8 {
    DIGITS.get(i).copied().unwrap_or(TOP)
}

fn integer_len(head: u8) -> Option<usize> {
    match head {
        b'a'..=b'z' => Some(usize::from(head - b'a') + 2),
        b'A'..=b'Z' => Some(usize::from(b'Z' - head) + 2),
        _ => None,
    }
}

fn split(key: &str) -> Result<(&str, &str)> {
    let len = key
        .bytes()
        .next()
        .and_then(integer_len)
        .ok_or_else(|| bad("invalid head"))?;
    if len > key.len() || !key.bytes().all(|b| digit(b).is_some()) {
        return Err(bad("invalid key"));
    }
    Ok(key.split_at(len))
}

/// A key `between` accepts and could have made.
pub fn is_valid(key: &str) -> bool {
    key != SMALLEST_INT && split(key).is_ok_and(|(_, f)| !f.ends_with('0'))
}

fn validated(key: Option<&str>) -> Result<Option<&str>> {
    match key {
        Some(k) if !is_valid(k) => Err(bad(&format!("invalid position `{k}`"))),
        k => Ok(k),
    }
}

/// A key after `a` (None: the first) and before `b` (None: the last).
pub fn between(a: Option<&str>, b: Option<&str>) -> Result<String> {
    match (validated(a)?, validated(b)?) {
        (Some(a), Some(b)) if a >= b => Err(bad("positions out of order")),
        (None, None) => Ok("a0".to_owned()),
        (None, Some(b)) => before(b),
        (Some(a), None) => after(a),
        (Some(a), Some(b)) => inside(a, b),
    }
}

fn before(b: &str) -> Result<String> {
    let (ib, fb) = split(b)?;
    if ib == SMALLEST_INT {
        return Ok(format!("{ib}{}", midpoint(b"", Some(fb.as_bytes()))?));
    }
    if ib.len() < b.len() {
        return Ok(ib.to_owned());
    }
    decrement(ib).ok_or_else(|| bad("cannot decrement"))
}

fn after(a: &str) -> Result<String> {
    let (ia, fa) = split(a)?;
    match increment(ia) {
        Some(i) => Ok(i),
        None => Ok(format!("{ia}{}", midpoint(fa.as_bytes(), None)?)),
    }
}

fn inside(a: &str, b: &str) -> Result<String> {
    let ((ia, fa), (ib, fb)) = (split(a)?, split(b)?);
    if ia == ib {
        return Ok(format!(
            "{ia}{}",
            midpoint(fa.as_bytes(), Some(fb.as_bytes()))?
        ));
    }
    let i = increment(ia).ok_or_else(|| bad("cannot increment"))?;
    if i.as_str() < b {
        return Ok(i);
    }
    Ok(format!("{ia}{}", midpoint(fa.as_bytes(), None)?))
}

fn midpoint(a: &[u8], b: Option<&[u8]>) -> Result<String> {
    if a.last() == Some(&ZERO) || b.and_then(<[u8]>::last) == Some(&ZERO) {
        return Err(bad("trailing zero"));
    }
    if let Some(b) = b {
        let n = common_prefix(a, b);
        if n > 0 {
            let rest = midpoint(
                a.get(n..).unwrap_or_default(),
                Some(b.get(n..).unwrap_or_default()),
            )?;
            return Ok(format!(
                "{}{rest}",
                String::from_utf8_lossy(b.get(..n).unwrap_or_default())
            ));
        }
    }
    let da = a
        .first()
        .map_or(Some(0), |c| digit(*c))
        .ok_or_else(|| bad("digit"))?;
    let db = b
        .map_or(Some(DIGITS.len()), |b| b.first().and_then(|c| digit(*c)))
        .ok_or_else(|| bad("digit"))?;
    if db > da + 1 {
        return Ok(char::from(at((da + db).div_ceil(2))).to_string());
    }
    if let Some(b) = b.filter(|b| b.len() > 1) {
        return Ok(b
            .first()
            .map_or_else(String::new, |c| char::from(*c).to_string()));
    }
    Ok(format!(
        "{}{}",
        char::from(at(da)),
        midpoint(a.get(1..).unwrap_or_default(), None)?
    ))
}

fn common_prefix(a: &[u8], b: &[u8]) -> usize {
    b.iter()
        .enumerate()
        .take_while(|(i, c)| a.get(*i).copied().unwrap_or(ZERO) == **c)
        .count()
}

fn head_digits(x: &str) -> Option<(u8, Vec<u8>)> {
    let (head, rest) = x.as_bytes().split_first()?;
    Some((*head, rest.to_vec()))
}

fn increment(x: &str) -> Option<String> {
    let (head, mut digs) = head_digits(x)?;
    if !carry_add(&mut digs) {
        return Some(format!(
            "{}{}",
            char::from(head),
            String::from_utf8_lossy(&digs)
        ));
    }
    match head {
        b'Z' => Some("a0".to_owned()),
        b'z' => None,
        _ => {
            let h = head + 1;
            if h.is_ascii_lowercase() {
                digs.push(ZERO);
            } else {
                digs.pop();
            }
            Some(format!(
                "{}{}",
                char::from(h),
                String::from_utf8_lossy(&digs)
            ))
        }
    }
}

fn carry_add(digs: &mut [u8]) -> bool {
    for d in digs.iter_mut().rev() {
        let next = digit(*d).map_or(DIGITS.len(), |v| v + 1);
        if next < DIGITS.len() {
            *d = at(next);
            return false;
        }
        *d = ZERO;
    }
    true
}

fn decrement(x: &str) -> Option<String> {
    let (head, mut digs) = head_digits(x)?;
    if !borrow_sub(&mut digs) {
        return Some(format!(
            "{}{}",
            char::from(head),
            String::from_utf8_lossy(&digs)
        ));
    }
    match head {
        b'a' => Some(format!("Z{}", char::from(TOP))),
        b'A' => None,
        _ => {
            let h = head - 1;
            if h.is_ascii_uppercase() {
                digs.push(TOP);
            } else {
                digs.pop();
            }
            Some(format!(
                "{}{}",
                char::from(h),
                String::from_utf8_lossy(&digs)
            ))
        }
    }
}

fn borrow_sub(digs: &mut [u8]) -> bool {
    for d in digs.iter_mut().rev() {
        match digit(*d) {
            Some(v) if v > 0 => {
                *d = at(v - 1);
                return false;
            }
            _ => *d = TOP,
        }
    }
    true
}

/// `n` increasing keys after `a`, and before `b` when given, for bulk inserts such as copies.
pub fn many_after(a: Option<&str>, b: Option<&str>, n: usize) -> Result<Vec<String>> {
    let mut out: Vec<String> = Vec::with_capacity(n);
    for _ in 0..n {
        let prev = out.last().map(String::as_str).or(a);
        let next = between(prev, b)?;
        out.push(next);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::{SMALLEST_INT, between, decrement, is_valid, many_after, midpoint};

    fn b(a: Option<&str>, z: Option<&str>) -> String {
        between(a, z).unwrap()
    }

    #[test]
    #[expect(clippy::cognitive_complexity, reason = "one table of known keys")]
    fn the_known_keys_of_fractional_indexing() {
        assert_eq!(b(None, None), "a0");
        assert_eq!(b(None, Some("a0")), "Zz");
        assert_eq!(b(Some("a0"), None), "a1");
        assert_eq!(b(Some("a0"), Some("a1")), "a0V");
        assert_eq!(b(Some("a1"), Some("a2")), "a1V");
        assert_eq!(b(Some("a0V"), Some("a1")), "a0l");
        assert_eq!(b(Some("Zz"), Some("a0")), "ZzV");
        assert_eq!(b(Some("Zz"), Some("a01")), "a0");
        assert_eq!(b(None, Some("a0V")), "a0");
        assert_eq!(b(None, Some("b999")), "b99");
        assert_eq!(b(Some("az"), None), "b00");
        assert_eq!(b(Some("bzz"), None), "c000");
        assert_eq!(b(Some("a0"), Some("a0V")), "a0G");
        assert_eq!(b(Some("a0"), Some("a0G")), "a08");
        assert_eq!(b(Some("b125"), Some("b129")), "b127");
        assert_eq!(b(Some("a0"), Some("a1V")), "a1");
        assert_eq!(b(Some("Zz"), Some("a01")), "a0");
        assert_eq!(b(None, Some("a0V")), "a0");
        assert_eq!(b(None, Some("Zy")), "Zx");
        assert_eq!(b(None, Some("Y00")), "Xzzz");
        assert_eq!(b(Some("Xzzz"), None), "Y00");
        assert_eq!(
            b(Some("zzzzzzzzzzzzzzzzzzzzzzzzzzz"), None),
            "zzzzzzzzzzzzzzzzzzzzzzzzzzzV"
        );
        assert_eq!(
            b(None, Some("A000000000000000000000000001")),
            "A000000000000000000000000000V"
        );
    }

    #[test]
    fn bad_and_unordered_keys_are_refused() {
        for (a, z) in [
            (Some("a0"), Some("a0")),
            (Some("a1"), Some("a0")),
            (Some("0"), None),
            (Some("a00"), None),
            (None, Some("A00000000000000000000000000")),
            (Some("a!"), None),
            (Some("b0"), None),
            (Some("a0"), Some("a00")),
        ] {
            assert!(between(a, z).is_err(), "{a:?} {z:?}");
        }
        assert!(is_valid("a0"));
        assert!(is_valid("a0V"));
        assert!(!is_valid("a0V0"));
        assert!(!is_valid(""));
    }

    #[test]
    fn many_keys_rise_and_stay_inside() {
        let keys = many_after(Some("a0"), Some("a1"), 30).unwrap();
        assert_eq!(keys.len(), 30);
        let mut all = vec!["a0".to_owned()];
        all.extend(keys);
        all.push("a1".to_owned());
        assert!(all.windows(2).all(|w| w.first() < w.get(1)));
        let open = many_after(None, None, 70).unwrap();
        assert!(open.windows(2).all(|w| w.first() < w.get(1)));
        assert_eq!(open.first().map(String::as_str), Some("a0"));
        assert_eq!(open.get(62).map(String::as_str), Some("b00"));
        assert_eq!(many_after(None, None, 0).unwrap().len(), 0);
    }

    #[test]
    fn keys_that_share_a_prefix_or_a_first_digit_split_after_it() {
        assert_eq!(b(Some("a011"), Some("a012")), "a011V");
        assert_eq!(b(Some("a05"), Some("a061")), "a06");
    }

    #[test]
    fn the_inner_steps_refuse_what_between_never_hands_them() {
        assert!(midpoint(b"10", None).is_err());
        assert!(midpoint(b"", Some(b"10")).is_err());
        assert_eq!(decrement(SMALLEST_INT), None);
    }
}
