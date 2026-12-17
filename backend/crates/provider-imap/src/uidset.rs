// SPDX-License-Identifier: AGPL-3.0-only
//! UID sets (`1:4,7,9:*`, RFC 9051 §9 `sequence-set`) kept as ranges. A server can announce
//! `VANISHED (EARLIER) 1:4294967295`; the set is never expanded, only intersected with UIDs the caller knows.

use std::num::NonZeroU32;

use crate::error::{ImapError, Result};

/// Most ranges one parsed set may hold (a hostile server cannot make the worker allocate without limit).
const MAX_RANGES: usize = 100_000;

/// Inclusive UID ranges, sorted and merged.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct UidSet {
    ranges: Vec<(u32, u32)>,
}

impl UidSet {
    /// Parses a server-sent set. `*` means the largest UID (`u32::MAX` here: the set is only used for
    /// membership). UID 0 is invalid.
    pub(crate) fn parse(text: &str) -> Result<Self> {
        let mut ranges = Vec::new();
        for part in text.split(',') {
            if ranges.len() >= MAX_RANGES {
                return Err(ImapError::ResponseTooLarge);
            }
            let (a, b) = match part.split_once(':') {
                Some((a, b)) => (num(a)?, num(b)?),
                None => {
                    let n = num(part)?;
                    (n, n)
                }
            };
            ranges.push((a.min(b), a.max(b)));
        }
        Ok(Self::normalized(ranges))
    }

    fn normalized(mut ranges: Vec<(u32, u32)>) -> Self {
        ranges.sort_unstable();
        let mut out: Vec<(u32, u32)> = Vec::with_capacity(ranges.len());
        for (a, b) in ranges {
            match out.last_mut() {
                Some(last) if a <= last.1.saturating_add(1) => last.1 = last.1.max(b),
                _ => out.push((a, b)),
            }
        }
        Self { ranges: out }
    }

    /// The set of `uids` (any order, duplicates allowed).
    pub(crate) fn from_uids<I: IntoIterator<Item = NonZeroU32>>(uids: I) -> Self {
        Self::normalized(uids.into_iter().map(|u| (u.get(), u.get())).collect())
    }

    /// Adds every UID of `other`.
    pub(crate) fn extend(&mut self, other: &Self) {
        let mut all = std::mem::take(&mut self.ranges);
        all.extend_from_slice(&other.ranges);
        *self = Self::normalized(all);
    }

    pub(crate) fn contains(&self, uid: NonZeroU32) -> bool {
        let u = uid.get();
        let i = self.ranges.partition_point(|r| r.1 < u);
        self.ranges.get(i).is_some_and(|r| r.0 <= u)
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.ranges.is_empty()
    }

    /// The compressed text form in chunks of at most `max_ranges` ranges each (servers bound the
    /// command length; a few hundred ranges stay far below every known limit).
    pub(crate) fn chunks(&self, max_ranges: usize) -> Vec<String> {
        self.ranges
            .chunks(max_ranges.max(1))
            .map(|c| {
                c.iter()
                    .map(|(a, b)| {
                        if a == b {
                            a.to_string()
                        } else {
                            format!("{a}:{b}")
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(",")
            })
            .collect()
    }

    /// Number of UIDs in the set.
    pub(crate) fn len(&self) -> u64 {
        self.ranges
            .iter()
            .map(|(a, b)| u64::from(*b) - u64::from(*a) + 1)
            .sum()
    }

    /// The `limit` highest UIDs, ascending (the set is walked from the top, never fully expanded).
    pub(crate) fn highest(&self, limit: usize) -> Vec<NonZeroU32> {
        let mut out = Vec::with_capacity(limit.min(4096));
        'outer: for (a, b) in self.ranges.iter().rev() {
            let mut u = *b;
            loop {
                if out.len() >= limit {
                    break 'outer;
                }
                if let Some(n) = NonZeroU32::new(u) {
                    out.push(n);
                }
                if u == *a {
                    break;
                }
                u -= 1;
            }
        }
        out.reverse();
        out
    }

    /// The UIDs strictly below `uid`.
    pub(crate) fn below(&self, uid: NonZeroU32) -> Self {
        let u = uid.get();
        let ranges = self
            .ranges
            .iter()
            .filter(|r| r.0 < u)
            .map(|&(a, b)| (a, b.min(u - 1)))
            .collect();
        Self { ranges }
    }

    /// Number of ranges.
    pub(crate) fn range_count(&self) -> usize {
        self.ranges.len()
    }
}

fn num(s: &str) -> Result<u32> {
    if s == "*" {
        return Ok(u32::MAX);
    }
    if s.is_empty() || s.len() > 10 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ImapError::Protocol);
    }
    match s.parse::<u32>() {
        Ok(0) | Err(_) => Err(ImapError::Protocol),
        Ok(n) => Ok(n),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nz(n: u32) -> NonZeroU32 {
        NonZeroU32::new(n).unwrap()
    }

    #[test]
    fn parse_and_contains() {
        let s = UidSet::parse("41,43:116,9:7,*").unwrap();
        assert!(s.contains(nz(41)) && s.contains(nz(43)) && s.contains(nz(116)));
        assert!(s.contains(nz(8)) && s.contains(nz(u32::MAX)));
        assert!(!s.contains(nz(42)) && !s.contains(nz(117)) && !s.contains(nz(1)));
        for bad in ["", "0", "1:0", "a", "1,,2", "1:2:3", "99999999999"] {
            assert!(UidSet::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn huge_range_is_never_expanded() {
        let s = UidSet::parse("1:4294967295").unwrap();
        assert_eq!(s.range_count(), 1);
        assert!(s.contains(nz(123_456_789)));
    }

    #[test]
    fn compress_and_chunk() {
        let s = UidSet::from_uids([5, 1, 2, 3, 9, 7, 2].map(nz));
        assert_eq!(s.chunks(10), ["1:3,5,7,9"]);
        assert_eq!(s.chunks(2), ["1:3,5", "7,9"]);
        let mut t = UidSet::from_uids([4].map(nz));
        t.extend(&s);
        assert_eq!(t.chunks(10), ["1:5,7,9"]);
        assert!(UidSet::default().is_empty());
    }

    #[test]
    fn len_and_highest() {
        let s = UidSet::parse("1:4294967295").unwrap();
        assert_eq!(s.len(), 4_294_967_295);
        assert_eq!(s.highest(2), [nz(4_294_967_294), nz(4_294_967_295)]);
        let s = UidSet::from_uids([9, 1, 2, 3, 7].map(nz));
        assert_eq!(s.len(), 5);
        assert_eq!(s.highest(3), [nz(3), nz(7), nz(9)]);
        assert_eq!(s.highest(10), [1, 2, 3, 7, 9].map(nz));
        assert!(s.highest(0).is_empty());
    }

    #[test]
    fn below_keeps_only_smaller_uids() {
        let s = UidSet::parse("1:3,5,7:9").unwrap();
        assert_eq!(s.below(nz(8)).chunks(10), ["1:3,5,7"]);
        assert_eq!(s.below(nz(5)).chunks(10), ["1:3"]);
        assert_eq!(s.below(nz(6)).len(), 4);
        assert!(s.below(nz(1)).is_empty());
        assert_eq!(s.below(nz(4_294_967_295)), s);
    }
}
