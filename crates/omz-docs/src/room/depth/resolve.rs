//! The container depth of each new struct of an update, from its explicit parent, else its origin, else its right
//! origin (yrs's own rule), looked up in the document or, resolved first, in the same update. No recursion.

use std::collections::HashMap;

use super::wire::{Id, Kind, Parent, Struct};
use super::{COLLECTED, Refusal, View};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Slot {
    /// Already in the document (or a skip): nothing to record
    Old,
    Todo,
    Busy,
    Done(u8),
}

enum Look {
    Known(u8),
    Need(usize),
}

struct Ctx<'a> {
    view: &'a View<'a>,
    structs: &'a [Struct],
    /// Each client's structs: their index range (an update lists one client's structs together)
    by_client: HashMap<u64, (usize, usize)>,
    slots: Vec<Slot>,
}

/// Container depth per struct, `None` for skips and structs the document already has.
/// Refuses an update yrs would not apply in full now: gaps, unknown origins or parents.
/// Also refuses one that refers forward or in a cycle.
#[expect(
    clippy::indexing_slicing,
    reason = "bounds checked just before, ported verbatim from Folio"
)]
pub(super) fn containers(view: &View<'_>, structs: &[Struct]) -> Result<Vec<Option<u8>>, Refusal> {
    let mut cx = Ctx::new(view, structs)?;
    for i in 0..structs.len() {
        if cx.slots[i] == Slot::Todo {
            cx.visit(i)?;
        }
    }
    Ok(cx
        .slots
        .iter()
        .map(|s| {
            if let Slot::Done(d) = s {
                Some(*d)
            } else {
                None
            }
        })
        .collect())
}

impl<'a> Ctx<'a> {
    #[expect(
        clippy::indexing_slicing,
        reason = "bounds checked just before, ported verbatim from Folio"
    )]
    fn new(view: &'a View<'a>, structs: &'a [Struct]) -> Result<Self, Refusal> {
        let mut by_client: HashMap<u64, (usize, usize)> = HashMap::new();
        for (i, s) in structs.iter().enumerate() {
            by_client.entry(s.client).or_insert((i, i)).1 = i + 1;
        }
        let mut cx = Ctx {
            view,
            structs,
            by_client,
            slots: vec![Slot::Old; structs.len()],
        };
        for (client, range) in &cx.by_client {
            cx.slots[range.0..range.1]
                .copy_from_slice(&slots_of(&structs[range.0..range.1], view.end(*client))?);
        }
        Ok(cx)
    }

    #[expect(
        clippy::indexing_slicing,
        reason = "bounds checked just before, ported verbatim from Folio"
    )]
    fn visit(&mut self, start: usize) -> Result<(), Refusal> {
        let mut stack = vec![start];
        while let Some(&i) = stack.last() {
            match self.step(i)? {
                Look::Known(d) => {
                    self.slots[i] = Slot::Done(d);
                    stack.pop();
                }
                Look::Need(j) if self.slots[j] == Slot::Busy => {
                    return Err(Refusal::Malformed("reference cycle"));
                }
                Look::Need(j) => {
                    self.slots[i] = Slot::Busy;
                    stack.push(j);
                }
            }
        }
        Ok(())
    }

    #[expect(
        clippy::indexing_slicing,
        reason = "bounds checked just before, ported verbatim from Folio"
    )]
    fn step(&self, i: usize) -> Result<Look, Refusal> {
        let s = &self.structs[i];
        let Kind::Item {
            origin,
            right,
            parent,
            ..
        } = s.kind
        else {
            return Ok(Look::Known(COLLECTED));
        };
        let parent_id = if let Parent::Of(id) = parent {
            Some(id)
        } else {
            None
        };
        let mut found = [None; 3];
        for (k, id) in [origin, right, parent_id].into_iter().enumerate() {
            let Some(id) = id else { continue };
            match self.look(s, id)? {
                Look::Known(d) => found[k] = Some(d),
                need @ Look::Need(_) => return Ok(need),
            }
        }
        self.container(s, parent, found).map(Look::Known)
    }

    #[expect(
        clippy::indexing_slicing,
        reason = "bounds checked just before, ported verbatim from Folio"
    )]
    fn look(&self, s: &Struct, id: Id) -> Result<Look, Refusal> {
        if id.0 == s.client && id.1 >= s.clock {
            return Err(Refusal::Malformed(
                "a reference to a later element of the same client",
            ));
        }
        if id.1 < self.view.end(id.0) {
            return self.view.get(id).map(Look::Known).ok_or(Refusal::Missing);
        }
        match self.find(id).map(|j| (j, self.slots[j])) {
            Some((_, Slot::Done(d))) => Ok(Look::Known(d)),
            Some((j, Slot::Todo | Slot::Busy)) => Ok(Look::Need(j)),
            Some((_, Slot::Old)) | None => Err(Refusal::Missing),
        }
    }

    #[expect(
        clippy::indexing_slicing,
        reason = "bounds checked just before, ported verbatim from Folio"
    )]
    fn find(&self, (client, clock): Id) -> Option<usize> {
        let (from, to) = *self.by_client.get(&client)?;
        let run = &self.structs[from..to];
        let i = run.partition_point(|s| s.clock <= clock).checked_sub(1)?;
        (clock < run[i].end()).then_some(from + i)
    }

    // yrs takes the explicit parent, else its left neighbour's unless yrs collected it since, else the right origin's.
    // The left neighbour is the origin, or the stored part of a continued struct.
    // The index never sees collection, so the deepest counts.
    fn container(&self, s: &Struct, parent: Parent, found: [Option<u8>; 3]) -> Result<u8, Refusal> {
        let live = |d: Option<u8>| d.filter(|d| *d != COLLECTED);
        let own = match parent {
            Parent::Root => Some(0),
            Parent::Of(_) => live(found[2]).map(|d| d.saturating_add(1).min(COLLECTED - 1)),
            Parent::Inherited => live(found[0]).max(live(found[1])),
        };
        Ok(own.max(live(self.stored_part(s)?)).unwrap_or(COLLECTED))
    }

    // The last element the document has of a struct that continues its clocks (yrs splits the struct there).
    #[expect(clippy::match_bool, reason = "ported verbatim from Folio")]
    fn stored_part(&self, s: &Struct) -> Result<Option<u8>, Refusal> {
        let end = self.view.end(s.client);
        match s.clock < end {
            true => self
                .view
                .get((s.client, end - 1))
                .map(Some)
                .ok_or(Refusal::Missing),
            false => Ok(None),
        }
    }
}

// One client's structs: gaps (a struct past what the document and this update hold) are missing dependencies.
fn slots_of(run: &[Struct], end: u32) -> Result<Vec<Slot>, Refusal> {
    let mut known = end;
    let mut out = Vec::with_capacity(run.len());
    for s in run {
        if s.kind == Kind::Skip {
            out.push(Slot::Old);
            continue;
        }
        if s.clock > known {
            return Err(Refusal::Missing);
        }
        known = known.max(s.end());
        out.push(if s.end() > end { Slot::Todo } else { Slot::Old });
    }
    Ok(out)
}
