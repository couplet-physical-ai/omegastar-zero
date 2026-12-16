//! The lib0-v1 update format exactly as yrs 0.28's `Update::decode` reads it, read with loops instead of recursion,
//! so a hostile update is measured before yrs (whose value decoding and deletes recurse) ever sees it.

use std::collections::HashSet;
use std::ops::{Deref, DerefMut};

use yrs::block::{
    BLOCK_GC_REF_NUMBER, BLOCK_SKIP_REF_NUMBER, HAS_ORIGIN, HAS_PARENT_SUB, HAS_RIGHT_ORIGIN,
};
use yrs::encoding::read::Read as _;
use yrs::types::{
    TYPE_REFS_ARRAY, TYPE_REFS_MAP, TYPE_REFS_TEXT, TYPE_REFS_XML_ELEMENT, TYPE_REFS_XML_FRAGMENT,
    TYPE_REFS_XML_HOOK, TYPE_REFS_XML_TEXT,
};
use yrs::updates::decoder::{Decoder as _, DecoderV1};

use super::{MAX_VALUE_DEPTH, Refusal};
use yrs::Any;

/// `(client, clock)` of one element.
pub(super) type Id = (u64, u32);

/// Yjs client ids are 53-bit numbers; yrs silently drops higher bits, so they are refused.
const CLIENT_LIMIT: u64 = 1 << 53;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Parent {
    /// A root type, by name
    Root,
    /// The shared type that item `Id` holds
    Of(Id),
    /// The parent of the item's origin (or right origin)
    Inherited,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Gc,
    Skip,
    Item {
        is_type: bool,
        origin: Option<Id>,
        right: Option<Id>,
        parent: Parent,
        key: Option<SpanKey>,
        value: SpanValue,
    },
}

/// A table cell attribute whose value docs rooms bound (`colspan`, `rowspan`), when an item names it as its key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SpanKey {
    Col,
    Row,
}

impl SpanKey {
    fn of(key: &str) -> Option<Self> {
        match key {
            "colspan" => Some(Self::Col),
            "rowspan" => Some(Self::Row),
            _ => None,
        }
    }

    /// The largest span the editor and docs-model accept (they share these numbers).
    pub(super) fn max(self) -> i64 {
        match self {
            Self::Col => 1000,
            Self::Row => 65534,
        }
    }

    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Col => "colspan",
            Self::Row => "rowspan",
        }
    }
}

/// An item's content read as a span value: whole numbers from `.0` to `.1`, deleted content, or anything else.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SpanValue {
    Whole(i64, i64),
    Gone,
    Other,
}

impl SpanValue {
    fn and(self, next: SpanValue) -> SpanValue {
        match (self, next) {
            (Self::Whole(a, b), Self::Whole(c, d)) => Self::Whole(a.min(c), b.max(d)),
            (Self::Gone, v) | (v, Self::Gone) => v,
            _ => Self::Other,
        }
    }
}

/// One struct of an update: `len` clocks of `client` from `clock`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Struct {
    pub client: u64,
    pub clock: u32,
    pub len: u32,
    pub kind: Kind,
}

impl Struct {
    pub(super) fn end(&self) -> u32 {
        self.clock + self.len
    }
}

/// The update's decoder, and whether a JS bigint value (lib0 `Any` tag 122) is refused.
/// yrs reads it as the same integer, so the docs model could not tell.
/// New updates to docs rooms refuse it anywhere in a value.
struct D<'a> {
    d: DecoderV1<'a>,
    no_bigint: bool,
}

impl<'a> Deref for D<'a> {
    type Target = DecoderV1<'a>;
    fn deref(&self) -> &Self::Target {
        &self.d
    }
}

impl DerefMut for D<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.d
    }
}

fn bad<E>(_: E) -> Refusal {
    Refusal::Malformed("unreadable update")
}

/// Every struct of a whole lib0-v1 update; anything yrs could not read, or would read past, is refused.
/// With `no_bigint`, a bigint value anywhere is refused too.
#[expect(
    clippy::fn_params_excessive_bools,
    clippy::match_bool,
    reason = "ported verbatim from Folio; the flags mirror the y-protocol bits; ported verbatim from Folio"
)]
pub(super) fn read(bytes: &[u8], no_bigint: bool) -> Result<Vec<Struct>, Refusal> {
    let mut d = D {
        d: DecoderV1::from(bytes),
        no_bigint,
    };
    let clients: u32 = d.read_var().map_err(bad)?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for _ in 0..clients {
        read_client(&mut d, &mut out, &mut seen)?;
    }
    read_delete_set(&mut d)?;
    match d.read_to_end().map_err(bad)?.is_empty() {
        true => Ok(out),
        false => Err(Refusal::Malformed("trailing bytes after the update")),
    }
}

fn read_client(
    d: &mut D<'_>,
    out: &mut Vec<Struct>,
    seen: &mut HashSet<u64>,
) -> Result<(), Refusal> {
    let blocks: u32 = d.read_var().map_err(bad)?;
    let client = client_id(d)?;
    let clock: u32 = d.read_var().map_err(bad)?;
    if !seen.insert(client) {
        return Err(Refusal::Malformed("a client listed twice"));
    }
    match read_blocks(d, out, (client, clock), blocks)? {
        0 => Err(Refusal::Malformed("a client listed without a block")),
        _ => Ok(()),
    }
}

// yrs keeps a client's list even when it reads no block into it, or only empty items.
// It then unwraps that list's first block when trimming what the document has, so such a client is refused.
// Returns the blocks yrs keeps.
fn read_blocks(
    d: &mut D<'_>,
    out: &mut Vec<Struct>,
    (client, mut clock): Id,
    blocks: u32,
) -> Result<u32, Refusal> {
    let mut kept = 0;
    for _ in 0..blocks {
        let Some((len, kind)) = read_struct(d)? else {
            continue;
        };
        kept += 1;
        if len > 0 {
            out.push(Struct {
                client,
                clock,
                len,
                kind,
            });
        }
        clock = clock
            .checked_add(len)
            .ok_or(Refusal::Malformed("clock overflow"))?;
    }
    Ok(kept)
}

#[expect(clippy::match_bool, reason = "ported verbatim from Folio")]
fn client_id(d: &mut D<'_>) -> Result<u64, Refusal> {
    let client: u64 = d.read_var().map_err(bad)?;
    match client < CLIENT_LIMIT {
        true => Ok(client),
        false => Err(Refusal::Malformed("client id over 53 bits")),
    }
}

fn read_id(d: &mut D<'_>) -> Result<Id, Refusal> {
    let client = client_id(d)?;
    Ok((client, d.read_var().map_err(bad)?))
}

// Empty items are dropped by yrs; empty GC and skip blocks change nothing, so the caller drops them too.
fn read_struct(d: &mut D<'_>) -> Result<Option<(u32, Kind)>, Refusal> {
    match d.read_info().map_err(bad)? {
        BLOCK_SKIP_REF_NUMBER => Ok(Some((d.read_var().map_err(bad)?, Kind::Skip))),
        BLOCK_GC_REF_NUMBER => Ok(Some((d.read_len().map_err(bad)?, Kind::Gc))),
        info => read_item(d, info).map(|(len, kind)| (len > 0).then_some((len, kind))),
    }
}

#[expect(clippy::match_bool, reason = "ported verbatim from Folio")]
fn read_item(d: &mut D<'_>, info: u8) -> Result<(u32, Kind), Refusal> {
    let origin = (info & HAS_ORIGIN != 0).then(|| read_id(d)).transpose()?;
    let right = (info & HAS_RIGHT_ORIGIN != 0)
        .then(|| read_id(d))
        .transpose()?;
    let (parent, key) = match origin.is_none() && right.is_none() {
        true => read_parent(d, info)?,
        false => (Parent::Inherited, None),
    };
    let (len, is_type, value) = read_content(d, info & 0b1111)?;
    Ok((
        len,
        Kind::Item {
            is_type,
            origin,
            right,
            parent,
            key,
            value,
        },
    ))
}

#[expect(clippy::match_bool, reason = "ported verbatim from Folio")]
fn read_parent(d: &mut D<'_>, info: u8) -> Result<(Parent, Option<SpanKey>), Refusal> {
    let parent = match d.read_parent_info().map_err(bad)? {
        true => d.read_string().map(|_| Parent::Root).map_err(bad)?,
        false => Parent::Of(read_id(d)?),
    };
    let key = match info & HAS_PARENT_SUB != 0 {
        true => SpanKey::of(d.read_string().map_err(bad)?),
        false => None,
    };
    Ok((parent, key))
}

// (clock length, is a shared type, as a span value) of one item's content, per yrs's `ItemContent::decode`.
fn read_content(d: &mut D<'_>, content: u8) -> Result<(u32, bool, SpanValue), Refusal> {
    let other = |(len, is_type)| (len, is_type, SpanValue::Other);
    match content {
        1 => Ok((d.read_len().map_err(bad)?, false, SpanValue::Gone)),
        2 => json_strings(d).map(other),
        4 => d
            .read_string()
            .map_err(bad)
            .and_then(utf16_len)
            .map(|n| (n, false, SpanValue::Other)),
        7 => read_type(d).map(|()| (1, true, SpanValue::Other)),
        8 => any_values(d),
        9 => Err(Refusal::Unsupported("subdocuments")),
        other => one_value(d, other).map(|()| (1, false, SpanValue::Other)),
    }
}

// Binary, embed and format content: one clock each.
fn one_value(d: &mut D<'_>, content: u8) -> Result<(), Refusal> {
    match content {
        3 => d.read_buf().map(|_| ()).map_err(bad),
        5 => json_value(d),
        6 => d.read_key().map_err(bad).and_then(|_| json_value(d)),
        _ => Err(Refusal::Malformed("unknown content")),
    }
}

// An embed or format value (JSON text): nested too deep is a depth refusal, like any other value.
fn json_value(d: &mut D<'_>) -> Result<(), Refusal> {
    let text = d.read_string().map_err(bad)?;
    let depth = json_depth(text);
    if depth >= MAX_VALUE_DEPTH {
        return Err(Refusal::TooDeep { depth });
    }
    Any::from_json(text).map(|_| ()).map_err(bad)
}

// Brackets open at once outside strings; serde_json, which yrs parses these with, stops at 128.
fn json_depth(text: &str) -> usize {
    let (mut depth, mut max, mut in_string, mut escaped) = (0usize, 0usize, false, false);
    for b in text.bytes() {
        if in_string {
            (in_string, escaped) = string_byte(b, escaped);
            continue;
        }
        match b {
            b'[' | b'{' => {
                depth += 1;
                max = max.max(depth);
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            b'"' => in_string = true,
            _ => {}
        }
    }
    max
}

// One byte inside a JSON string: (still inside, the next byte is escaped).
#[expect(
    clippy::fn_params_excessive_bools,
    clippy::match_same_arms,
    reason = "ported verbatim from Folio; the flags mirror the y-protocol bits; arms kept apart to name each case"
)]
fn string_byte(b: u8, escaped: bool) -> (bool, bool) {
    match (escaped, b) {
        (true, _) => (true, false),
        (false, b'\\') => (true, true),
        (false, b'"') => (false, false),
        _ => (true, false),
    }
}

fn utf16_len(s: &str) -> Result<u32, Refusal> {
    u32::try_from(s.encode_utf16().count()).map_err(bad)
}

// yrs reads `len + 1` strings for JSON content after reserving `len as i32 as usize` slots, which fails when `len`
// overflows an i32: mirrored exactly.
#[expect(
    clippy::as_conversions,
    clippy::cast_possible_wrap,
    reason = "checked lossless here, ported verbatim from Folio; checked in range just before"
)]
fn json_strings(d: &mut D<'_>) -> Result<(u32, bool), Refusal> {
    let mut remaining = d.read_len().map_err(bad)? as i32;
    if remaining < 0 {
        return Err(Refusal::Malformed("JSON content longer than yrs reserves"));
    }
    let mut n = 0u32;
    while remaining >= 0 {
        d.read_string().map_err(bad)?;
        n += 1;
        remaining -= 1;
    }
    Ok((n, false))
}

fn read_type(d: &mut D<'_>) -> Result<(), Refusal> {
    match d.read_type_ref().map_err(bad)? {
        TYPE_REFS_XML_ELEMENT => d.read_key().map(|_| ()).map_err(bad),
        TYPE_REFS_ARRAY
        | TYPE_REFS_MAP
        | TYPE_REFS_TEXT
        | TYPE_REFS_XML_FRAGMENT
        | TYPE_REFS_XML_HOOK
        | TYPE_REFS_XML_TEXT => Ok(()),
        7 | 9 | 15 => Err(Refusal::Unsupported(
            "weak links, subdocuments and undefined types",
        )),
        _ => Err(Refusal::Malformed("unknown shared type")),
    }
}

fn any_values(d: &mut D<'_>) -> Result<(u32, bool, SpanValue), Refusal> {
    let n = d.read_len().map_err(bad)?;
    let mut value = SpanValue::Gone;
    for _ in 0..n {
        value = value.and(skip_any(d)?);
    }
    Ok((n, false, value))
}

/// An open array or map: values still to read, and whether each is preceded by its key.
struct Open {
    left: usize,
    keyed: bool,
}

// One `Any` value (yrs `Any::decode`), nested arrays and maps on an explicit stack bounded by MAX_VALUE_DEPTH;
// returns it as a span value (a whole number, else `Other`).
fn skip_any(d: &mut D<'_>) -> Result<SpanValue, Refusal> {
    let tag = d.read_u8().map_err(bad)?;
    let Some(level) = open_level(d, tag)? else {
        return scalar(d, tag);
    };
    let mut open = vec![level];
    while let Some(top) = open.last_mut() {
        if top.left == 0 {
            open.pop();
            continue;
        }
        top.left -= 1;
        let Some(level) = next_value(d, top.keyed)? else {
            continue;
        };
        if open.len() >= MAX_VALUE_DEPTH {
            return Err(Refusal::TooDeep {
                depth: open.len() + 1,
            });
        }
        open.push(level);
    }
    Ok(SpanValue::Other)
}

// The next value of an open array or map: read whole when a scalar, else the level it opens.
#[expect(
    clippy::fn_params_excessive_bools,
    reason = "ported verbatim from Folio; the flags mirror the y-protocol bits"
)]
fn next_value(d: &mut D<'_>, keyed: bool) -> Result<Option<Open>, Refusal> {
    if keyed {
        d.read_string().map_err(bad)?;
    }
    let tag = d.read_u8().map_err(bad)?;
    match open_level(d, tag)? {
        Some(level) => Ok(Some(level)),
        None => scalar(d, tag).map(|_| None),
    }
}

fn open_level(d: &mut D<'_>, tag: u8) -> Result<Option<Open>, Refusal> {
    match tag {
        118 => Ok(Some(Open {
            left: d.read_var().map_err(bad)?,
            keyed: true,
        })),
        117 => Ok(Some(Open {
            left: d.read_var().map_err(bad)?,
            keyed: false,
        })),
        _ => Ok(None),
    }
}

// One scalar value; numbers are kept as span values (JS `Number.isInteger`: a finite float with no fraction).
fn scalar(d: &mut D<'_>, tag: u8) -> Result<SpanValue, Refusal> {
    let read = match tag {
        127 | 126 | 121 | 120 => Ok(SpanValue::Other),
        125 => d.read_var::<i64>().map(|n| SpanValue::Whole(n, n)),
        124 => d.read_f32().map(|f| whole(f64::from(f))),
        123 => d.read_f64().map(whole),
        122 if d.no_bigint => return Err(Refusal::Unsupported("bigint values")),
        122 => d.read_i64().map(|n| SpanValue::Whole(n, n)),
        119 => d.read_string().map(|_| SpanValue::Other),
        116 => d.read_buf().map(|_| SpanValue::Other),
        _ => return Err(Refusal::Malformed("unknown value tag")),
    };
    read.map_err(bad)
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    reason = "checked lossless here, ported verbatim from Folio; checked in range just before"
)]
fn whole(f: f64) -> SpanValue {
    let fits = f.is_finite() && f.fract() == 0.0 && f.abs() < 9.0e18;
    if fits {
        SpanValue::Whole(f as i64, f as i64)
    } else {
        SpanValue::Other
    }
}

fn read_delete_set(d: &mut D<'_>) -> Result<(), Refusal> {
    let clients: u32 = d.read_var().map_err(bad)?;
    for _ in 0..clients {
        client_id(d)?;
        let ranges: u32 = d.read_var().map_err(bad)?;
        for _ in 0..ranges {
            let clock = d.read_ds_clock().map_err(bad)?;
            clock
                .checked_add(d.read_ds_len().map_err(bad)?)
                .ok_or(Refusal::Malformed("delete range overflow"))?;
        }
    }
    Ok(())
}
