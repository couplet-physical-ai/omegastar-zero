//! Table spans in docs rooms: a new element that sets `colspan`/`rowspan` to anything but a whole number in range
//! is refused (the editor and docs-model share the bounds). An overwrite has no key: it inherits its origin's.

use std::collections::{BTreeMap, HashMap};

use super::Refusal;
use super::wire::{Id, Kind, Parent, SpanKey, SpanValue, Struct};

/// Elements that are span values: (client, first clock) → (end clock, key).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct Spans(BTreeMap<Id, (u32, SpanKey)>);

impl Spans {
    fn get(&self, (client, clock): Id) -> Option<SpanKey> {
        let (&(c, _), &(end, key)) = self.0.range(..=(client, clock)).next_back()?;
        (c == client && clock < end).then_some(key)
    }

    pub(super) fn extend(&mut self, more: Spans) {
        self.0.extend(more.0);
    }
}

/// Records the span values among the new structs (`containers[i]` set) into `add`; `strict` refuses a bad value.
#[expect(
    clippy::fn_params_excessive_bools,
    reason = "ported verbatim from Folio; the flags mirror the y-protocol bits"
)]
pub(super) fn scan(
    base: &Spans,
    add: &mut Spans,
    structs: &[Struct],
    containers: &[Option<u8>],
    strict: bool,
) -> Result<(), Refusal> {
    let keys = Keys::new(base, add, structs, containers).resolve()?;
    for (s, key) in structs.iter().zip(keys) {
        let (Some(key), Kind::Item { value, .. }) = (key, s.kind) else {
            continue;
        };
        if strict {
            judge(key, value)?;
        }
        add.0.insert((s.client, s.clock), (s.end(), key));
    }
    Ok(())
}

// Whole numbers from 1 to the key's bound, or deleted content; anything else is refused.
#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "every other variant is handled the same way on purpose"
)]
fn judge(key: SpanKey, value: SpanValue) -> Result<(), Refusal> {
    match value {
        SpanValue::Gone => Ok(()),
        SpanValue::Whole(lo, hi) if lo >= 1 && hi <= key.max() => Ok(()),
        _ => Err(Refusal::TableTooLarge(key.name())),
    }
}

#[expect(
    clippy::option_option,
    clippy::struct_field_names,
    reason = "outer None = not looked up, inner None = absent; ported verbatim from Folio"
)]
struct Keys<'a> {
    base: &'a Spans,
    add: &'a Spans,
    structs: &'a [Struct],
    fresh: Vec<bool>,
    by_client: HashMap<u64, (usize, usize)>,
    /// `None` until resolved; then the struct's span key, if any
    keys: Vec<Option<Option<SpanKey>>>,
}

impl<'a> Keys<'a> {
    fn new(
        base: &'a Spans,
        add: &'a Spans,
        structs: &'a [Struct],
        containers: &[Option<u8>],
    ) -> Self {
        let mut by_client: HashMap<u64, (usize, usize)> = HashMap::new();
        for (i, s) in structs.iter().enumerate() {
            by_client.entry(s.client).or_insert((i, i)).1 = i + 1;
        }
        let fresh = containers.iter().map(Option::is_some).collect();
        Keys {
            base,
            add,
            structs,
            fresh,
            by_client,
            keys: vec![None; structs.len()],
        }
    }

    // References were checked acyclic by `resolve`; the stack bound only guards that promise.
    #[expect(
        clippy::indexing_slicing,
        reason = "bounds checked just before, ported verbatim from Folio"
    )]
    fn resolve(mut self) -> Result<Vec<Option<SpanKey>>, Refusal> {
        for start in 0..self.structs.len() {
            let mut stack = vec![start];
            while let Some(&i) = stack.last() {
                if stack.len() > self.structs.len() {
                    return Err(Refusal::Malformed("reference cycle"));
                }
                match self.step(i) {
                    Ok(key) => {
                        self.keys[i] = Some(key);
                        stack.pop();
                    }
                    Err(j) => stack.push(j),
                }
            }
        }
        Ok(self.keys.into_iter().map(Option::flatten).collect())
    }

    // The key of new struct `i` (its own, else its origin's, else its right origin's), or the struct it waits on.
    #[expect(
        clippy::indexing_slicing,
        reason = "bounds checked just before, ported verbatim from Folio"
    )]
    fn step(&self, i: usize) -> Result<Option<SpanKey>, usize> {
        if let Some(known) = self.keys[i] {
            return Ok(known);
        }
        let Kind::Item {
            parent,
            origin,
            right,
            key,
            ..
        } = self.structs[i].kind
        else {
            return Ok(None);
        };
        if !self.fresh[i] || parent != Parent::Inherited {
            return Ok(key.filter(|_| self.fresh[i]));
        }
        let from_origin = origin.map(|id| self.key_at(id)).transpose()?.flatten();
        let from_right = right.map(|id| self.key_at(id)).transpose()?.flatten();
        Ok(from_origin.or(from_right))
    }

    #[expect(
        clippy::indexing_slicing,
        reason = "bounds checked just before, ported verbatim from Folio"
    )]
    fn key_at(&self, id: Id) -> Result<Option<SpanKey>, usize> {
        match self.find(id) {
            Some(j) => self.keys[j].ok_or(j),
            None => Ok(self.base.get(id).or_else(|| self.add.get(id))),
        }
    }

    // The new struct of this update that holds `id`.
    #[expect(
        clippy::indexing_slicing,
        reason = "bounds checked just before, ported verbatim from Folio"
    )]
    fn find(&self, (client, clock): Id) -> Option<usize> {
        let (from, to) = *self.by_client.get(&client)?;
        let run = &self.structs[from..to];
        let i = run.partition_point(|s| s.clock <= clock).checked_sub(1)?;
        (clock < run[i].end() && self.fresh[from + i]).then_some(from + i)
    }
}
