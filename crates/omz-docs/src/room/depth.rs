//! Nesting bounds for room documents, checked before yrs (which recurses on nested content) sees an update: each
//! element's depth comes from its parent or origin through a per-room index, so many small updates count too.

mod spans;
pub mod strikes;
mod wire;

use std::collections::HashMap;

use axum::http::StatusCode;

use omz_core::Error;
use spans::Spans;
use std::iter;
use wire::{Id, Kind, Struct};

/// Deepest shared type (a root type's children are at 1). Pages need 49 (`omz-docmodel`'s 48 + text), canvases 4.
pub const MAX_NESTING: u8 = 64;
/// Deepest array/map nesting inside one value (`serde_json`'s own limit, so every JSON the server takes fits).
pub const MAX_VALUE_DEPTH: usize = 128;
/// Container depth of elements yrs garbage-collected (their content and anything placed against them is gone).
const COLLECTED: u8 = u8::MAX;

/// Why an update was not applied.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// Nests a shared type or a value too deep
    TooDeep { depth: usize },
    /// Content rooms never hold (subdocuments, weak links)
    Unsupported(&'static str),
    /// Not a whole lib0-v1 update as yrs reads it
    Malformed(&'static str),
    /// Depends on elements this document does not have (the sender must re-sync)
    Missing,
    /// Sets a table cell's `colspan`/`rowspan` (named) to anything but a whole number in range (docs rooms)
    TableTooLarge(&'static str),
}

impl Refusal {
    /// The typed error a refused update answers with (a socket closes 1007 when malformed or missing, else 1008).
    pub fn error(&self) -> Error {
        match self {
            Refusal::TooDeep { depth } => {
                refused("room_too_deep", format!("content nested {depth} deep"))
            }
            Refusal::Unsupported(what) => refused(
                "room_update_unsupported",
                format!("{what} are not supported"),
            ),
            Refusal::Malformed(why) => super::bad_update(format!("invalid update: {why}")),
            Refusal::Missing => {
                super::bad_update("the update depends on content the document lacks".into())
            }
            Refusal::TableTooLarge(key) => table_too_large(key),
        }
    }
}

fn table_too_large(key: &str) -> Error {
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code: "docs_table_too_large",
        message: format!("a table cell's {key} is not a whole number in range"),
        hint: "colspan is a whole number from 1 to 1000 and rowspan one from 1 to 65534.",
    }
}

fn refused(code: &'static str, message: String) -> Error {
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code,
        message,
        hint: "Shared types nest at most 64 deep and values at most 128; subdocuments and weak links are refused.",
    }
}

/// Container depth of every element of one document, as runs of clocks per client (contiguous from clock 0).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Depths {
    clients: HashMap<u64, Runs>,
    /// The elements that are table span values, when spans are bounded (docs rooms)
    spans: Option<Spans>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct Runs {
    begin: u32,
    end: u32,
    starts: Vec<u32>,
    depths: Vec<u8>,
}

impl Runs {
    fn get(&self, clock: u32) -> Option<u8> {
        if clock < self.begin || clock >= self.end {
            return None;
        }
        let i = self.starts.partition_point(|s| *s <= clock);
        self.depths.get(i.checked_sub(1)?).copied()
    }

    fn push(&mut self, start: u32, end: u32, depth: u8) {
        if self.starts.is_empty() {
            self.begin = start;
        }
        if self.depths.last() != Some(&depth) {
            self.starts.push(start);
            self.depths.push(depth);
        }
        self.end = end;
    }

    #[expect(clippy::needless_pass_by_value, reason = "ported verbatim from Folio")]
    fn extend(&mut self, more: Runs) {
        for (i, (start, depth)) in more.starts.iter().zip(&more.depths).enumerate() {
            let end = more.starts.get(i + 1).copied().unwrap_or(more.end);
            self.push(*start, end, *depth);
        }
    }

    // Segments `(start, end, depth)` in clock order.
    fn segments(&self) -> impl Iterator<Item = (u32, u32, u8)> + '_ {
        let ends = self
            .starts
            .iter()
            .skip(1)
            .copied()
            .chain(iter::once(self.end));
        self.starts
            .iter()
            .zip(ends)
            .zip(&self.depths)
            .map(|((s, e), d)| (*s, e, *d))
    }
}

impl Depths {
    /// An index that also bounds table spans (docs rooms): new updates setting a bad span are refused.
    pub fn with_spans() -> Self {
        Depths {
            spans: Some(Spans::default()),
            ..Depths::default()
        }
    }

    // An empty index of the same kind, for what an update adds.
    fn empty_like(&self) -> Self {
        Depths {
            spans: self.spans.as_ref().map(|_| Spans::default()),
            ..Depths::default()
        }
    }

    /// Checks updates (applied together, in order) against this document without changing it.
    pub fn admit(&self, updates: &[&[u8]]) -> Result<(), Refusal> {
        let mut add = self.empty_like();
        updates
            .iter()
            .try_for_each(|u| scan(self, &mut add, u, true))
    }

    /// Checks one update and records its elements (what each transaction produced).
    pub fn record(&mut self, update: &[u8]) -> Result<(), Refusal> {
        let mut add = self.empty_like();
        scan(self, &mut add, update, true)?;
        self.commit(Added(add));
        Ok(())
    }

    /// [`Depths::record`] in two steps, for a stored row (replayed: spans are indexed, never refused).
    pub fn check(&self, update: &[u8]) -> Result<Added, Refusal> {
        let mut add = self.empty_like();
        scan(self, &mut add, update, false)?;
        Ok(Added(add))
    }

    pub fn commit(&mut self, added: Added) {
        let Depths { clients, spans } = added.0;
        for (client, runs) in clients {
            self.clients.entry(client).or_default().extend(runs);
        }
        if let (Some(mine), Some(more)) = (&mut self.spans, spans) {
            mine.extend(more);
        }
    }

    /// The container depth of one element (0 = in a root type), `None` when unknown or garbage-collected.
    pub fn container_depth(&self, client: u64, clock: u32) -> Option<u8> {
        self.get((client, clock)).filter(|d| *d != COLLECTED)
    }

    /// Runs held (memory is about 5 bytes per run).
    pub fn runs(&self) -> usize {
        self.clients.values().map(|r| r.starts.len()).sum()
    }

    /// Deepest container depth of any live element (collected ones ignored); 0 for an empty document.
    pub fn max_depth(&self) -> u8 {
        self.clients
            .values()
            .flat_map(|r| r.depths.iter().copied())
            .filter(|d| *d != COLLECTED)
            .max()
            .unwrap_or(0)
    }

    /// Same elements and depths as `rebuilt` (from a snapshot), except where the snapshot holds collected ones.
    pub fn agrees_with(&self, rebuilt: &Depths) -> bool {
        self.clients.len() == rebuilt.clients.len()
            && rebuilt
                .clients
                .iter()
                .all(|(c, r)| self.clients.get(c).is_some_and(|mine| agree(mine, r)))
    }

    fn get(&self, (client, clock): Id) -> Option<u8> {
        self.clients.get(&client)?.get(clock)
    }

    fn end(&self, client: u64) -> u32 {
        self.clients.get(&client).map_or(0, |r| r.end)
    }
}

fn agree(mine: &Runs, rebuilt: &Runs) -> bool {
    let same_span = mine.begin == rebuilt.begin && mine.end == rebuilt.end;
    same_span
        && rebuilt
            .segments()
            .all(|(s, e, d)| d == COLLECTED || mine.segments().all(|m| disjoint_or(m, s, e, d)))
}

fn disjoint_or((ms, me, md): (u32, u32, u8), s: u32, e: u32, d: u8) -> bool {
    me <= s || ms >= e || md == d
}

/// What one checked update adds to a document's [`Depths`].
#[derive(Debug)]
pub struct Added(Depths);

/// The document as seen by one batch: what it has, plus what earlier updates of the batch add.
struct View<'a> {
    base: &'a Depths,
    add: &'a Depths,
}

impl View<'_> {
    fn end(&self, client: u64) -> u32 {
        self.add
            .clients
            .get(&client)
            .map_or_else(|| self.base.end(client), |r| r.end)
    }

    fn get(&self, id: Id) -> Option<u8> {
        self.base.get(id).or_else(|| self.add.get(id))
    }
}

#[expect(
    clippy::fn_params_excessive_bools,
    reason = "ported verbatim from Folio; the flags mirror the y-protocol bits"
)]
fn scan(base: &Depths, add: &mut Depths, bytes: &[u8], strict: bool) -> Result<(), Refusal> {
    let structs = wire::read(bytes, strict && base.spans.is_some())?;
    let containers = resolve::containers(&View { base, add }, &structs)?;
    structs
        .iter()
        .zip(&containers)
        .try_for_each(|(s, c)| too_deep(s, *c))?;
    if let (Some(known), Some(new)) = (&base.spans, &mut add.spans) {
        spans::scan(known, new, &structs, &containers, strict)?;
    }
    for (s, c) in structs.iter().zip(containers) {
        let Some(c) = c else { continue };
        let end = add
            .clients
            .get(&s.client)
            .map_or_else(|| base.end(s.client), |r| r.end);
        if s.end() > end {
            add.clients
                .entry(s.client)
                .or_default()
                .push(s.clock.max(end), s.end(), c);
        }
    }
    Ok(())
}

fn too_deep(s: &Struct, container: Option<u8>) -> Result<(), Refusal> {
    let is_type = matches!(s.kind, Kind::Item { is_type: true, .. });
    match container {
        Some(c) if is_type && c != COLLECTED && c >= MAX_NESTING => Err(Refusal::TooDeep {
            depth: usize::from(c) + 1,
        }),
        _ => Ok(()),
    }
}

mod resolve;
