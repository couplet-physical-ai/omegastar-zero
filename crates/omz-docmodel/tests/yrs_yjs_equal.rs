// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Patched yrs (vendor/yrs) against real Yjs 13.6.33 where text is split inside a UTF-16 surrogate pair. Fixtures:
//! `tests/yjs_surrogate` (`case_*.json` from its `gen.mjs`; `split-fixtures.json` from docs-qa).
#![expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    reason = "the Yjs wire format reads small varints into u8/u32 fields"
)]
#![expect(
    clippy::similar_names,
    reason = "a and b name the two ends of a delete range"
)]
#![expect(
    clippy::wildcard_enum_match_arm,
    reason = "every other yrs value is printed with Debug for the report"
)]
#![expect(
    clippy::case_sensitive_file_extension_comparisons,
    reason = "fixture names are generated lower-case"
)]
#![expect(
    clippy::unwrap_in_result,
    clippy::let_underscore_must_use,
    let_underscore_drop,
    reason = "the driver thread reports a lost receiver by timing out, not by the send result"
)]
#[cfg(test)]
mod tests {

    use std::any::Any as AnyValue;
    use std::cell::{Cell, RefCell};
    use std::collections::{BTreeMap, BTreeSet};
    use std::panic::{self, AssertUnwindSafe};
    use std::path::{Path, PathBuf};
    use std::sync::mpsc;
    use std::time::Duration;
    use std::{fs, thread};

    use serde_json::{Value, json};
    use yrs::encoding::read::Read;
    use yrs::types::text::YChange;
    use yrs::types::{Attrs, ToJson};
    use yrs::updates::decoder::{Decode, Decoder, DecoderV1};
    use yrs::updates::encoder::Encode;
    use yrs::{
        Any, ClientID, Doc, GetString, OffsetKind, Options, Out, ReadTxn, StateVector, Text,
        Transact, Update,
    };

    const STACK: usize = 256 << 20;
    const JOB_TIMEOUT: Duration = Duration::from_secs(600);
    const RELOAD_CLIENT: u64 = 0x1f_ffff;
    const SPLIT_PEER: u64 = 3;
    const MODES: [(&str, OffsetKind); 2] =
        [("bytes", OffsetKind::Bytes), ("utf16", OffsetKind::Utf16)];

    // The offset kind of every yrs doc a job builds: Bytes is yrs's default and what the server uses (`Doc::new()`).
    thread_local! {
        static OFFSETS: Cell<OffsetKind> = const { Cell::new(OffsetKind::Bytes) };
        static WRONG_LEN: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    }

    // ---- canonical decode: every struct exploded into one unit per clock, so struct boundaries do not matter ----

    type Id = (u64, u32);

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum Piece {
        Deleted,
        Code(u16),
        Value(String),
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum Unit {
        Gc,
        Skip,
        Item {
            origin: Option<Id>,
            right: Option<Id>,
            parent: Option<String>,
            piece: Piece,
        },
    }

    #[derive(Debug, Default, PartialEq, Eq)]
    struct Canon {
        units: BTreeMap<Id, Unit>,
        deletes: BTreeMap<u64, Vec<(u32, u32)>>,
    }

    fn canon(update: &[u8]) -> Canon {
        let mut d = DecoderV1::from(update);
        let mut c = Canon::default();
        let clients: u32 = d.read_var().unwrap();
        for _ in 0..clients {
            read_client_structs(&mut d, &mut c);
        }
        read_deletes(&mut d, &mut c);
        c
    }

    fn read_client_structs(d: &mut DecoderV1<'_>, c: &mut Canon) {
        let structs: u32 = d.read_var().unwrap();
        let client = d.read_client().unwrap().get();
        let mut clock: u32 = d.read_var().unwrap();
        for _ in 0..structs {
            let units = read_struct(d, (client, clock));
            for unit in units {
                c.units.insert((client, clock), unit);
                clock += 1;
            }
        }
    }

    fn read_struct(d: &mut DecoderV1<'_>, id: Id) -> Vec<Unit> {
        let info = d.read_info().unwrap();
        match info & 0x1f {
            0 => vec![Unit::Gc; d.read_len().unwrap() as usize],
            10 => vec![Unit::Skip; d.read_var::<u32>().unwrap() as usize],
            _ => read_item(d, id, info),
        }
    }

    // Unit i > 0 of an item has the previous clock as origin and no parent info, exactly as if encoded on its own.
    fn read_item(d: &mut DecoderV1<'_>, id: Id, info: u8) -> Vec<Unit> {
        let origin = (info & 0x80 != 0).then(|| read_id(d));
        let right = (info & 0x40 != 0).then(|| read_id(d));
        let parent = (info & 0xc0 == 0).then(|| read_parent(d, info));
        let pieces = read_content(d, info & 0x1f);
        let unit = |(i, piece): (usize, Piece)| {
            let i = i as u32;
            let origin = if i == 0 {
                origin
            } else {
                Some((id.0, id.1 + i - 1))
            };
            Unit::Item {
                origin,
                right,
                parent: parent.clone().filter(|_| i == 0),
                piece,
            }
        };
        pieces.into_iter().enumerate().map(unit).collect()
    }

    fn read_id(d: &mut DecoderV1<'_>) -> Id {
        let id = d.read_left_id().unwrap();
        (id.client.get(), id.clock)
    }

    fn read_parent(d: &mut DecoderV1<'_>, info: u8) -> String {
        let parent = if d.read_parent_info().unwrap() {
            format!("root {}", d.read_string().unwrap())
        } else {
            format!("item {:?}", read_id(d))
        };
        if info & 0x20 == 0 {
            return parent;
        }
        format!("{parent} sub {}", d.read_string().unwrap())
    }

    fn read_content(d: &mut DecoderV1<'_>, kind: u8) -> Vec<Piece> {
        match kind {
            1 => vec![Piece::Deleted; d.read_len().unwrap() as usize],
            4 => d
                .read_string()
                .unwrap()
                .encode_utf16()
                .map(Piece::Code)
                .collect(),
            2 => (0..d.read_len().unwrap())
                .map(|_| value("json", d.read_string().unwrap()))
                .collect(),
            8 => (0..d.read_len().unwrap())
                .map(|_| value("any", &json_of(&d.read_any().unwrap())))
                .collect(),
            _ => vec![read_single(d, kind)],
        }
    }

    fn read_single(d: &mut DecoderV1<'_>, kind: u8) -> Piece {
        match kind {
            3 => value("binary", &hex::encode(d.read_buf().unwrap())),
            5 => value("embed", &json_of(&d.read_json().unwrap())),
            6 => {
                let key = d.read_key().unwrap();
                value(
                    "format",
                    &format!("{key}={}", json_of(&d.read_json().unwrap())),
                )
            }
            7 => {
                let type_ref = d.read_type_ref().unwrap();
                let name = if matches!(type_ref, 3 | 5) {
                    d.read_key().unwrap().to_string()
                } else {
                    String::new()
                };
                value("type", &format!("{type_ref} {name}"))
            }
            9 => {
                let guid = d.read_string().unwrap().to_owned();
                value(
                    "doc",
                    &format!("{guid} {}", json_of(&d.read_any().unwrap())),
                )
            }
            other => panic!("unknown item content ref {other}"),
        }
    }

    fn value(kind: &str, v: &str) -> Piece {
        Piece::Value(format!("{kind} {v}"))
    }

    fn read_deletes(d: &mut DecoderV1<'_>, c: &mut Canon) {
        let clients: u32 = d.read_var().unwrap();
        for _ in 0..clients {
            let client: u64 = d.read_var().unwrap();
            let ranges: u32 = d.read_var().unwrap();
            let list = c.deletes.entry(client).or_default();
            for _ in 0..ranges {
                let clock = d.read_ds_clock().unwrap();
                list.push((clock, clock + d.read_ds_len().unwrap()));
            }
        }
        c.deletes.values_mut().for_each(merge_ranges);
        c.deletes.retain(|_, list| !list.is_empty());
    }

    fn merge_ranges(list: &mut Vec<(u32, u32)>) {
        list.retain(|(a, b)| a < b);
        list.sort_unstable();
        let mut out: Vec<(u32, u32)> = Vec::new();
        for &(a, b) in list.iter() {
            match out.last_mut() {
                Some(last) if a <= last.1 => last.1 = last.1.max(b),
                _ => out.push((a, b)),
            }
        }
        *list = out;
    }

    fn first_difference(a: &Canon, b: &Canon) -> Option<String> {
        if a.deletes != b.deletes {
            return Some(format!(
                "delete set: yrs {:?} vs yjs {:?}",
                a.deletes, b.deletes
            ));
        }
        let keys: BTreeSet<&Id> = a.units.keys().chain(b.units.keys()).collect();
        let at = keys
            .into_iter()
            .find(|k| a.units.get(k) != b.units.get(k))?;
        Some(format!(
            "clock {at:?}: yrs {:?} vs yjs {:?}",
            a.units.get(at),
            b.units.get(at)
        ))
    }

    // ---- byte-equality tally (reported) and the decoded-equality assertion ----

    #[derive(Debug, Default, Clone, Copy)]
    struct Count {
        byte_equal: usize,
        total: usize,
    }

    #[derive(Debug, Default)]
    struct Tally(BTreeMap<&'static str, Count>);

    impl Tally {
        fn note(&mut self, kind: &'static str, yrs: &[u8], js: &[u8]) {
            let c = self.0.entry(kind).or_default();
            c.total += 1;
            c.byte_equal += usize::from(yrs == js);
        }

        fn add(&mut self, other: &Tally) {
            for (kind, c) in &other.0 {
                let mine = self.0.entry(kind).or_default();
                mine.byte_equal += c.byte_equal;
                mine.total += c.total;
            }
        }
    }

    fn assert_decoded_eq(kind: &'static str, yrs: &[u8], js: &[u8], ctx: &str, tally: &mut Tally) {
        tally.note(kind, yrs, js);
        if let Some(diff) = first_difference(&canon(yrs), &canon(js)) {
            panic!("{ctx}: {kind} differs from yjs once decoded: {diff}");
        }
    }

    // ---- yrs docs and what they read ----

    fn new_doc(client: u64) -> Doc {
        let offset_kind = OFFSETS.with(Cell::get);
        Doc::with_options(Options {
            client_id: ClientID::new(client),
            offset_kind,
            ..Options::default()
        })
    }

    fn apply(doc: &Doc, update: &[u8]) {
        let update = Update::decode_v1(update).unwrap();
        doc.transact_mut().apply_update(update).unwrap();
    }

    fn full_state(doc: &Doc) -> Vec<u8> {
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    fn sv_map(sv: &StateVector) -> BTreeMap<u64, u32> {
        sv.iter()
            .filter(|(_, k)| **k > 0)
            .map(|(c, k)| (c.get(), *k))
            .collect()
    }

    fn json_of(any: &Any) -> String {
        let mut s = String::new();
        any.to_json(&mut s);
        s
    }

    fn parse(s: &str) -> Value {
        serde_json::from_str(s).unwrap()
    }

    fn unhex(s: &str) -> Vec<u8> {
        hex::decode(s).unwrap()
    }

    fn s(v: &Value) -> &str {
        v.as_str()
            .unwrap_or_else(|| panic!("expected a string, got {v}"))
    }

    fn arr(v: &Value) -> &[Value] {
        v.as_array().map_or(&[], Vec::as_slice)
    }

    fn lossy(utf16_hex: &str) -> String {
        let units: Vec<u16> = unhex(utf16_hex)
            .chunks(2)
            .map(|b| u16::from_be_bytes([b[0], b[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    }

    #[derive(Debug, Default)]
    struct View {
        text: String,
        len: Option<u32>,
        delta: Option<Value>,
        json: Option<Value>,
    }

    fn yrs_view(doc: &Doc, name: &str, kind: &str) -> View {
        match kind {
            "text" => text_view(doc, name),
            "xml" => {
                let x = doc.get_or_insert_xml_fragment(name);
                View {
                    text: x.get_string(&doc.transact()),
                    ..View::default()
                }
            }
            "map" => {
                let m = doc.get_or_insert_map(name);
                View {
                    json: Some(parse(&json_of(&m.to_json(&doc.transact())))),
                    ..View::default()
                }
            }
            other => panic!("unknown root kind {other}"),
        }
    }

    fn text_view(doc: &Doc, name: &str) -> View {
        let t = doc.get_or_insert_text(name);
        let txn = doc.transact();
        let ops = t
            .diff(&txn, YChange::identity)
            .into_iter()
            .map(|d| delta_op(&d.insert, d.attributes.as_deref()));
        View {
            text: t.get_string(&txn),
            len: Some(t.len(&txn)),
            delta: Some(normalize_delta(ops)),
            json: None,
        }
    }

    // What `Text::len` must say for a JS delta: strings in the doc's offset unit, each embed counts one.
    fn expected_len(delta: &Value) -> u32 {
        let unit = |s: &str| {
            if OFFSETS.with(Cell::get) == OffsetKind::Bytes {
                s.len()
            } else {
                s.encode_utf16().count()
            }
        };
        let len: usize = arr(delta)
            .iter()
            .map(|op| op["insert"].as_str().map_or(1, unit))
            .sum();
        u32::try_from(len).unwrap()
    }

    fn delta_op(insert: &Out, attrs: Option<&Attrs>) -> Value {
        let insert = match insert {
            Out::Any(Any::String(s)) => Value::String(s.to_string()),
            Out::Any(a) => parse(&json_of(a)),
            other => Value::String(format!("{other:?}")),
        };
        let mut op = json!({ "insert": insert });
        if let Some(a) = attrs.filter(|a| !a.is_empty()) {
            op["attributes"] = a
                .iter()
                .map(|(k, v)| (k.to_string(), parse(&json_of(v))))
                .collect();
        }
        op
    }

    // Adjacent string inserts with equal attributes are one run of text, however a delta happens to chunk them.
    fn normalize_delta(ops: impl IntoIterator<Item = Value>) -> Value {
        let mut out: Vec<Value> = Vec::new();
        for op in ops {
            match out.last_mut() {
                Some(last) if mergeable(last, &op) => {
                    let joined = format!("{}{}", s(&last["insert"]), s(&op["insert"]));
                    last["insert"] = Value::String(joined);
                }
                _ => out.push(op),
            }
        }
        Value::Array(out)
    }

    fn mergeable(a: &Value, b: &Value) -> bool {
        a["insert"].is_string()
            && b["insert"].is_string()
            && a.get("attributes") == b.get("attributes")
    }

    // ---- comparisons against one JS doc ----

    fn check_roots(doc: &Doc, roots: &Value, ctx: &str) {
        for js in arr(roots) {
            let name = s(&js["name"]);
            check_root(
                &yrs_view(doc, name, s(&js["kind"])),
                js,
                &format!("{ctx}, root {name}"),
            );
        }
    }

    // `raw_utf16`: the JS doc's own string holds lone surrogates (a local insert); its encoding and every peer have U+FFFD.
    fn check_root(view: &View, js: &Value, ctx: &str) {
        if let Some(text) = js["text"].as_str() {
            assert_eq!(view.text, text, "{ctx}: text");
        }
        if let Some(raw) = js["raw_utf16"].as_str() {
            assert_eq!(
                view.text,
                lossy(raw),
                "{ctx}: text vs the JS doc's UTF-16 with each lone surrogate as U+FFFD"
            );
        }
        if let Some(delta) = js.get("delta") {
            assert_eq!(
                view.delta.as_ref(),
                Some(&normalize_delta(arr(delta).iter().cloned())),
                "{ctx}: delta"
            );
            let want = expected_len(delta);
            if view.len != Some(want) {
                let kind = OFFSETS.with(Cell::get);
                WRONG_LEN.with(|w| {
                    w.borrow_mut().push(format!(
                        "{ctx}: {kind:?} Text::len {:?}, text says {want}",
                        view.len
                    ));
                });
            }
        }
        if let Some(map) = js.get("json") {
            assert_eq!(view.json.as_ref(), Some(map), "{ctx}: map");
        }
    }

    fn check_sv(doc: &Doc, js_hex: &str, ctx: &str, tally: &mut Tally) {
        let yrs = doc.transact().state_vector();
        let js = unhex(js_hex);
        tally.note("state vector", &yrs.encode_v1(), &js);
        assert_eq!(
            sv_map(&yrs),
            sv_map(&StateVector::decode_v1(&js).unwrap()),
            "{ctx}: state vector"
        );
    }

    struct Case {
        updates: Vec<Vec<u8>>,
        expect: Vec<(String, String, String)>,
    }

    impl Case {
        fn new(fx: &Value) -> Self {
            let updates = arr(&fx["updates"])
                .iter()
                .map(|u| unhex(s(&u["hex"])))
                .collect();
            let kind = |root: &str| {
                arr(&fx["roots"])
                    .iter()
                    .find(|r| r["name"] == root)
                    .map(|r| s(&r["kind"]).to_owned())
            };
            let expect = arr(&fx["expect"]).iter().map(|e| {
                let root = s(&e["root"]).to_owned();
                (kind(&root).unwrap(), root, s(&e["contains"]).to_owned())
            });
            Case {
                updates,
                expect: expect.collect(),
            }
        }

        fn check_expect(&self, doc: &Doc, ctx: &str) {
            for (kind, root, contains) in &self.expect {
                let text = yrs_view(doc, root, kind).text;
                assert!(
                    text.contains(contains.as_str()),
                    "{ctx}: root {root} {text:?} lacks {contains:?}"
                );
            }
        }
    }

    fn replay(case: &Case, js: &Value, ctx: &str, tally: &mut Tally) -> Doc {
        let doc = new_doc(js["client"].as_u64().unwrap());
        let mut checkpoints = arr(&js["checkpoints"]).iter().peekable();
        for (n, k) in arr(&js["applied"]).iter().enumerate() {
            apply(&doc, &case.updates[k.as_u64().unwrap() as usize]);
            while let Some(cp) =
                checkpoints.next_if(|cp| cp["after"].as_u64() == Some(n as u64 + 1))
            {
                let at = format!("{ctx} after {} updates", n + 1);
                check_roots(&doc, &cp["roots"], &at);
                check_sv(&doc, s(&cp["sv"]), &at, tally);
            }
        }
        assert!(
            checkpoints.next().is_none(),
            "{ctx}: a checkpoint past the applied updates"
        );
        doc
    }

    fn check_diffs(doc: &Doc, js_state: &[u8], js: &Value, ctx: &str, tally: &mut Tally) {
        for d in arr(&js["diffs"]) {
            let at = format!("{ctx}, diff from {}", s(&d["label"]));
            let sv = unhex(s(&d["sv"]));
            let js_update = unhex(s(&d["update"]));
            let yrs_update = doc
                .transact()
                .encode_state_as_update_v1(&StateVector::decode_v1(&sv).unwrap());
            assert_decoded_eq(
                "encodeStateAsUpdate(doc, sv)",
                &yrs_update,
                &js_update,
                &at,
                tally,
            );
            let js_diff = d.get("diff_update").map_or(js_update, |h| unhex(s(h)));
            let yrs_diff = yrs::diff_updates_v1(js_state, &sv).unwrap();
            assert_decoded_eq("diffUpdate(state, sv)", &yrs_diff, &js_diff, &at, tally);
        }
    }

    fn check_reload(case: &Case, state: &[u8], js: &Value, ctx: &str, tally: &mut Tally) {
        let js_state = unhex(s(&js["state"]));
        for (from, bytes) in [("yrs", state), ("yjs", js_state.as_slice())] {
            let at = format!("{ctx} reloaded from the {from} full state");
            let doc = new_doc(RELOAD_CLIENT);
            apply(&doc, bytes);
            check_roots(&doc, &js["roots"], &at);
            case.check_expect(&doc, &at);
            assert_decoded_eq(
                "reloaded full state",
                &full_state(&doc),
                &js_state,
                &at,
                tally,
            );
        }
    }

    fn check_doc(case: &Case, js: &Value, tally: &mut Tally) {
        let ctx = format!("doc {}", js["client"]);
        let doc = replay(case, js, &ctx, tally);
        check_roots(&doc, &js["roots"], &ctx);
        case.check_expect(&doc, &ctx);
        check_sv(&doc, s(&js["sv"]), &ctx, tally);
        let js_state = unhex(s(&js["state"]));
        let state = full_state(&doc);
        assert_decoded_eq("encodeStateAsUpdate(doc)", &state, &js_state, &ctx, tally);
        check_diffs(&doc, &js_state, js, &ctx, tally);
        check_reload(case, &state, js, &ctx, tally);
    }

    fn resolve(fx: &Value, case: &Case, spec: &str) -> Vec<u8> {
        let at = |i: &str| i.parse::<usize>().unwrap();
        match spec.split(':').collect::<Vec<_>>().as_slice() {
            ["u", k] => case.updates[at(k)].clone(),
            ["state", d] => unhex(s(&fx["docs"][at(d)]["state"])),
            ["diff", d, j] => unhex(s(&fx["docs"][at(d)]["diffs"][at(j)]["update"])),
            [bytes] => unhex(bytes),
            _ => panic!("bad update reference {spec}"),
        }
    }

    fn check_merges(fx: &Value, case: &Case, tally: &mut Tally) {
        for m in arr(&fx["merges"]) {
            let inputs: Vec<Vec<u8>> = arr(&m["inputs"])
                .iter()
                .map(|i| resolve(fx, case, s(i)))
                .collect();
            let yrs = yrs::merge_updates_v1(&inputs).unwrap();
            let ctx = format!("merge {}", s(&m["label"]));
            assert_decoded_eq(
                "mergeUpdates",
                &yrs,
                &resolve(fx, case, s(&m["update"])),
                &ctx,
                tally,
            );
        }
    }

    fn check_case(fx: &Value) -> Tally {
        let case = Case::new(fx);
        let mut tally = Tally::default();
        for js in arr(&fx["docs"]) {
            check_doc(&case, js, &mut tally);
        }
        check_merges(fx, &case, &mut tally);
        tally
    }

    // docs-qa split-fixtures.json: base + update into a peer; `yjs_text_utf16` lists code points (hex), despite its name.
    fn check_split(fx: &Value) -> Tally {
        let mut tally = Tally::default();
        let ctx = format!("split fixture {:?}", s(&fx["name"]));
        let doc = new_doc(SPLIT_PEER);
        apply(&doc, &unhex(s(&fx["base"])));
        apply(&doc, &unhex(s(&fx["update"])));
        let want: Vec<String> = arr(&fx["yjs_text_utf16"])
            .iter()
            .map(|c| s(c).to_owned())
            .collect();
        assert_eq!(code_points(&doc), want, "{ctx}: text");
        check_sv(&doc, s(&fx["yjs_sv"]), &ctx, &mut tally);
        let js_state = unhex(s(&fx["yjs_state"]));
        let state = full_state(&doc);
        assert_decoded_eq(
            "encodeStateAsUpdate(doc)",
            &state,
            &js_state,
            &ctx,
            &mut tally,
        );
        let reloaded = new_doc(RELOAD_CLIENT);
        apply(&reloaded, &state);
        assert_eq!(
            code_points(&reloaded),
            want,
            "{ctx}: text reloaded from the yrs full state"
        );
        tally
    }

    fn code_points(doc: &Doc) -> Vec<String> {
        let t = doc.get_or_insert_text("t");
        let text = t.get_string(&doc.transact());
        text.chars()
            .map(|c| format!("{:x}", u32::from(c)))
            .collect()
    }

    // ---- driver: each fixture on its own big-stack thread, so one failure or hang does not hide the others ----

    #[derive(Clone)]
    enum Job {
        Case(PathBuf),
        Split(Value),
    }

    impl Job {
        fn check(&self) -> Tally {
            match self {
                Job::Case(path) => check_case(&parse(&fs::read_to_string(path).unwrap())),
                Job::Split(fx) => check_split(fx),
            }
        }

        // A wrong `Text::len` is reported after every other comparison has run, so it cannot hide them.
        fn check_all(&self) -> Tally {
            let tally = self.check();
            let wrong = WRONG_LEN.with(RefCell::take);
            assert!(
                wrong.is_empty(),
                "all else equals yjs, but Text::len is wrong at {} reads; first: {}",
                wrong.len(),
                wrong[0]
            );
            tally
        }
    }

    fn jobs(dir: &Path) -> Vec<(String, Job)> {
        let mut files: Vec<PathBuf> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        files.sort();
        let mut out = Vec::new();
        for path in files {
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if name == "split-fixtures.json" {
                let all = parse(&fs::read_to_string(&path).unwrap());
                out.extend(arr(&all).iter().map(|fx| {
                    (
                        format!("split-fixtures: {}", s(&fx["name"])),
                        Job::Split(fx.clone()),
                    )
                }));
            } else if name.starts_with("case_") && name.ends_with(".json") {
                out.push((name, Job::Case(path)));
            }
        }
        out
    }

    fn run(job: Job, kind: OffsetKind) -> Result<Tally, String> {
        let (tx, rx) = mpsc::channel();
        let spawned = thread::Builder::new().stack_size(STACK).spawn(move || {
            OFFSETS.with(|k| k.set(kind));
            let result = panic::catch_unwind(AssertUnwindSafe(|| job.check_all()));
            let _ = tx.send(result.map_err(|p| panic_text(p.as_ref())));
        });
        spawned.unwrap();
        rx.recv_timeout(JOB_TIMEOUT)
            .unwrap_or_else(|_| Err(format!("no result within {JOB_TIMEOUT:?}")))
    }

    fn panic_text(p: &(dyn AnyValue + Send)) -> String {
        let text = p
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| p.downcast_ref::<&str>().map(|s| (*s).to_owned()));
        text.unwrap_or_else(|| "non-string panic".to_owned())
    }

    fn short(e: &str) -> String {
        e.chars().take(600).collect::<String>().replace('\n', " | ")
    }

    #[test]
    fn yrs_matches_yjs_where_text_is_split_inside_a_surrogate_pair() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/yjs_surrogate");
        let jobs = jobs(&dir);
        assert!(
            jobs.len() >= 42,
            "expected the 29 generated fixtures and docs-qa's 13 splits, found {}",
            jobs.len()
        );
        let mut total = Tally::default();
        let mut failed = Vec::new();
        for ((mode, kind), (name, job)) in
            MODES.iter().flat_map(|m| jobs.iter().map(move |j| (m, j)))
        {
            match run(job.clone(), *kind) {
                Ok(t) => {
                    total.add(&t);
                    eprintln!("pass {mode} {name}");
                }
                Err(e) => {
                    eprintln!("FAIL {mode} {name}: {}", short(&e));
                    failed.push(format!("{mode} {name}"));
                }
            }
        }
        for (kind, c) in &total.0 {
            eprintln!("byte-equal {kind}: {}/{}", c.byte_equal, c.total);
        }
        assert!(
            failed.is_empty(),
            "{} fixtures differ from yjs: {failed:#?}",
            failed.len()
        );
    }

    /// Every fixture still hashes to its line in `SHA256SUMS`, and every fixture has one.
    #[test]
    fn fixtures_match_their_sums() {
        use sha2::{Digest, Sha256};
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/yjs_surrogate");
        let sums = fs::read_to_string(dir.join("SHA256SUMS")).unwrap();
        let listed: BTreeMap<&str, &str> = sums
            .lines()
            .filter_map(|l| l.split_once("  "))
            .map(|(sum, name)| (name, sum))
            .collect();
        let mut seen = BTreeSet::new();
        for entry in fs::read_dir(&dir).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            if !name.ends_with(".json") || name.starts_with("package") {
                continue;
            }
            let bytes = fs::read(dir.join(&name)).unwrap();
            let got = hex::encode(Sha256::digest(&bytes));
            assert_eq!(
                listed.get(name.as_str()).copied(),
                Some(got.as_str()),
                "{name}"
            );
            seen.insert(name);
        }
        assert_eq!(
            seen.len(),
            listed.len(),
            "SHA256SUMS lists a fixture that is gone"
        );
    }
}
