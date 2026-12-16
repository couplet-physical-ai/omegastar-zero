//! Longest increasing subsequence: the anchors a minimal edit keeps in place.

/// The longest subsequence of `pairs` (sorted by .0) whose .1 is strictly increasing.
pub(crate) fn longest_increasing(pairs: &[(usize, usize)]) -> Vec<(usize, usize)> {
    let mut tails: Vec<usize> = Vec::new();
    let mut prev: Vec<Option<usize>> = Vec::with_capacity(pairs.len());
    for (k, &(_, j)) in pairs.iter().enumerate() {
        let pos = tails.partition_point(|&t| pairs.get(t).is_some_and(|p| p.1 < j));
        prev.push(pos.checked_sub(1).and_then(|p| tails.get(p)).copied());
        match tails.get_mut(pos) {
            Some(t) => *t = k,
            None => tails.push(k),
        }
    }
    let mut out = Vec::with_capacity(tails.len());
    let mut cur = tails.last().copied();
    while let Some(k) = cur {
        out.extend(pairs.get(k));
        cur = prev.get(k).copied().flatten();
    }
    out.reverse();
    out
}

#[cfg(test)]
mod tests {
    use super::longest_increasing;

    #[test]
    fn lis_keeps_order() {
        assert_eq!(
            longest_increasing(&[(0, 2), (1, 0), (2, 1), (3, 3)]),
            vec![(1, 0), (2, 1), (3, 3)]
        );
        assert_eq!(longest_increasing(&[]), Vec::<(usize, usize)>::new());
    }
}
