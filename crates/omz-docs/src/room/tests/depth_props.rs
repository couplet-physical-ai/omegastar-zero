//! YJS-STACK properties: the depth index matches yrs on random multi-client documents and its own rebuild from a
//! snapshot; the scanner stays linear and iterative on mutated and crafted updates and refuses what yrs cannot hold.
#![expect(
    clippy::absolute_paths,
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::doc_markdown,
    clippy::let_underscore_must_use,
    clippy::match_bool,
    clippy::needless_for_each,
    clippy::needless_pass_by_value,
    clippy::panic_in_result_fn,
    clippy::rc_buffer,
    clippy::redundant_closure_for_method_calls,
    clippy::semicolon_if_nothing_returned,
    clippy::string_slice,
    clippy::unwrap_in_result,
    clippy::wildcard_enum_match_arm,
    reason = "test module ported verbatim from Folio's room tests"
)]

use std::collections::{BTreeMap, HashMap};
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Instant;

use crate::room::depth::{Depths, MAX_NESTING, MAX_VALUE_DEPTH, Refusal};
use rand::rngs::SmallRng;
use rand::{RngExt as _, SeedableRng as _};
use yrs::block::{ClientID, HAS_ORIGIN, HAS_RIGHT_ORIGIN};
use yrs::branch::{Branch, BranchPtr};
use yrs::encoding::write::Write as _;
use yrs::error::UpdateError;
use yrs::types::Attrs;
use yrs::types::text::{Diff, YChange};
use yrs::types::xml::XmlIn;
use yrs::updates::decoder::Decode as _;
use yrs::updates::encoder::Encode as _;
use yrs::{
    Any, Array as _, ArrayPrelim, ArrayRef, Assoc, BranchID, Doc, GetString as _, ID, In,
    IndexScope, Map as _, MapPrelim, MapRef, Number, OffsetKind, Options, Out, ReadTxn,
    StateVector, StickyIndex, Text as _, TextPrelim, Transact as _, TransactionMut, Update,
    WriteTxn as _, Xml as _, XmlElementPrelim, XmlFragment as _, XmlFragmentPrelim, XmlTextPrelim,
    XmlTextRef,
};

// ---------------------------------------------------------------------------------------------------------------
// Knobs, threads and the 64 KiB scanner thread

/// Multiplies every case count (`ROOM_DEPTH_SOAK=10` runs a 10x soak).
fn soak() -> usize {
    std::env::var("ROOM_DEPTH_SOAK")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1usize)
        .max(1)
}

/// Base seed of every random case (`ROOM_DEPTH_SEED`); clocks and bytes may still vary (yrs uses hash maps).
fn base_seed() -> u64 {
    std::env::var("ROOM_DEPTH_SEED")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0x0d15_ea5e)
}

/// Runs yrs on a 256 MiB stack: yrs recurses on nested content, the server never does that unchecked.
fn big<R: Send + 'static>(f: impl FnOnce() -> R + Send + 'static) -> R {
    let handle = std::thread::Builder::new()
        .stack_size(256 << 20)
        .spawn(f)
        .unwrap();
    handle.join().unwrap_or_else(|e| resume_unwind(e))
}

const SMALL_STACK: usize = arch_stack(64 << 10);

/// The fixed stack budgets below are measured on aarch64, the production arch, and are the proof there. Other arches
/// (CI runs x86_64 debug) spend more stack per frame, so their budgets are scaled by this factor.
const STACK_X: usize = if cfg!(target_arch = "aarch64") {
    1
} else {
    STACK_X_OTHER
};
// x86_64 debug, measured 2026-11-15 under qemu-user: 1x overflows, 2x passes all 13 (timing bound off); 2 x 2x = 4.
const STACK_X_OTHER: usize = 4;

/// `aarch64` bytes, scaled for this arch.
const fn arch_stack(aarch64: usize) -> usize {
    aarch64 * STACK_X
}

/// One scanner run: the refusal (if any) and the best of three timings.
#[derive(Debug, Clone)]
struct Probe {
    result: Result<(), Refusal>,
    ns: u128,
}

type Job = (Arc<Depths>, Vec<u8>);

/// The scanner on a thread with a 64 KiB stack: any recursion on input depth would overflow it.
struct Scanner {
    jobs: mpsc::Sender<Job>,
    done: mpsc::Receiver<Probe>,
}

impl Scanner {
    fn start() -> Self {
        let (jobs, inbox) = mpsc::channel::<Job>();
        let (outbox, done) = mpsc::channel();
        let worker = move || {
            for (depths, bytes) in inbox {
                if outbox.send(timed(&depths, &bytes)).is_err() {
                    return;
                }
            }
        };
        std::thread::Builder::new()
            .stack_size(SMALL_STACK)
            .spawn(worker)
            .unwrap();
        Self { jobs, done }
    }

    fn scan(&self, depths: &Arc<Depths>, bytes: Vec<u8>) -> Probe {
        self.jobs.send((Arc::clone(depths), bytes)).unwrap();
        self.done.recv().unwrap()
    }

    /// A scan held to the linear bound (re-measured up to four times first: the box is shared).
    fn bounded(&self, depths: &Arc<Depths>, bytes: &[u8]) -> Probe {
        let mut p = self.scan(depths, bytes.to_vec());
        for _ in 0..4 {
            if within_bound(&p, bytes.len()) {
                break;
            }
            p = self.scan(depths, bytes.to_vec());
        }
        assert!(
            within_bound(&p, bytes.len()),
            "{} ns for {} bytes: {:.200}",
            p.ns,
            bytes.len(),
            hex::encode(bytes)
        );
        p
    }
}

fn timed(depths: &Depths, bytes: &[u8]) -> Probe {
    let mut best = u128::MAX;
    let mut result = Ok(());
    for _ in 0..3 {
        let t = Instant::now();
        result = depths.admit(&[bytes]);
        best = best.min(t.elapsed().as_nanos());
    }
    Probe { result, ns: best }
}

/// The linear bound every scan must meet: 2 µs per byte plus 50 µs.
fn within_bound(p: &Probe, len: usize) -> bool {
    p.ns <= 2_000 * len as u128 + 50_000
}

// ---------------------------------------------------------------------------------------------------------------
// Hand-made lib0-v1 updates (for inputs no yrs client would produce)

const TYPE: u8 = 7;
const ANY: u8 = 8;
const STRING: u8 = 4;
const EMBED: u8 = 5;
const JSON: u8 = 2;
const ARRAY_REF: u8 = 0;
const XML_ELEMENT_REF: u8 = 3;

/// `(client, clock)` of one element.
type Pos = (u64, u32);

/// Where a hand-made item goes: a root by name, an explicit parent, or between an origin and a right origin.
enum At {
    Root(&'static str),
    Parent(u64, u32),
    Between(Option<(u64, u32)>, Option<(u64, u32)>),
}

fn item(at: &At, content: u8, body: &[u8]) -> Vec<u8> {
    let mut b = Vec::new();
    match at {
        At::Root(name) => {
            b.write_u8(content);
            b.write_var(1u32);
            b.write_string(name);
        }
        At::Parent(client, clock) => {
            b.write_u8(content);
            b.write_var(0u32);
            write_id(&mut b, Some((*client, *clock)));
        }
        At::Between(o, r) => {
            b.write_u8(content | o.map_or(0, |_| HAS_ORIGIN) | r.map_or(0, |_| HAS_RIGHT_ORIGIN));
            write_id(&mut b, *o);
            write_id(&mut b, *r);
        }
    }
    b.write_all(body);
    b
}

fn write_id(b: &mut Vec<u8>, id: Option<(u64, u32)>) {
    if let Some((client, clock)) = id {
        b.write_var(client);
        b.write_var(clock);
    }
}

/// One client's items from `clock`, with an empty delete set.
fn update(client: u64, clock: u32, items: &[Vec<u8>]) -> Vec<u8> {
    update_of(&[(client, clock, items.to_vec())])
}

/// Several clients' items (each from its clock), with an empty delete set.
fn update_of(clients: &[(u64, u32, Vec<Vec<u8>>)]) -> Vec<u8> {
    let mut u = Vec::new();
    u.write_var(clients.len() as u32);
    for (client, clock, items) in clients {
        u.write_var(items.len() as u32);
        u.write_var(*client);
        u.write_var(*clock);
        items.iter().for_each(|i| u.write_all(i));
    }
    u.write_var(0u32);
    u
}

fn array_type() -> Vec<u8> {
    vec![ARRAY_REF]
}

fn element_type(tag: &str) -> Vec<u8> {
    let mut b = vec![XML_ELEMENT_REF];
    b.write_string(tag);
    b
}

/// One Any value: `levels` arrays of one element each around a null (tags 117 + len 1, then 126).
fn nested_any(levels: usize) -> Vec<u8> {
    let mut b = Vec::with_capacity(2 * levels + 2);
    b.write_var(1u32);
    for _ in 0..levels {
        b.extend_from_slice(&[117, 1]);
    }
    b.push(126);
    b
}

/// `n` XmlElements, each inside the one before, the first in root `x`: a chain `n` deep.
fn element_chain(client: u64, n: u32) -> Vec<u8> {
    let first = item(&At::Root("x"), TYPE, &element_type("q"));
    let rest = (1..n).map(|k| item(&At::Parent(client, k - 1), TYPE, &element_type("q")));
    update(
        client,
        0,
        &std::iter::once(first).chain(rest).collect::<Vec<_>>(),
    )
}

fn string_body(s: &str) -> Vec<u8> {
    let mut b = Vec::new();
    b.write_string(s);
    b
}

// ---------------------------------------------------------------------------------------------------------------
// The server side, as room.rs drives it: admit, apply, record what the transaction produced

const SERVER: u64 = 1;

fn options(client: u64) -> Options {
    Options {
        offset_kind: OffsetKind::Utf16,
        ..Options::with_client_id(ClientID::new(client))
    }
}

type Sink = Arc<Mutex<Vec<Vec<u8>>>>;

fn observed(doc: &Doc) -> Sink {
    let sink: Sink = Arc::default();
    let tx = Arc::clone(&sink);
    doc.observe_update_v1("props", move |_, e| {
        tx.lock().unwrap().push(e.update.clone())
    })
    .unwrap();
    sink
}

fn drain(sink: &Sink) -> Vec<Vec<u8>> {
    std::mem::take(&mut *sink.lock().unwrap())
}

struct Server {
    doc: Doc,
    depths: Depths,
    produced: Sink,
}

impl Server {
    fn new() -> Self {
        Self::load(None, Depths::default())
    }

    /// A copy of a server: its snapshot applied to a fresh doc, its index as it was.
    fn load(snapshot: Option<&[u8]>, depths: Depths) -> Self {
        let doc = Doc::with_options(options(SERVER));
        if let Some(s) = snapshot {
            doc.transact_mut()
                .apply_update(Update::decode_v1(s).unwrap())
                .unwrap();
        }
        let produced = observed(&doc);
        Self {
            doc,
            depths,
            produced,
        }
    }

    /// `apply_all` + `apply_local`: refused, or applied with nothing left pending and recorded.
    fn offer(&mut self, updates: &[&[u8]]) -> Result<(), Refusal> {
        self.depths.admit(updates)?;
        let pending = self
            .apply(updates)
            .unwrap_or_else(|e| panic!("yrs refused an admitted update: {e}"));
        assert!(
            !pending,
            "an admitted update left yrs waiting: {}",
            hexes(updates)
        );
        self.record()
            .unwrap_or_else(|r| panic!("the produced update was refused: {r:?}"));
        Ok(())
    }

    /// Applies in one transaction; whether yrs keeps blocks pending.
    fn apply(&self, updates: &[&[u8]]) -> Result<bool, UpdateError> {
        let mut txn = self.doc.transact_mut();
        for u in updates {
            txn.apply_update(Update::decode_v1(u).unwrap())?;
        }
        Ok(txn.store().pending_update().is_some())
    }

    fn record(&mut self) -> Result<(), Refusal> {
        self.record_produced().map_err(|(r, _)| r)
    }

    /// Records what the last transaction produced; a refusal comes with those bytes.
    fn record_produced(&mut self) -> Result<(), (Refusal, Vec<u8>)> {
        let mut produced = drain(&self.produced);
        let one = match produced.len() {
            0 => return Ok(()),
            1 => produced.remove(0),
            _ => yrs::merge_updates_v1(&produced).unwrap(),
        };
        self.depths.record(&one).map_err(|r| (r, one))
    }

    fn snapshot(&self) -> Vec<u8> {
        self.doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    fn sv(&self) -> StateVector {
        self.doc.transact().state_vector()
    }

    fn rebuilt(&self) -> Depths {
        let mut rebuilt = Depths::default();
        rebuilt
            .record(&self.snapshot())
            .unwrap_or_else(|r| panic!("the snapshot was refused: {r:?}"));
        rebuilt
    }
}

fn hexes(updates: &[&[u8]]) -> String {
    updates
        .iter()
        .map(hex::encode)
        .collect::<Vec<_>>()
        .join(" ")
}

// ---------------------------------------------------------------------------------------------------------------
// yrs as the oracle: walk the document and compare every depth it shows with the index

const ROOTS: [&str; 4] = ["m", "a", "t", "x"];

fn roots<T: ReadTxn>(txn: &T) -> Vec<Out> {
    let mut out = Vec::new();
    out.extend(txn.get_map(ROOTS[0]).map(Out::YMap));
    out.extend(txn.get_array(ROOTS[1]).map(Out::YArray));
    out.extend(txn.get_text(ROOTS[2]).map(Out::YText));
    out.extend(txn.get_xml_fragment(ROOTS[3]).map(Out::YXmlFragment));
    out
}

fn branch_of(out: &Out) -> Option<&Branch> {
    match out {
        Out::YArray(r) => Some(r.as_ref()),
        Out::YMap(r) => Some(r.as_ref()),
        Out::YText(r) => Some(r.as_ref()),
        Out::YXmlElement(r) => Some(r.as_ref()),
        Out::YXmlFragment(r) => Some(r.as_ref()),
        Out::YXmlText(r) => Some(r.as_ref()),
        _ => None,
    }
}

/// Everything a shared type holds as yrs lists it: sequence items, map values, embeds, XML children and attributes.
fn children<T: ReadTxn>(txn: &T, node: &Out) -> Vec<Out> {
    match node {
        Out::YArray(a) => a.iter(txn).collect(),
        Out::YMap(m) => by_key(m.iter(txn)),
        Out::YText(t) => embeds(t.diff(txn, YChange::identity)),
        Out::YXmlText(t) => [
            embeds(t.diff(txn, YChange::identity)),
            by_key(t.attributes(txn)),
        ]
        .concat(),
        Out::YXmlElement(e) => [
            e.children(txn).map(Out::from).collect(),
            by_key(e.attributes(txn)),
        ]
        .concat(),
        Out::YXmlFragment(f) => f.children(txn).map(Out::from).collect(),
        _ => Vec::new(),
    }
}

// Map values in key order (yrs keeps them in a hash map), so a seed picks the same edits on every run.
fn by_key<'a>(entries: impl Iterator<Item = (&'a str, Out)>) -> Vec<Out> {
    let mut entries: Vec<(&str, Out)> = entries.collect();
    entries.sort_by_key(|(k, _)| *k);
    entries.into_iter().map(|(_, v)| v).collect()
}

fn embeds(diff: Vec<Diff<YChange>>) -> Vec<Out> {
    diff.into_iter().map(|d| d.insert).collect()
}

fn nested_id(b: &Branch) -> ID {
    match b.id() {
        BranchID::Nested(id) => id,
        BranchID::Root(name) => panic!("root {name} listed as a child"),
    }
}

/// What a walk compared: exact matches, index deeper (over) or shallower/unknown (under) than yrs.
#[derive(Debug, Default, Clone, Copy)]
struct Seen {
    types: u64,
    elements: u64,
    items: u64,
    collected: u64,
    over: u64,
    under: u64,
    deepest: u32,
}

impl Seen {
    fn add(&mut self, o: Seen) {
        self.types += o.types;
        self.elements += o.elements;
        self.items += o.items;
        self.collected += o.collected;
        self.over += o.over;
        self.under += o.under;
        self.deepest = self.deepest.max(o.deepest);
    }
}

struct Check<'a, T: ReadTxn> {
    txn: &'a T,
    depths: &'a Depths,
    seen: Seen,
    first: Option<String>,
}

impl<'a, T: ReadTxn> Check<'a, T> {
    fn new(txn: &'a T, depths: &'a Depths) -> Self {
        Self {
            txn,
            depths,
            seen: Seen::default(),
            first: None,
        }
    }

    fn compare(&mut self, what: &str, id: ID, yrs: u32) {
        let index = self
            .depths
            .container_depth(id.client.get(), id.clock)
            .map(u32::from);
        match index {
            Some(i) if i == yrs => return,
            Some(i) if i > yrs => self.seen.over += 1,
            _ => self.seen.under += 1,
        }
        self.first
            .get_or_insert_with(|| format!("{what} {id}: index {index:?}, yrs {yrs}"));
    }

    /// Every live shared type T at own depth d: `container_depth(T) + 1 == d`; sampled sequence elements too.
    fn types(&mut self) {
        let mut stack: Vec<(Out, u32)> = roots(self.txn).into_iter().map(|o| (o, 0)).collect();
        while let Some((node, own)) = stack.pop() {
            for child in children(self.txn, &node) {
                let Some(b) = branch_of(&child) else { continue };
                self.compare("type", nested_id(b), own);
                self.seen.types += 1;
                self.seen.deepest = self.seen.deepest.max(own + 1);
                stack.push((child, own + 1));
            }
            self.elements(branch_of(&node).unwrap(), own);
        }
    }

    // The item at sampled indices of a sequence (StickyIndex gives its exact clock), as yrs lists them.
    fn elements(&mut self, branch: &Branch, own: u32) {
        let len = branch.content_len();
        let step = (len / 48).max(1) as usize;
        for i in (0..len).step_by(step) {
            let at = StickyIndex::at(self.txn, BranchPtr::from(branch), i, Assoc::After);
            let Some(id) = at.as_ref().and_then(StickyIndex::id).copied() else {
                continue;
            };
            self.compare("element", id, own);
            self.seen.elements += 1;
        }
    }

    /// Every clock yrs holds: the depth of the type its item points to as parent (collected blocks have none).
    fn clocks(&mut self) {
        let mut memo = HashMap::new();
        for (client, end) in self.txn.state_vector().iter() {
            for clock in 0..*end {
                let id = ID::new(*client, clock);
                let Some(parent) = parent_of(self.txn, id) else {
                    self.seen.collected += 1;
                    continue;
                };
                let depth = own_depth(self.txn, parent, &mut memo);
                self.compare("item", id, depth);
                self.seen.items += 1;
            }
        }
    }

    fn report(self) -> (Seen, Option<String>) {
        (self.seen, self.first)
    }
}

fn parent_of<T: ReadTxn>(txn: &T, id: ID) -> Option<BranchID> {
    let offset = StickyIndex::new(IndexScope::Relative(id), Assoc::After).get_offset(txn)?;
    Some(offset.branch.id())
}

/// Own depth of a type by its parent pointers (root 0), climbing iteratively.
fn own_depth<T: ReadTxn>(txn: &T, branch: BranchID, memo: &mut HashMap<ID, u32>) -> u32 {
    let mut path = Vec::new();
    let mut at = branch;
    let mut base = 0;
    while let BranchID::Nested(id) = at {
        if let Some(d) = memo.get(&id) {
            base = *d;
            break;
        }
        path.push(id);
        at = parent_of(txn, id).unwrap_or_else(|| panic!("type {id} has no parent"));
    }
    for (k, id) in path.iter().rev().enumerate() {
        memo.insert(*id, base + k as u32 + 1);
    }
    path.first().map_or(base, |id| memo[id])
}

/// Walks the server's document: every type, sampled elements, then every clock.
fn check(doc: &Doc, depths: &Depths) -> (Seen, Option<String>) {
    let txn = doc.transact();
    let mut c = Check::new(&txn, depths);
    c.types();
    c.clocks();
    c.report()
}

fn assert_exact(doc: &Doc, depths: &Depths, context: &str) -> Seen {
    let (seen, first) = check(doc, depths);
    assert!(
        first.is_none(),
        "{context}: scanner depth != yrs depth: {}",
        first.unwrap_or_default()
    );
    seen
}

// ---------------------------------------------------------------------------------------------------------------
// (4) Crafted deep inputs: refused with the right reason on the 64 KiB thread, never crashed

fn expect(
    scanner: &Scanner,
    depths: &Arc<Depths>,
    bytes: Vec<u8>,
    want: &Result<(), Refusal>,
    what: &str,
) -> Probe {
    let p = scanner.bounded(depths, &bytes);
    assert_eq!(&p.result, want, "{what}");
    eprintln!(
        "crafted {what}: {} bytes, {:?} in {} µs",
        bytes.len(),
        p.result,
        p.ns / 1000
    );
    p
}

/// Applies an admitted update on a fresh server and returns the deepest type yrs then holds.
fn yrs_holds(bytes: Vec<u8>) -> u32 {
    big(move || {
        let mut s = Server::new();
        s.offer(&[&bytes]).unwrap();
        assert_exact(&s.doc, &s.depths, "crafted").deepest
    })
}

#[test]
fn crafted_deep_inputs_are_refused_not_crashed() {
    let scanner = Scanner::start();
    let empty = Arc::new(Depths::default());
    let too_deep = |depth| Err(Refusal::TooDeep { depth });
    let any = |levels| update(9, 0, &[item(&At::Root("a"), ANY, &nested_any(levels))]);
    expect(
        &scanner,
        &empty,
        any(1_000_000),
        &too_deep(MAX_VALUE_DEPTH + 1),
        "1,000,000-deep Any array",
    );
    expect(
        &scanner,
        &empty,
        any(MAX_VALUE_DEPTH),
        &Ok(()),
        "Any 128 deep",
    );
    assert_eq!(
        yrs_holds(any(MAX_VALUE_DEPTH)),
        0,
        "yrs takes the 128-deep value"
    );
    expect(
        &scanner,
        &empty,
        any(MAX_VALUE_DEPTH + 1),
        &too_deep(MAX_VALUE_DEPTH + 1),
        "Any 129 deep",
    );
    let at_bound = usize::from(MAX_NESTING) + 1;
    expect(
        &scanner,
        &empty,
        element_chain(9, 10_000),
        &too_deep(at_bound),
        "10,000-deep XmlElement chain",
    );
    expect(
        &scanner,
        &empty,
        element_chain(9, 100_000),
        &too_deep(at_bound),
        "100,000-deep XmlElement chain",
    );
    expect(
        &scanner,
        &empty,
        element_chain(9, MAX_NESTING.into()),
        &Ok(()),
        "XmlElement chain 64 deep",
    );
    assert_eq!(
        yrs_holds(element_chain(9, MAX_NESTING.into())),
        u32::from(MAX_NESTING)
    );
    expect(
        &scanner,
        &empty,
        element_chain(9, u32::from(MAX_NESTING) + 1),
        &too_deep(at_bound),
        "chain 65 deep",
    );
    let mut trailing = element_chain(9, 3);
    trailing.push(0);
    let malformed = Err(Refusal::Malformed("trailing bytes after the update"));
    expect(&scanner, &empty, trailing, &malformed, "trailing bytes");
    expect(
        &scanner,
        &empty,
        subdoc(),
        &Err(Refusal::Unsupported("subdocuments")),
        "a subdocument",
    );
}

fn subdoc() -> Vec<u8> {
    let doc = Doc::with_options(options(5));
    let a = doc.get_or_insert_array("a");
    let before = doc.transact().state_vector();
    a.insert(&mut doc.transact_mut(), 0, Doc::new());
    doc.transact().encode_state_as_update_v1(&before)
}

fn json_embed(levels: usize) -> Vec<u8> {
    let json = format!("{}{}", "[".repeat(levels), "]".repeat(levels));
    update(9, 0, &[item(&At::Root("t"), EMBED, &string_body(&json))])
}

fn on_stack<R: Send + 'static>(bytes: usize, f: impl FnOnce() -> R + Send + 'static) -> R {
    let handle = std::thread::Builder::new()
        .stack_size(bytes)
        .spawn(f)
        .unwrap();
    handle.join().unwrap_or_else(|e| resume_unwind(e))
}

/// JSON values (embeds, format attributes) go through serde_json, the scanner's one recursion: bounded by its limit
/// (127 levels parse, 128 do not, exactly as in yrs), but 127 levels overflow 64 KiB in a debug build.
#[test]
fn json_values_stop_at_serde_jsons_limit() {
    let scanner = Scanner::start();
    let empty = Arc::new(Depths::default());
    expect(
        &scanner,
        &empty,
        json_embed(64),
        &Ok(()),
        "JSON embed 64 deep (64 KiB stack)",
    );
    for (levels, parses) in [(127, true), (128, false), (100_000, false)] {
        let bytes = json_embed(levels);
        let yrs = big({
            let bytes = bytes.clone();
            move || Update::decode_v1(&bytes).is_ok()
        });
        let admitted = on_stack(arch_stack(512 << 10), move || {
            Depths::default().admit(&[&bytes])
        });
        assert_eq!(
            (yrs, admitted.is_ok()),
            (parses, parses),
            "JSON {levels} deep: {admitted:?}"
        );
    }
}

/// Stack the engine may use per nesting level the scanner counts, plus a fixed base (debug build: 1.5 KiB fits up to
/// 2048 levels, 1 KiB does not; release ~0.36 KiB, from the abort at 5,750 levels on 2 MiB).
const PER_LEVEL: usize = arch_stack(2 << 10);
const BASE: usize = arch_stack(96 << 10);

/// The three engine paths for arrays nested `levels` deep: apply (live), delete of the outer array, load (fresh doc
/// from the stored state, then dropped), each on BASE + PER_LEVEL * depth. Returns (scanner's verdict, yrs's depth).
fn engine_paths(levels: u32) -> (Result<u8, Refusal>, u32) {
    let src = Doc::with_options(options(5));
    let insert = edit(&src, |txn| {
        nest_arrays(txn, levels).push_back(txn, "r");
    });
    let mut depths = Depths::default();
    let scanned = depths.record(&insert).map(|()| depths.max_depth());
    let depth = deepest_container(&src);
    let stack = BASE + PER_LEVEL * depth as usize;
    let delete = edit(&src, |txn| txn.get_or_insert_array("b").remove(txn, 0));
    let state = on_stack(stack, move || {
        let doc = Doc::with_options(options(SERVER));
        doc.transact_mut()
            .apply_update(Update::decode_v1(&insert).unwrap())
            .unwrap();
        doc.transact_mut()
            .apply_update(Update::decode_v1(&delete).unwrap())
            .unwrap();
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default())
    });
    on_stack(stack, move || {
        let doc = Doc::with_options(options(SERVER));
        doc.transact_mut()
            .apply_update(Update::decode_v1(&state).unwrap())
            .unwrap();
        drop(doc);
    });
    std::mem::forget(src);
    (scanned, depth)
}

/// The scanner's depth is what the engine recurses on: apply, delete and load of a document the scanner calls depth
/// N fit in BASE + PER_LEVEL * N, at the bound and far past it (at 64: under 224 KiB debug, of a 2 MiB tokio worker stack).
#[test]
fn the_engine_recursion_follows_the_scanner_depth() {
    let bound = u32::from(MAX_NESTING);
    for levels in [8, bound - 1, bound] {
        let (scanned, depth) = big(move || engine_paths(levels));
        assert_eq!(
            scanned.map(u32::from),
            Ok(depth),
            "scanner and yrs count the same levels"
        );
    }
    for levels in [bound + 1, 512, 2048] {
        let (scanned, depth) = big(move || engine_paths(levels));
        assert_eq!(
            scanned,
            Err(Refusal::TooDeep {
                depth: usize::from(MAX_NESTING) + 1
            }),
            "{depth} levels are refused"
        );
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Disagreements with yrs found here: each test was a failing repro before the fix in src/room/depth

/// One local transaction of `doc`, as the update it produced.
fn edit(doc: &Doc, f: impl FnOnce(&mut TransactionMut<'_>)) -> Vec<u8> {
    let before = doc.transact().state_vector();
    f(&mut doc.transact_mut());
    doc.transact().encode_state_as_update_v1(&before)
}

/// Arrays nested `levels` deep in root `b`; the deepest one.
fn nest_arrays(txn: &mut TransactionMut<'_>, levels: u32) -> ArrayRef {
    let mut at = txn
        .get_or_insert_array("b")
        .insert(txn, 0, ArrayPrelim::default());
    for _ in 1..levels {
        at = at.insert(txn, 0, ArrayPrelim::default());
    }
    at
}

fn first_id<T: ReadTxn>(txn: &T, branch: &Branch) -> (u64, u32) {
    let at = StickyIndex::at(txn, BranchPtr::from(branch), 0, Assoc::After).unwrap();
    let id = at.id().unwrap();
    (id.client.get(), id.clock)
}

/// An array placed at `first`, then `levels` arrays each inside the one before, then a string in the last.
fn chain_from(client: u64, clock: u32, first: &At, levels: u32) -> Vec<Vec<u8>> {
    let mut items = vec![item(first, TYPE, &array_type())];
    for k in 0..levels {
        items.push(item(&At::Parent(client, clock + k), TYPE, &array_type()));
    }
    items.push(item(
        &At::Parent(client, clock + levels),
        STRING,
        &string_body("r"),
    ));
    items
}

/// Chains in `groups`, each placed between `origin` and the string at the bottom of the chain before.
fn resets(client: u64, origin: (u64, u32), right: (u64, u32), groups: u32, levels: u32) -> Vec<u8> {
    let mut items: Vec<Vec<u8>> = Vec::new();
    let mut right = right;
    for _ in 0..groups {
        let clock = items.len() as u32;
        items.extend(chain_from(
            client,
            clock,
            &At::Between(Some(origin), Some(right)),
            levels,
        ));
        right = (client, items.len() as u32 - 1);
    }
    update(client, 0, &items)
}

/// The deepest type yrs holds, by parent pointers.
fn deepest_container(doc: &Doc) -> u32 {
    let txn = doc.transact();
    let mut memo = HashMap::new();
    let mut deepest = 0;
    for (client, end) in txn.state_vector().iter() {
        for clock in 0..*end {
            let Some(parent) = parent_of(&txn, ID::new(*client, clock)) else {
                continue;
            };
            deepest = deepest.max(own_depth(&txn, parent, &mut memo));
        }
    }
    deepest
}

/// The evidence for a repro the scanner admits: how deep yrs nests it, and the bytes.
fn refuse_or_report(server: &Server, setup: &[Vec<u8>], attack: &[u8]) {
    if server.depths.admit(&[attack]).is_err() {
        return;
    }
    let copy = Server::load(Some(&server.snapshot()), server.depths.clone());
    copy.apply(&[attack]).unwrap();
    let deepest = deepest_container(&copy.doc);
    let setup = setup
        .iter()
        .map(hex::encode)
        .collect::<Vec<_>>()
        .join("\n  ");
    panic!(
        "the scanner admits it, yrs nests it {deepest} deep\nsetup:\n  {setup}\nattack:\n  {}",
        hex::encode(attack)
    );
}

/// The server after: root `b` nested 63 deep (holding "r"), root `a` holding an array with "e", then that array
/// deleted, so yrs collects "e" while the index (which never sees collection) still places it.
fn collected_origin() -> (Server, Vec<Vec<u8>>, [Pos; 2]) {
    let doc = Doc::with_options(options(11));
    let (mut e, mut r) = ((0, 0), (0, 0));
    let build = edit(&doc, |txn| {
        let deepest = nest_arrays(txn, 63);
        deepest.insert(txn, 0, "r");
        r = first_id(txn, deepest.as_ref());
        let held = txn
            .get_or_insert_array("a")
            .insert(txn, 0, ArrayPrelim::default());
        held.insert(txn, 0, "e");
        e = first_id(txn, held.as_ref());
    });
    let delete = edit(&doc, |txn| txn.get_or_insert_array("a").remove(txn, 0));
    let mut server = Server::new();
    server.offer(&[&build]).unwrap();
    server.offer(&[&delete]).unwrap();
    (server, vec![build, delete], [e, r])
}

/// yrs places an item whose origin it collected by its right origin; the index must not count it by the origin.
#[test]
fn an_origin_yrs_collected_cannot_hide_depth() {
    big(|| {
        let (server, setup, [e, r]) = collected_origin();
        assert!(
            parent_of(&server.doc.transact(), ID::new(ClientID::new(e.0), e.1)).is_none(),
            "yrs collected e"
        );
        assert_eq!(
            server.depths.container_depth(e.0, e.1),
            Some(1),
            "the index still places e"
        );
        refuse_or_report(&server, &setup, &resets(12, e, r, 1, 1));
        refuse_or_report(&server, &setup, &resets(12, e, r, 160, 62));
        let too_deep = Err(Refusal::TooDeep {
            depth: usize::from(MAX_NESTING) + 1,
        });
        assert_eq!(server.depths.admit(&[&resets(12, e, r, 1, 1)]), too_deep);
        assert_eq!(
            server.depths.admit(&[&resets(12, e, r, 1, 0)]),
            Ok(()),
            "64 deep is fine"
        );
    })
}

/// The server after: root `b` nested 63 deep, then root `a` holding a text "abc" (the client's last clocks),
/// then that text deleted (yrs collects "abc").
fn collected_tail() -> (Server, Vec<Vec<u8>>, Pos) {
    let doc = Doc::with_options(options(13));
    let mut deep = (0, 0);
    let build = edit(&doc, |txn| {
        let deepest = nest_arrays(txn, 63);
        let id = nested_id(deepest.as_ref());
        deep = (id.client.get(), id.clock);
        txn.get_or_insert_array("a")
            .insert(txn, 0, TextPrelim::new("abc"));
    });
    let delete = edit(&doc, |txn| txn.get_or_insert_array("a").remove(txn, 0));
    let mut server = Server::new();
    server.offer(&[&build]).unwrap();
    server.offer(&[&delete]).unwrap();
    (server, vec![build, delete], deep)
}

/// A struct that overlaps what the server has is split by yrs, which keeps the struct's explicit parent for the
/// new part; when the stored part was collected, that parent (not the stored part's) is where it lands.
#[test]
fn a_split_struct_cannot_hide_depth() {
    big(|| {
        let (server, setup, deep) = collected_tail();
        let end = server.sv().get(&ClientID::new(13));
        let split = item(&At::Parent(deep.0, deep.1), STRING, &string_body("xyzw"));
        let attack = |levels| {
            let reset = chain_from(14, 0, &At::Between(Some((13, end + 1)), None), levels);
            update_of(&[(13, end - 2, vec![split.clone()]), (14, 0, reset)])
        };
        refuse_or_report(&server, &setup, &attack(1));
        let too_deep = Err(Refusal::TooDeep {
            depth: usize::from(MAX_NESTING) + 1,
        });
        assert_eq!(server.depths.admit(&[&attack(1)]), too_deep);
        assert_eq!(
            server.depths.admit(&[&attack(0)]),
            Ok(()),
            "64 deep is fine"
        );
    })
}

/// yrs reads JSON content of `len + 1` strings after reserving `len as i32 as usize` slots, so a length over
/// i32::MAX fails its decode; the scanner must refuse it too.
#[test]
fn json_content_longer_than_an_i32_is_refused_like_yrs() {
    for len in [0x8000_0000u32, u32::MAX] {
        let mut body = Vec::new();
        body.write_var(len);
        let bytes = update(9, 0, &[item(&At::Root("a"), JSON, &body)]);
        assert!(
            Update::decode_v1(&bytes).is_err(),
            "yrs cannot decode JSON content of length {len}"
        );
        let admitted = Depths::default().admit(&[&bytes]);
        assert!(
            matches!(admitted, Err(Refusal::Malformed(_))),
            "length {len}: {admitted:?}"
        );
    }
}

/// yrs keeps a block list for every client an update lists, even an empty one (no blocks, or only empty items), then
/// unwraps its first block when trimming clocks the document has: a panic that poisons the room.
#[test]
fn a_client_listed_without_a_block_is_refused() {
    let mut server = Server::new();
    server
        .offer(&[&update(
            5,
            0,
            &[item(&At::Root("t"), STRING, &string_body("abc"))],
        )])
        .unwrap();
    let mut no_values = Vec::new();
    no_values.write_var(0u32);
    for bytes in [
        update(5, 3, &[item(&At::Parent(5, 0), ANY, &no_values)]),
        update(5, 3, &[]),
    ] {
        let copy = Server::load(Some(&server.snapshot()), Depths::default());
        let applied = catch_unwind(AssertUnwindSafe(|| copy.apply(&[&bytes])));
        assert!(
            applied.is_err(),
            "yrs 0.28 panics on {}",
            hex::encode(&bytes)
        );
        assert_eq!(
            server.depths.admit(&[&bytes]),
            Err(Refusal::Malformed("a client listed without a block"))
        );
    }
}

/// `u` (an update with an empty delete set) deleting `len` clocks of `client` from `clock`.
fn with_delete(mut u: Vec<u8>, (client, clock): Pos, len: u32) -> Vec<u8> {
    assert_eq!(u.pop(), Some(0), "an empty delete set");
    for n in [1u64, client, 1, u64::from(clock), u64::from(len)] {
        u.write_var(n);
    }
    u
}

/// A delete ending inside a surrogate pair splits it as Yjs does (each half becomes U+FFFD; vendor/yrs/PATCHED.md):
/// unpatched yrs 0.28 kept the pair on the left and listed one clock less than it held.
#[test]
fn a_split_surrogate_pair_reads_back_as_yjs_does() {
    let null = [1u8, 126];
    let items = [
        item(&At::Root("t"), STRING, &string_body("𝄞x")),
        item(&At::Root("a"), ANY, &null),
        item(&At::Between(None, Some((5, 3))), ANY, &null),
    ];
    let bytes = with_delete(update(5, 0, &items), (5, 0), 1);
    let mut server = Server::new();
    assert_eq!(server.depths.admit(&[&bytes]), Ok(()), "a valid update");
    assert!(!server.apply(&[&bytes]).unwrap(), "yrs applies all of it");
    assert!(
        encodes_its_own_clocks(&server),
        "yrs lists every clock it holds"
    );
    assert_eq!(
        server.record_produced().map_err(|(r, _)| r),
        Ok(()),
        "the index places what yrs produced"
    );
    let txn = server.doc.transact();
    assert_eq!(
        txn.get_text("t").unwrap().get_string(&txn),
        "\u{FFFD}x",
        "the kept half reads as Yjs shows it"
    );
    let reloaded = Server::new();
    assert!(
        !reloaded.apply(&[&server.snapshot()]).unwrap(),
        "the stored state reloads whole"
    );
    let txn = reloaded.doc.transact();
    assert_eq!(txn.get_text("t").unwrap().get_string(&txn), "\u{FFFD}x");
}

/// Not fixed (the index does not know which elements are types): an item whose explicit parent is a plain element
/// passes the scanner, and yrs answers with an InvalidParent error (the room's "update rejected"), never a panic.
#[test]
fn a_parent_that_is_not_a_type_is_an_error_not_a_crash() {
    let mut server = Server::new();
    server
        .offer(&[&update(
            5,
            0,
            &[item(&At::Root("t"), STRING, &string_body("abc"))],
        )])
        .unwrap();
    let bytes = update(6, 0, &[item(&At::Parent(5, 1), STRING, &string_body("x"))]);
    if server.depths.admit(&[&bytes]).is_ok() {
        let applied = catch_unwind(AssertUnwindSafe(|| server.apply(&[&bytes])));
        assert!(
            matches!(applied, Ok(Err(UpdateError::InvalidParent(..)))),
            "{applied:?}: {}",
            hex::encode(&bytes)
        );
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Random content of every kind Canvas and Docs use: maps, arrays, rich text, XML, Any values, non-BMP strings

const KEYS: [&str; 5] = ["k0", "k1", "k2", "k3", "k4"];
const WORDS: [&str; 8] = [
    "a",
    "hello ",
    "日本語",
    "😀",
    "𝄞x",
    "ab😀cd",
    "\u{10FFFF}",
    "z",
];
const TAGS: [&str; 3] = ["p", "heading", "q"];

fn text(rng: &mut SmallRng) -> String {
    (0..rng.random_range(1..4))
        .map(|_| WORDS[rng.random_range(0..WORDS.len())])
        .collect()
}

fn any(rng: &mut SmallRng, depth: u8) -> Any {
    if depth > 0 && rng.random_bool(0.3) {
        return any_container(rng, depth - 1);
    }
    match rng.random_range(0..7) {
        0 => Any::Null,
        1 => Any::Bool(rng.random_bool(0.5)),
        2 => Any::Number(Number::Float(rng.random::<f64>())),
        3 => Any::Number(Number::Int(rng.random_range(-(1 << 40)..(1 << 40)))),
        4 => Any::Buffer(vec![rng.random::<u8>(); rng.random_range(0..4)].into()),
        5 => Any::Undefined,
        _ => Any::String(text(rng).into()),
    }
}

fn any_container(rng: &mut SmallRng, below: u8) -> Any {
    let n = rng.random_range(0..3);
    match rng.random_bool(0.5) {
        true => Any::Array((0..n).map(|_| any(rng, below)).collect::<Vec<_>>().into()),
        false => Any::Map(Arc::new(
            (0..n).map(|i| (format!("f{i}"), any(rng, below))).collect(),
        )),
    }
}

fn attrs(rng: &mut SmallRng) -> Attrs {
    let value = match rng.random_range(0..3) {
        0 => Any::Bool(true),
        1 => Any::Null,
        _ => Any::String(text(rng).into()),
    };
    Attrs::from([(
        Arc::from(["bold", "italic", "link"][rng.random_range(0..3)]),
        value,
    )])
}

/// A random shared type at most `room` levels high (sometimes exactly `room`, to reach the bound).
fn shared(rng: &mut SmallRng, room: u8) -> In {
    let height = if rng.random_bool(0.08) {
        room
    } else {
        rng.random_range(1..=room.min(3))
    };
    tree(rng, height)
}

fn tree(rng: &mut SmallRng, height: u8) -> In {
    let below = height - 1;
    if below == 0 && rng.random_bool(0.4) {
        return leaf(rng);
    }
    match rng.random_range(0..4) {
        0 => In::Array(ArrayPrelim::from(kids(rng, below))),
        1 => In::Map(map_of(rng, below)),
        2 => In::XmlFragment(XmlFragmentPrelim::new::<_, ()>(xml_kids(rng, below))),
        _ => In::XmlElement(element(rng, height)),
    }
}

fn leaf(rng: &mut SmallRng) -> In {
    match rng.random_bool(0.5) {
        true => In::from(TextPrelim::new(text(rng))),
        false => In::from(XmlTextPrelim::new(text(rng))),
    }
}

// Children of a new type: a few values, and (while `below` allows) one type `below` high, the path to the bound.
fn kids(rng: &mut SmallRng, below: u8) -> Vec<In> {
    let mut out: Vec<In> = (0..rng.random_range(0..3))
        .map(|_| In::Any(any(rng, 2)))
        .collect();
    if below > 0 {
        let at = rng.random_range(0..=out.len());
        out.insert(at, tree(rng, below));
    }
    out
}

// A new map holds one entry (more would integrate in hash order): the path towards the bound, or a value.
fn map_of(rng: &mut SmallRng, below: u8) -> MapPrelim {
    let value = if below > 0 {
        tree(rng, below)
    } else {
        In::Any(any(rng, 2))
    };
    MapPrelim::from_iter([(KEYS[rng.random_range(0..KEYS.len())], value)])
}

fn xml_kids(rng: &mut SmallRng, room: u8) -> Vec<XmlIn> {
    let mut out = Vec::new();
    if room > 0 && rng.random_bool(0.5) {
        out.push(XmlIn::from(XmlTextPrelim::new(text(rng))));
    }
    if room > 0 {
        out.insert(
            rng.random_range(0..=out.len()),
            XmlIn::Element(element(rng, room)),
        );
    }
    out
}

/// An XmlElement (with an attribute) at most `height` levels high.
fn element(rng: &mut SmallRng, height: u8) -> XmlElementPrelim {
    let mut el = XmlElementPrelim::new(
        TAGS[rng.random_range(0..TAGS.len())],
        xml_kids(rng, height - 1),
    );
    el.attributes
        .insert(Arc::from(KEYS[rng.random_range(0..KEYS.len())]), text(rng));
    el
}

fn span(rng: &mut SmallRng, len: u32) -> (u32, u32) {
    let i = rng.random_range(0..len);
    (i, rng.random_range(1..=(len - i).min(4)))
}

fn edit_array(txn: &mut TransactionMut<'_>, rng: &mut SmallRng, a: &ArrayRef, room: u8) {
    let len = a.len(txn);
    let at = rng.random_range(0..=len);
    match rng.random_range(0..6) {
        0 | 1 if room > 0 => drop(a.insert(txn, at, shared(rng, room))),
        2 if len > 0 => {
            let (i, n) = span(rng, len);
            a.remove_range(txn, i, n);
        }
        4 => a.insert_range(
            txn,
            at,
            (0..rng.random_range(1..4))
                .map(|_| any(rng, 2))
                .collect::<Vec<_>>(),
        ),
        _ => drop(a.insert(txn, at, any(rng, 3))),
    }
}

fn edit_map(txn: &mut TransactionMut<'_>, rng: &mut SmallRng, m: &MapRef, room: u8) {
    let key = match rng.random_bool(0.5) {
        true => KEYS[rng.random_range(0..KEYS.len())].to_string(),
        false => format!("n{}", rng.random_range(0..40)),
    };
    match rng.random_range(0..5) {
        0 | 1 if room > 0 => drop(m.insert(txn, key, shared(rng, room))),
        2 => drop(m.remove(txn, &key)),
        _ => drop(m.insert(txn, key, any(rng, 3))),
    }
}

// UTF-16 offsets between characters and embeds (never inside a surrogate pair).
fn boundaries<X: yrs::Text, T: ReadTxn>(txn: &T, t: &X) -> Vec<u32> {
    let mut at = vec![0];
    for chunk in t.diff(txn, YChange::identity) {
        let last = *at.last().unwrap();
        match chunk.insert {
            Out::Any(Any::String(s)) => at.extend(s.chars().scan(last, |p, c| {
                *p += c.len_utf16() as u32;
                Some(*p)
            })),
            _ => at.push(last + 1),
        }
    }
    at
}

fn range(rng: &mut SmallRng, at: &[u32]) -> (u32, u32) {
    let i = rng.random_range(0..at.len() - 1);
    let j = rng.random_range(i + 1..at.len().min(i + 6));
    (at[i], at[j] - at[i])
}

/// Text and XmlText: plain and formatted inserts, formatting, embeds (values and shared types), deletes.
fn edit_text<X: yrs::Text>(txn: &mut TransactionMut<'_>, rng: &mut SmallRng, t: &X, room: u8) {
    let at = boundaries(txn, t);
    let i = at[rng.random_range(0..at.len())];
    match rng.random_range(0..8) {
        0 => t.insert_with_attributes(txn, i, &text(rng), attrs(rng)),
        1 | 2 if at.len() > 1 => {
            let (from, len) = range(rng, &at);
            t.format(txn, from, len, attrs(rng));
        }
        3 => drop(t.insert_embed(txn, i, any_container(rng, 1))),
        4 if room > 0 => embed_shared(txn, rng, t, i, room),
        5 if at.len() > 1 => {
            let (from, len) = range(rng, &at);
            t.remove_range(txn, from, len);
        }
        _ => t.insert(txn, i, &text(rng)),
    }
}

fn embed_shared<X: yrs::Text>(
    txn: &mut TransactionMut<'_>,
    rng: &mut SmallRng,
    t: &X,
    i: u32,
    room: u8,
) {
    match rng.random_range(0..3) {
        0 => drop(t.insert_embed(txn, i, ArrayPrelim::from(kids(rng, room - 1)))),
        1 => drop(t.insert_embed(txn, i, map_of(rng, room - 1))),
        _ => drop(t.insert_embed(txn, i, element(rng, room))),
    }
}

fn edit_xml<X: yrs::XmlFragment>(
    txn: &mut TransactionMut<'_>,
    rng: &mut SmallRng,
    x: &X,
    room: u8,
) {
    let len = x.len(txn);
    let at = rng.random_range(0..=len);
    match rng.random_range(0..5) {
        0 | 1 if room > 0 => {
            let height = shared_height(rng, room);
            x.insert(txn, at, element(rng, height));
        }
        2 | 3 if room > 0 => drop(x.insert(txn, at, XmlTextPrelim::new(text(rng)))),
        4 if len > 0 => {
            let (i, n) = span(rng, len);
            x.remove_range(txn, i, n);
        }
        _ => {}
    }
}

fn shared_height(rng: &mut SmallRng, room: u8) -> u8 {
    if rng.random_bool(0.08) {
        room
    } else {
        rng.random_range(1..=room.min(3))
    }
}

fn edit_node(txn: &mut TransactionMut<'_>, rng: &mut SmallRng, node: &Out, room: u8) {
    match node {
        Out::YArray(a) => edit_array(txn, rng, a, room),
        Out::YMap(m) => edit_map(txn, rng, m, room),
        Out::YText(t) => edit_text(txn, rng, t, room),
        Out::YXmlText(t) => edit_xml_text(txn, rng, t, room),
        Out::YXmlElement(e) => edit_element(txn, rng, e, room),
        Out::YXmlFragment(f) => edit_xml(txn, rng, f, room),
        _ => {}
    }
}

fn edit_xml_text(txn: &mut TransactionMut<'_>, rng: &mut SmallRng, t: &XmlTextRef, room: u8) {
    match rng.random_bool(0.2) {
        true => drop(t.insert_attribute(txn, KEYS[rng.random_range(0..KEYS.len())], text(rng))),
        false => edit_text(txn, rng, t, room),
    }
}

fn edit_element(
    txn: &mut TransactionMut<'_>,
    rng: &mut SmallRng,
    e: &yrs::XmlElementRef,
    room: u8,
) {
    match rng.random_bool(0.2) {
        true => drop(e.insert_attribute(txn, KEYS[rng.random_range(0..KEYS.len())], text(rng))),
        false => edit_xml(txn, rng, e, room),
    }
}

/// Every live type of a document with its own depth (roots 0).
fn types_of<T: ReadTxn>(txn: &T) -> Vec<(Out, u32)> {
    let mut all: Vec<(Out, u32)> = roots(txn).into_iter().map(|o| (o, 0)).collect();
    let mut next = 0;
    while next < all.len() {
        let own = all[next].1;
        let found = children(txn, &all[next].0)
            .into_iter()
            .filter(|c| branch_of(c).is_some());
        all.extend(found.collect::<Vec<_>>().into_iter().map(|c| (c, own + 1)));
        next += 1;
    }
    all
}

/// One edit in a random live type, often the deepest one (so documents reach the bound).
fn edit_once(txn: &mut TransactionMut<'_>, rng: &mut SmallRng) {
    let all = types_of(txn);
    let deepest = all.iter().max_by_key(|(_, d)| *d).cloned();
    let (node, own) = match rng.random_bool(0.25) {
        true => deepest.unwrap(),
        false => all[rng.random_range(0..all.len())].clone(),
    };
    edit_node(txn, rng, &node, MAX_NESTING - own as u8);
}

// ---------------------------------------------------------------------------------------------------------------
// Several clients exchanging updates in random orders; the server takes them as a room does

struct Client {
    doc: Doc,
    sink: Sink,
    outbox: Vec<Vec<u8>>,
}

impl Client {
    fn new(id: u64) -> Self {
        let doc = Doc::with_options(options(id));
        doc.get_or_insert_map(ROOTS[0]);
        doc.get_or_insert_array(ROOTS[1]);
        doc.get_or_insert_text(ROOTS[2]);
        doc.get_or_insert_xml_fragment(ROOTS[3]);
        let sink = observed(&doc);
        Self {
            doc,
            sink,
            outbox: Vec::new(),
        }
    }

    fn edit(&mut self, rng: &mut SmallRng) {
        {
            let mut txn = self.doc.transact_mut();
            for _ in 0..rng.random_range(1..=3) {
                edit_once(&mut txn, rng);
            }
        }
        self.outbox.extend(drain(&self.sink));
    }

    fn receive(&mut self, update: &[u8]) {
        self.doc
            .transact_mut()
            .apply_update(Update::decode_v1(update).unwrap())
            .unwrap();
        drain(&self.sink);
    }

    fn diff(&self, sv: &StateVector) -> Vec<u8> {
        self.doc.transact().encode_state_as_update_v1(sv)
    }

    fn sv(&self) -> StateVector {
        self.doc.transact().state_vector()
    }
}

/// Counts over every case of a test.
#[derive(Debug, Default)]
struct Tally {
    cases: usize,
    steps: usize,
    offers: usize,
    accepted: usize,
    missing: usize,
    singles: usize,
    merged: usize,
    diffed: usize,
    batches: usize,
    resyncs: usize,
    checks: usize,
    rebuilds: usize,
    seen: Seen,
    placed: BTreeMap<&'static str, usize>,
}

/// A real update and the server it was offered to (index and snapshot as they were), for the mutation fuzz.
#[derive(Clone)]
struct Sample {
    depths: Arc<Depths>,
    snapshot: Arc<Vec<u8>>,
    update: Vec<u8>,
}

struct World {
    seed: u64,
    rng: SmallRng,
    clients: Vec<Client>,
    server: Server,
    tally: Tally,
    check_every: usize,
    sample_rate: f64,
    samples: Vec<Sample>,
}

impl World {
    fn new(seed: u64, clients: usize) -> Self {
        let mut rng = SmallRng::seed_from_u64(seed);
        let ids: Vec<u64> = (0..clients)
            .map(|_| rng.random_range(2..(1u64 << 53)))
            .collect();
        let clients = ids.into_iter().map(Client::new).collect();
        let tally = Tally {
            cases: 1,
            ..Tally::default()
        };
        Self {
            seed,
            rng,
            clients,
            server: Server::new(),
            tally,
            check_every: 1,
            sample_rate: 0.0,
            samples: Vec::new(),
        }
    }

    fn context(&self) -> String {
        format!("seed {:#x} after {} steps", self.seed, self.tally.steps)
    }

    fn step(&mut self) {
        self.tally.steps += 1;
        match self.rng.random_range(0..20) {
            0..=7 => self.local_edit(),
            8 | 9 => self.peer_sync(),
            10 => self.peer_relay(),
            11..=14 => self.deliver_one(),
            15 => self.deliver_merged(),
            16 => self.deliver_diffed(),
            17 => self.deliver_batch(),
            _ => self.resync(),
        }
    }

    fn client(&mut self) -> usize {
        self.rng.random_range(0..self.clients.len())
    }

    fn local_edit(&mut self) {
        let i = self.client();
        self.clients[i].edit(&mut self.rng);
    }

    fn sync(&mut self, from: usize, to: usize) {
        let update = self.clients[from].diff(&self.clients[to].sv());
        self.clients[to].receive(&update);
    }

    fn peer_sync(&mut self) {
        let (from, to) = (self.client(), self.client());
        if from != to {
            self.sync(from, to);
        }
    }

    // One update of another client's in any order (held pending until what it needs arrives); never one that
    // leaves a gap in a client's clocks, which yrs 0.28 clients fill with Skip blocks and then mishandle.
    fn peer_relay(&mut self) {
        let (from, to) = (self.client(), self.client());
        let Some(update) = self.queued(from) else {
            return;
        };
        let lower = Update::decode_v1(&update).unwrap().state_vector_lower();
        let known = self.clients[to].sv();
        if lower
            .iter()
            .all(|(client, clock)| known.get(client) >= *clock)
        {
            self.clients[to].receive(&update);
        }
    }

    fn queued(&mut self, client: usize) -> Option<Vec<u8>> {
        let outbox = &self.clients[client].outbox;
        (!outbox.is_empty()).then(|| outbox[self.rng.random_range(0..outbox.len())].clone())
    }

    fn some_queued(&mut self, n: usize) -> Vec<Vec<u8>> {
        let clients: Vec<usize> = (0..n).map(|_| self.client()).collect();
        clients.into_iter().filter_map(|c| self.queued(c)).collect()
    }

    fn deliver_one(&mut self) {
        let i = self.client();
        let Some(update) = self.queued(i) else { return };
        self.tally.singles += 1;
        if self.offer(vec![update.clone()]).is_ok() {
            self.clients[i].outbox.retain(|u| *u != update);
        }
    }

    // Non-contiguous updates merged: yrs writes the gaps as Skip structs.
    fn deliver_merged(&mut self) {
        let n = self.rng.random_range(2..=4);
        let picked = self.some_queued(n);
        if picked.len() > 1 {
            self.tally.merged += 1;
            let _ = self.offer(vec![yrs::merge_updates_v1(&picked).unwrap()]);
        }
    }

    fn deliver_diffed(&mut self) {
        let i = self.client();
        let n = self.rng.random_range(1..=4);
        let mut picked: Vec<Vec<u8>> = (0..n).filter_map(|_| self.queued(i)).collect();
        if self.rng.random_bool(0.5) {
            picked.push(self.clients[i].diff(&StateVector::default()));
        }
        let Ok(merged) = yrs::merge_updates_v1(&picked) else {
            return;
        };
        if picked.is_empty() {
            return;
        }
        self.tally.diffed += 1;
        let _ = self.offer(vec![
            yrs::diff_updates_v1(&merged, &self.server.sv().encode_v1()).unwrap(),
        ]);
    }

    // Updates applied together, as `apply_all` takes a batch.
    fn deliver_batch(&mut self) {
        let n = self.rng.random_range(2..=3);
        let picked = self.some_queued(n);
        if !picked.is_empty() {
            self.tally.batches += 1;
            let _ = self.offer(picked);
        }
    }

    fn resync(&mut self) {
        let i = self.client();
        self.tally.resyncs += 1;
        let update = self.clients[i].diff(&self.server.sv());
        let _ = self.offer(vec![update]);
    }

    fn offer(&mut self, updates: Vec<Vec<u8>>) -> Result<(), Refusal> {
        self.sample(&updates);
        let refs: Vec<&[u8]> = updates.iter().map(Vec::as_slice).collect();
        self.tally.offers += 1;
        let result = self.server.offer(&refs);
        match &result {
            Ok(()) => {
                refs.iter()
                    .for_each(|u| placements(u, &mut self.tally.placed));
                self.accepted();
            }
            Err(Refusal::Missing) => self.tally.missing += 1,
            Err(r) => panic!(
                "{}: a client's update was refused: {r:?}: {}",
                self.context(),
                hexes(&refs)
            ),
        }
        result
    }

    fn accepted(&mut self) {
        self.tally.accepted += 1;
        if self.check_every > 0 && self.tally.accepted.is_multiple_of(self.check_every) {
            self.check();
        }
    }

    fn sample(&mut self, updates: &[Vec<u8>]) {
        if updates.len() != 1 || !self.rng.random_bool(self.sample_rate) {
            return;
        }
        let depths = Arc::new(self.server.depths.clone());
        let snapshot = Arc::new(self.server.snapshot());
        self.samples.push(Sample {
            depths,
            snapshot,
            update: updates[0].clone(),
        });
    }

    fn check(&mut self) {
        let seen = assert_exact(&self.server.doc, &self.server.depths, &self.context());
        self.tally.seen.add(seen);
        self.tally.checks += 1;
    }

    fn rebuild_check(&mut self) {
        let rebuilt = self.server.rebuilt();
        assert!(
            self.server.depths.agrees_with(&rebuilt),
            "{}: the index differs from its rebuild",
            self.context()
        );
        self.tally.rebuilds += 1;
    }

    /// Every client syncs with every other, then with the server: all accepted, all converged.
    fn settle(&mut self) {
        let n = self.clients.len();
        for (from, to) in (0..n)
            .flat_map(|i| (0..n).map(move |j| (i, j)))
            .filter(|(i, j)| i != j)
        {
            self.sync(from, to);
        }
        for i in 0..n {
            assert!(
                self.clients[i]
                    .doc
                    .transact()
                    .store()
                    .pending_update()
                    .is_none(),
                "client {i} still waits"
            );
            let update = self.clients[i].diff(&self.server.sv());
            self.offer(vec![update])
                .unwrap_or_else(|r| panic!("{}: settling refused {r:?}", self.context()));
        }
        assert!(
            self.clients.iter().all(|c| c.sv() == self.server.sv()),
            "{}: not converged",
            self.context()
        );
        self.check();
        self.rebuild_check();
    }
}

fn add_tally(total: &mut Tally, t: &Tally) {
    let fields = [
        (&mut total.cases, t.cases),
        (&mut total.steps, t.steps),
        (&mut total.offers, t.offers),
        (&mut total.accepted, t.accepted),
        (&mut total.missing, t.missing),
        (&mut total.singles, t.singles),
        (&mut total.merged, t.merged),
        (&mut total.diffed, t.diffed),
        (&mut total.batches, t.batches),
        (&mut total.resyncs, t.resyncs),
        (&mut total.checks, t.checks),
        (&mut total.rebuilds, t.rebuilds),
    ];
    for (sum, add) in fields {
        *sum += add;
    }
    total.seen.add(t.seen);
    t.placed
        .iter()
        .for_each(|(k, n)| *total.placed.entry(k).or_default() += n);
}

/// How each struct of an update is placed, read from yrs's own listing of the decoded update.
fn placements(update: &[u8], into: &mut BTreeMap<&'static str, usize>) {
    let listing = format!("{:?}", Update::decode_v1(update).unwrap());
    for (at, _) in listing.match_indices(", len: ") {
        let rest = listing[at + 7..].trim_start_matches(|c: char| c.is_ascii_digit());
        *into.entry(placement(rest)).or_default() += 1;
    }
    *into.entry("GC struct").or_default() += listing.matches("gc(").count();
    *into.entry("Skip struct").or_default() += listing.matches("skip(").count();
}

fn placement(rest: &str) -> &'static str {
    if rest.starts_with(", parent: <") {
        "item under an explicit parent id"
    } else if rest.starts_with(", parent: ") {
        "item under a root name"
    } else if rest.starts_with(", origin-l: ") {
        "item placed by its origin"
    } else if rest.starts_with(", origin-r: ") {
        "item placed by its right origin only"
    } else {
        "unclassified"
    }
}

fn print_tally(name: &str, t: &Tally) {
    eprintln!(
        "{name}: {} cases, {} steps; server offers {} (accepted {}, refused Missing {}; singles {}, merged with skips {}, \
         diffed against state vectors {}, batches {}, re-syncs {}); {} depth walks, {} rebuilds",
        t.cases,
        t.steps,
        t.offers,
        t.accepted,
        t.missing,
        t.singles,
        t.merged,
        t.diffed,
        t.batches,
        t.resyncs,
        t.checks,
        t.rebuilds
    );
    let s = &t.seen;
    eprintln!(
        "{name}: compared {} types, {} sequence elements (StickyIndex), {} items by clock ({} collected skipped); \
         deepest type {}",
        s.types, s.elements, s.items, s.collected, s.deepest
    );
    eprintln!("{name}: structs the server took: {:?}", t.placed);
}

// ---------------------------------------------------------------------------------------------------------------
// (1) Differential: scanner depth == yrs depth; (2) the index == the one rebuilt from a snapshot

fn case_seed(salt: u64, case: usize) -> u64 {
    base_seed() ^ salt ^ (case as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15)
}

/// (1) Random documents and delivery orders: after every update the server takes, every live type, sampled sequence
/// elements and every clock yrs holds have the depth the index gives; admitted updates never leave yrs waiting.
#[test]
fn differential_scanner_depth_matches_yrs() {
    let cases = 40 * soak();
    let total = big(move || {
        let mut total = Tally::default();
        for case in 0..cases {
            let mut w = World::new(case_seed(1, case), 2 + case % 4);
            for _ in 0..w.rng.random_range(30..90) {
                w.step();
            }
            w.settle();
            add_tally(&mut total, &w.tally);
        }
        total
    });
    print_tally("differential", &total);
    assert!(
        total.seen.deepest >= u32::from(MAX_NESTING) - 8,
        "some cases reach the bound: {}",
        total.seen.deepest
    );
    assert!(
        total.merged > 0 && total.diffed > 0 && total.batches > 0 && total.missing > 0,
        "{total:?}"
    );
    assert_eq!(
        total.placed.len(),
        6,
        "every placement and struct kind occurs: {:?}",
        total.placed
    );
}

/// (2) The index built update by update equals the one rebuilt from the snapshot, every 25 updates up to 300.
#[test]
fn index_equals_rebuilt_from_snapshot() {
    let cases = 24 * soak();
    let total = big(move || {
        let mut total = Tally::default();
        for case in 0..cases {
            let mut w = World::new(case_seed(2, case), 2 + case % 3);
            w.check_every = 0;
            let target = w.rng.random_range(1..=300);
            while w.tally.accepted < target {
                w.step();
                if w.tally.offers.is_multiple_of(25) {
                    w.rebuild_check();
                }
            }
            w.settle();
            add_tally(&mut total, &w.tally);
        }
        total
    });
    print_tally("rebuilt", &total);
}

/// One long run: 2,000 updates or more from five clients, then the index is rebuilt from the snapshot and compared.
#[test]
fn long_run_index_equals_rebuilt() {
    let target = 2_000 * soak();
    big(move || {
        let mut w = World::new(case_seed(3, 0), 5);
        w.check_every = 500;
        while w.tally.accepted < target {
            w.step();
        }
        w.settle();
        print_tally("long run", &w.tally);
        eprintln!(
            "long run: {} runs in the index, snapshot {} bytes",
            w.server.depths.runs(),
            w.server.snapshot().len()
        );
    });
}

// ---------------------------------------------------------------------------------------------------------------
// (3) Mutation fuzz on real updates

/// Real updates from random cases, each with the server it met, plus crafted deep ones against an empty server.
fn corpus(cases: usize) -> Vec<Sample> {
    let mut samples = Vec::new();
    for case in 0..cases {
        let mut w = World::new(case_seed(4, case), 2 + case % 3);
        (w.check_every, w.sample_rate) = (0, 0.3);
        for _ in 0..80 {
            w.step();
        }
        samples.append(&mut w.samples);
    }
    let (depths, snapshot) = (
        Arc::new(Depths::default()),
        Arc::new(Server::new().snapshot()),
    );
    let crafted = [
        element_chain(9, 64),
        element_chain(9, 2_000),
        update(9, 0, &[item(&At::Root("a"), ANY, &nested_any(400))]),
    ];
    samples.extend(crafted.map(|update| Sample {
        depths: Arc::clone(&depths),
        snapshot: Arc::clone(&snapshot),
        update,
    }));
    samples
}

const HUGE: [&[u8]; 4] = [
    &[0xff, 0xff, 0xff, 0xff, 0x0f],
    &[0x80, 0x80, 0x80, 0x80, 0x08],
    &[0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f],
    &[0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01],
];
const INTERESTING: [u8; 14] = [0, 1, 2, 0x7f, 0x80, 0xff, 4, 7, 8, 9, 10, 0x87, 117, 118];

fn mutate(rng: &mut SmallRng, bytes: &[u8], other: &[u8]) -> Vec<u8> {
    let mut b = bytes.to_vec();
    let times = if rng.random_bool(0.6) {
        1
    } else {
        rng.random_range(2..=4)
    };
    for _ in 0..times {
        mutate_once(rng, &mut b, other);
    }
    b
}

// Bit flips, truncation, inserted / deleted bytes, a splice of two updates, huge varints, trailing bytes.
fn mutate_once(rng: &mut SmallRng, b: &mut Vec<u8>, other: &[u8]) {
    let at = rng.random_range(0..=b.len());
    let junk: Vec<u8> = (0..rng.random_range(1..8)).map(|_| rng.random()).collect();
    match rng.random_range(0..8) {
        0 => flip(rng, b),
        1 => b.truncate(at),
        2 => drop(b.splice(at..at, junk)),
        3 => drop(b.drain(at..(at + junk.len()).min(b.len()))),
        4 => {
            b.truncate(at);
            b.extend_from_slice(&other[rng.random_range(0..=other.len())..]);
        }
        5 => drop(b.splice(
            at..(at + 1).min(b.len()),
            HUGE[rng.random_range(0..HUGE.len())].iter().copied(),
        )),
        6 => b.extend(junk),
        _ => set_byte(rng, b),
    }
}

fn flip(rng: &mut SmallRng, b: &mut [u8]) {
    for _ in 0..rng.random_range(1..4) {
        if let Some(i) = (!b.is_empty()).then(|| rng.random_range(0..b.len())) {
            b[i] ^= 1 << rng.random_range(0..8);
        }
    }
}

fn set_byte(rng: &mut SmallRng, b: &mut [u8]) {
    if !b.is_empty() {
        let i = rng.random_range(0..b.len());
        b[i] = INTERESTING[rng.random_range(0..INTERESTING.len())];
    }
}

/// What yrs did with an update the scanner admitted.
#[derive(Debug)]
enum Verdict {
    Applied { over: Option<String> },
    InvalidParent,
    YrsMiscounts,
    DecodeFailed(String),
    Pending,
    RecordRefused(Refusal, String),
    Shallower(String),
    Panicked(String),
}

impl Verdict {
    fn label(&self) -> &'static str {
        match self {
            Verdict::Applied { over: None } => "applied, depths exact",
            Verdict::Applied { over: Some(_) } => "applied, index deeper than yrs somewhere",
            Verdict::InvalidParent => "yrs InvalidParent error (parent is not a type)",
            Verdict::YrsMiscounts => {
                "PROBLEM yrs split a surrogate pair and now encodes its clocks wrong"
            }
            Verdict::DecodeFailed(_) => "PROBLEM yrs decode failed",
            Verdict::Pending => "PROBLEM yrs left it pending",
            Verdict::RecordRefused(..) => "PROBLEM produced update refused",
            Verdict::Shallower(_) => "PROBLEM index shallower than yrs",
            Verdict::Panicked(_) => "PROBLEM yrs or the walk panicked",
        }
    }

    fn detail(&self) -> String {
        match self {
            Verdict::DecodeFailed(why) | Verdict::Shallower(why) | Verdict::Panicked(why) => {
                why.clone()
            }
            Verdict::Applied { over: Some(why) } => why.clone(),
            Verdict::RecordRefused(r, produced) => format!("{r:?}, produced {produced}"),
            _ => String::new(),
        }
    }
}

fn verify(s: &Sample, bytes: &[u8]) -> Verdict {
    catch_unwind(AssertUnwindSafe(|| applied(s, bytes))).unwrap_or_else(|e| {
        let msg = e
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| e.downcast_ref::<&str>().map(|m| m.to_string()));
        Verdict::Panicked(msg.unwrap_or_default())
    })
}

// On a copy of the sample's server, as the room would: decode, apply, record what yrs produced, compare depths.
fn applied(s: &Sample, bytes: &[u8]) -> Verdict {
    if let Err(e) = Update::decode_v1(bytes) {
        return Verdict::DecodeFailed(e.to_string());
    }
    let mut server = Server::load(Some(&s.snapshot), (*s.depths).clone());
    match server.apply(&[bytes]) {
        Err(UpdateError::InvalidParent(..)) => return Verdict::InvalidParent,
        Ok(true) => return Verdict::Pending,
        Ok(false) => {}
    }
    if !encodes_its_own_clocks(&server) {
        return Verdict::YrsMiscounts;
    }
    if let Err((r, produced)) = server.record_produced() {
        return Verdict::RecordRefused(r, hex::encode(produced));
    }
    let (seen, first) = check(&server.doc, &server.depths);
    match seen.under {
        0 => Verdict::Applied { over: first },
        _ => Verdict::Shallower(first.unwrap_or_default()),
    }
}

/// Whether yrs's own snapshot lists every clock its state vector claims (a surrogate pair split breaks this).
fn encodes_its_own_clocks(server: &Server) -> bool {
    Update::decode_v1(&server.snapshot())
        .unwrap()
        .state_vector()
        == server.sv()
}

fn reason(r: &Refusal) -> String {
    match r {
        Refusal::TooDeep { .. } => "TooDeep".into(),
        Refusal::Unsupported(what) => format!("Unsupported({what})"),
        Refusal::Malformed(why) => format!("Malformed({why})"),
        Refusal::Missing => "Missing".into(),
        Refusal::TableTooLarge(attr) => format!("TableTooLarge({attr})"),
    }
}

#[derive(Debug, Default)]
struct Fuzz {
    cases: usize,
    accepted: usize,
    refused: BTreeMap<String, usize>,
    verdicts: BTreeMap<&'static str, usize>,
    problems: Vec<String>,
    examples: BTreeMap<&'static str, String>,
    max_ns_per_byte: f64,
    max_ns_per_byte_1k: f64,
    max_ns: u128,
}

impl Fuzz {
    fn scan(
        &mut self,
        scanner: &Scanner,
        depths: &Arc<Depths>,
        bytes: &[u8],
    ) -> Result<(), Refusal> {
        let p = scanner.bounded(depths, bytes);
        self.time(&p, bytes.len());
        p.result
    }

    fn time(&mut self, p: &Probe, len: usize) {
        let per_byte = p.ns as f64 / len.max(1) as f64;
        self.max_ns_per_byte = self.max_ns_per_byte.max(per_byte);
        if len >= 1024 {
            self.max_ns_per_byte_1k = self.max_ns_per_byte_1k.max(per_byte);
        }
        self.max_ns = self.max_ns.max(p.ns);
    }

    fn case(&mut self, scanner: &Scanner, s: &Sample, bytes: &[u8]) {
        self.cases += 1;
        match self.scan(scanner, &s.depths, bytes) {
            Err(r) => *self.refused.entry(reason(&r)).or_default() += 1,
            Ok(()) => self.admitted(s, bytes),
        }
    }

    fn admitted(&mut self, s: &Sample, bytes: &[u8]) {
        self.accepted += 1;
        let verdict = verify(s, bytes);
        *self.verdicts.entry(verdict.label()).or_default() += 1;
        if !matches!(verdict, Verdict::Applied { over: None }) {
            let example = format!("{} {}", verdict.detail(), hex::encode(bytes));
            self.examples.entry(verdict.label()).or_insert(example);
        }
        if verdict.label().starts_with("PROBLEM") {
            let base = hex::encode(s.snapshot.as_slice());
            self.problems.push(format!(
                "{}: {}\nupdate {}\nsnapshot {base}",
                verdict.label(),
                verdict.detail(),
                hex::encode(bytes)
            ));
        }
    }
}

/// (3) Real updates, mutated: the scanner never panics, stays linear (best of three, retried under load), runs on a
/// 64 KiB stack, and whatever it admits yrs decodes and applies in full, never deeper than the index says.
#[test]
fn mutation_fuzz() {
    let cases = 3_000 * soak();
    let fuzz = big(move || {
        let samples = corpus(10);
        let scanner = Scanner::start();
        let mut rng = SmallRng::seed_from_u64(case_seed(5, 0));
        let mut fuzz = Fuzz::default();
        let deep = [
            update(9, 0, &[item(&At::Root("a"), ANY, &nested_any(1_000_000))]),
            element_chain(9, 100_000),
        ];
        for bytes in &deep {
            fuzz.case(&scanner, &samples[samples.len() - 1], bytes);
        }
        for _ in 0..cases {
            let s = &samples[rng.random_range(0..samples.len())];
            let other = &samples[rng.random_range(0..samples.len())].update;
            fuzz.case(&scanner, s, &mutate(&mut rng, &s.update, other));
        }
        eprintln!("fuzz corpus: {} real and crafted updates", samples.len());
        fuzz
    });
    eprintln!(
        "fuzz: {} cases, {} admitted, refused {:?}",
        fuzz.cases, fuzz.accepted, fuzz.refused
    );
    eprintln!("fuzz: admitted -> {:?}", fuzz.verdicts);
    fuzz.examples
        .iter()
        .for_each(|(what, bytes)| eprintln!("fuzz: first {what}: {bytes}"));
    eprintln!(
        "fuzz: max {:.0} ns/byte over all cases, {:.0} ns/byte over cases of 1 KiB or more, slowest scan {} µs",
        fuzz.max_ns_per_byte,
        fuzz.max_ns_per_byte_1k,
        fuzz.max_ns / 1000
    );
    assert!(
        fuzz.problems.is_empty(),
        "{} problems:\n{}",
        fuzz.problems.len(),
        fuzz.problems.join("\n")
    );
}
