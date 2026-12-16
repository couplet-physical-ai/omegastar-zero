//! Longest increasing subsequence: the anchors a minimal edit keeps in place.

/// The longest subsequence of `pairs` (sorted by .0) whose .1 is strictly increasing.
pub(crate) fn longest_increasing(pairs: &[(usize, usize)]) -> Vec<(usize, usize)> {
    let mut tails: Vec<usize> = Vec::new();
    let mut prev: Vec<Option<usize>> = vec![None; pairs.len()];
    for (k, &(_, j)) in pairs.iter().enumerate() {
        let pos = tails.partition_point(|&t| pairs[t].1 < j);
        prev[k] = pos.checked_sub(1).map(|p| tails[p]);
        if pos == tails.len() {
            tails.push(k);
        } else {
            tails[pos] = k;
        }
    }
    let mut out = Vec::with_capacity(tails.len());
    let mut cur = tails.last().copied();
    while let Some(k) = cur {
        out.push(pairs[k]);
        cur = prev[k];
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
        assert_eq!(longest_increasing(&[]), [] as [(usize, usize); 0]);
    }
}
