// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The cells-per-table cap (`MAX_TABLE_CELLS`): writes never create or grow a table past it, a stored table over it
//! is never refused, cut or dropped, reads report it (`Damage.oversized_tables`), and exports write every cell.
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use omz_docmodel::{
    BlockOp, Doc, FRAGMENT, HtmlOpts, MAX_TABLE_CELLS, OpError, SchemaError, SchemaErrorCode,
    apply_ops, check_tables, read_full, read_y, to_html, to_markdown, validate, write_y,
};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::time::{Duration, Instant};
use yrs::types::xml::XmlFragment;
use yrs::updates::encoder::Encode;
use yrs::{Doc as YDoc, GetString, ReadTxn, StateVector, Transact, XmlFragmentRef};

#[cfg(test)]
fn para(id: &str, text: &str) -> Value {
    json!({"type": "paragraph", "attrs": {"blockId": id}, "content": [{"type": "text", "text": text}]})
}

#[cfg(test)]
fn doc(blocks: Vec<Value>) -> Doc {
    validate(json!({"type": "doc", "content": blocks})).unwrap_or_else(|e| panic!("{e}"))
}

#[cfg(test)]
fn page(d: &Doc) -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    write_y(&mut y.transact_mut(), &frag, d);
    (y, frag)
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::types::xml::XmlOut;

    const BIG: &str = "tablebig1";
    const PARA: &str = "paraone1";
    /// Generous on a loaded box; the measured times are printed (`--nocapture`).
    const SLOW: Duration = Duration::from_secs(5);

    fn cell(colspan: u64, rowspan: u64) -> Value {
        let attrs = json!({"colspan": colspan, "rowspan": rowspan});
        json!({"type": "tableCell", "attrs": attrs, "content": [{"type": "paragraph"}]})
    }

    fn text_cell(text: &str) -> Value {
        json!({"type": "tableCell", "content": [{"type": "paragraph", "content": [{"type": "text", "text": text}]}]})
    }

    fn table(id: &str, rows: Vec<Vec<Value>>) -> Value {
        let rows: Vec<Value> = rows
            .into_iter()
            .map(|r| json!({"type": "tableRow", "content": r}))
            .collect();
        json!({"type": "table", "attrs": {"blockId": id}, "content": rows})
    }

    fn repeat(n: usize, v: &Value) -> Vec<Value> {
        vec![v.clone(); n]
    }

    fn grid(id: &str, rows: usize, cols: usize) -> Value {
        table(id, vec![repeat(cols, &cell(1, 1)); rows])
    }

    fn fits(t: Value) -> bool {
        check_tables(&doc(vec![t]), None).is_ok()
    }

    fn refused(next: &Doc, stored: Option<&Doc>) -> SchemaError {
        match check_tables(next, stored) {
            Err(e) => e,
            Ok(()) => panic!("check_tables accepted an over-cap table"),
        }
    }

    fn ops(v: Value) -> Vec<BlockOp> {
        serde_json::from_value(v).unwrap_or_else(|e| panic!("ops: {e}"))
    }

    /// The page's state vector and full update, to prove a refused batch wrote nothing.
    fn state(y: &YDoc) -> (Vec<u8>, Vec<u8>) {
        let txn = y.transact();
        (
            txn.state_vector().encode_v1(),
            txn.encode_state_as_update_v1(&StateVector::default()),
        )
    }

    /// The top-level element at `i`: its Yjs id and its XML, to prove a write left it byte for byte as it was.
    fn element(y: &YDoc, frag: &XmlFragmentRef, i: u32) -> (String, String) {
        let txn = y.transact();
        let Some(out) = frag.get(&txn, i) else {
            panic!("no element {i}")
        };
        let id = format!("{:?}", out.as_ref().id());
        let XmlOut::Element(el) = out else {
            panic!("element {i} is not an element")
        };
        (id, el.get_string(&txn))
    }

    #[test]
    fn counts_plain_rows_times_columns() {
        assert!(fits(grid(BIG, 100, 200)));
        assert!(fits(grid(BIG, 200, 100)));
        assert!(!fits(grid(BIG, 3, 6667)));
        assert!(!fits(grid(BIG, 1, 20_001)));
        assert_eq!(MAX_TABLE_CELLS, 20_000);
    }

    #[test]
    fn exactly_the_cap_passes_one_more_cell_is_refused() {
        assert!(fits(grid(BIG, 1, 20_000)));
        assert!(!fits(grid(BIG, 1, 20_001)));
        let mut rows = vec![repeat(200, &cell(1, 1)); 100];
        assert!(fits(table(BIG, rows.clone())));
        rows[99].push(cell(1, 1));
        assert!(
            !fits(table(BIG, rows)),
            "one longer row widens the whole table: 100 x 201"
        );
    }

    #[test]
    fn colspans_count_their_width() {
        let mut row = repeat(20, &cell(1000, 1));
        assert!(fits(table(BIG, vec![row.clone()])));
        row.push(cell(1, 1));
        assert!(!fits(table(BIG, vec![row])));
        assert!(fits(table(
            BIG,
            vec![repeat(10, &cell(1000, 1)), repeat(1000, &cell(10, 1))]
        )));
        let mut second = repeat(1000, &cell(10, 1));
        second.push(cell(1, 1));
        assert!(!fits(table(BIG, vec![repeat(10, &cell(1000, 1)), second])));
    }

    #[test]
    fn rowspans_count_only_the_rows_left() {
        assert!(fits(table(BIG, vec![repeat(20, &cell(1000, 65_534))])));
        assert!(fits(table(
            BIG,
            vec![repeat(10, &cell(1000, 65_534)), vec![]]
        )));
        assert!(!fits(table(
            BIG,
            vec![repeat(10, &cell(1000, 65_534)), vec![], vec![]]
        )));
        let spanned = |third: Vec<Value>, last: Vec<Value>| {
            table(
                BIG,
                vec![
                    repeat(4, &cell(1000, 65_534)),
                    vec![cell(1000, 1)],
                    third,
                    last,
                ],
            )
        };
        assert!(fits(spanned(vec![], vec![])));
        assert!(
            fits(spanned(vec![cell(1000, 65_534)], vec![])),
            "4 rows x 5000 columns"
        );
        assert!(
            !fits(spanned(vec![], vec![cell(1000, 1), cell(1, 1)])),
            "4 rows x 5001 columns"
        );
    }

    #[test]
    fn ragged_rows_count_as_rows_times_the_widest_row() {
        let ragged = |second: usize| {
            table(
                BIG,
                vec![
                    repeat(6_000, &cell(1, 1)),
                    repeat(second, &cell(1, 1)),
                    vec![],
                ],
            )
        };
        assert!(fits(ragged(6_666)));
        assert!(!fits(ragged(6_667)));
    }

    /// Times `f` (a table check), prints it and asserts it stays well under `SLOW`.
    fn timed<T>(what: &str, f: impl FnOnce() -> T) -> T {
        let start = Instant::now();
        let out = f();
        let took = start.elapsed();
        eprintln!("table cap count, {what}: {took:?}");
        assert!(took < SLOW, "{what} took {took:?}");
        out
    }

    #[test]
    fn hostile_spans_count_without_overflow_in_bounded_time() {
        let tall = doc(vec![table(BIG, vec![vec![cell(1000, 65_534)]; 80_000])]);
        let e = timed("new 80k rows x (1000 colspan, 65534 rowspan)", || {
            refused(&tall, None)
        });
        assert_eq!(
            (e.code, e.limit),
            (SchemaErrorCode::TableTooLarge, Some(MAX_TABLE_CELLS))
        );
        let same = timed(
            "stored 80k-row hostile table, unchanged (two full counts)",
            || check_tables(&tall, Some(&tall)),
        );
        assert_eq!(same, Ok(()));
        let wide = doc(vec![table(BIG, vec![repeat(120_000, &cell(1000, 65_534))])]);
        timed("new 1 row x 120k (1000 colspan, 65534 rowspan)", || {
            refused(&wide, None)
        });
        let same = timed("stored 120k-cell hostile row, unchanged", || {
            check_tables(&wide, Some(&wide))
        });
        assert_eq!(same, Ok(()));
        let slots = doc(vec![table(BIG, vec![vec![cell(1000, 1)]; 20_000])]);
        let e = timed("new 20k rows x 1 cell of colspan 1000 (20M slots)", || {
            refused(&slots, None)
        });
        assert_eq!(e.block_id.as_deref(), Some(BIG));
        let (y, frag) = page(&tall);
        let start = Instant::now();
        let read = read_full(&y.transact(), &frag).damage.oversized_tables;
        eprintln!(
            "read_full of the 80k-row page, whole read: {:?}",
            start.elapsed()
        );
        assert_eq!(read, vec![BIG.to_string()]);
    }

    #[test]
    fn new_over_cap_table_is_refused_with_code_limit_and_block_id() {
        let stored = doc(vec![para(PARA, "intro")]);
        let next = doc(vec![para(PARA, "intro"), grid(BIG, 3, 6667)]);
        for e in [refused(&next, None), refused(&next, Some(&stored))] {
            assert_eq!(e.code, SchemaErrorCode::TableTooLarge);
            assert_eq!(
                (e.limit, e.block_id.as_deref(), e.path.as_str()),
                (Some(20_000), Some(BIG), "/content/1")
            );
            assert_eq!(
                e.message,
                "Tables can have up to 20,000 cells, so nothing was changed."
            );
            let wire = serde_json::to_value(&e).unwrap_or_default();
            assert_eq!(
                (&wire["code"], &wire["limit"], &wire["block_id"]),
                (&json!("table_too_large"), &json!(20_000), &json!(BIG))
            );
        }
    }

    #[test]
    fn nested_over_cap_table_is_found_with_its_path() {
        let quote =
            json!({"type": "blockquote", "content": [para(PARA, "x"), grid(BIG, 1, 20_001)]});
        let e = refused(&doc(vec![para("paratwo2", "a"), quote]), None);
        assert_eq!(
            (e.path.as_str(), e.block_id.as_deref()),
            ("/content/1/content/1", Some(BIG))
        );
        let inner = table(
            "tablesml1",
            vec![vec![
                json!({"type": "tableCell", "content": [grid(BIG, 2, 10_001)]}),
            ]],
        );
        let e = refused(&doc(vec![inner]), None);
        assert_eq!(
            (e.path.as_str(), e.block_id.as_deref()),
            ("/content/0/content/0/content/0/content/0", Some(BIG))
        );
    }

    #[test]
    fn other_schema_errors_serialize_as_before() {
        let Err(e) = validate(json!({"type": "doc", "content": [{"type": "nope"}]})) else {
            panic!("validated `nope`")
        };
        let wire = serde_json::to_value(&e).unwrap_or_default();
        let keys: HashSet<&str> = wire
            .as_object()
            .map_or_default(|o| o.keys().map(String::as_str).collect());
        assert_eq!(keys, HashSet::from(["code", "message", "path"]));
        assert_eq!((e.limit, e.block_id), (None, None));
    }

    #[test]
    fn stored_over_cap_table_kept_or_shrunk_passes_grown_is_refused() {
        let stored = doc(vec![para(PARA, "a"), grid(BIG, 3, 6667)]);
        assert_eq!(check_tables(&stored, Some(&stored)), Ok(()));
        assert_eq!(
            check_tables(
                &doc(vec![para(PARA, "b"), grid(BIG, 3, 6667)]),
                Some(&stored)
            ),
            Ok(())
        );
        assert_eq!(
            check_tables(&doc(vec![grid(BIG, 3, 6666)]), Some(&stored)),
            Ok(())
        );
        assert_eq!(
            check_tables(&doc(vec![grid(BIG, 2, 6667)]), Some(&stored)),
            Ok(())
        );
        let grown = refused(
            &doc(vec![para(PARA, "a"), grid(BIG, 3, 6668)]),
            Some(&stored),
        );
        assert_eq!(
            (grown.code, grown.block_id.as_deref()),
            (SchemaErrorCode::TableTooLarge, Some(BIG))
        );
        assert_eq!(grown.path, "/content/1");
        let renamed = refused(&doc(vec![grid("tableother1", 3, 6667)]), Some(&stored));
        assert_eq!(renamed.block_id.as_deref(), Some("tableother1"));
        let copied = refused(
            &doc(vec![grid(BIG, 3, 6667), grid(BIG, 3, 6667)]),
            Some(&stored),
        );
        assert!(
            copied.block_id.is_some_and(|id| id != BIG),
            "a copy gets a fresh id and starts from 0"
        );
        let small = doc(vec![grid(BIG, 10, 10)]);
        assert!(check_tables(&doc(vec![grid(BIG, 3, 6667)]), Some(&small)).is_err());
    }

    #[test]
    fn unrelated_paragraph_edit_keeps_the_over_cap_table_byte_identical() {
        let (y, frag) = page(&doc(vec![para(PARA, "before"), grid(BIG, 4, 6000)]));
        let stored = read_y(&y.transact(), &frag);
        let mut json = stored.to_json();
        json["content"][0]["content"][0]["text"] = json!("after");
        let next = validate(json).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(check_tables(&next, Some(&stored)), Ok(()));
        let was = element(&y, &frag, 1);
        write_y(&mut y.transact_mut(), &frag, &next);
        assert_eq!(element(&y, &frag, 1), was);
        let now = read_y(&y.transact(), &frag);
        assert_eq!(now.blocks()[0].plain_text(), "after");
        assert_eq!(now.find_block(BIG), stored.find_block(BIG));
    }

    fn assert_table_too_large(
        r: Result<omz_docmodel::Applied, OpError>,
        index: usize,
        id: Option<&str>,
    ) {
        let Err(e) = r else {
            panic!("the batch applied an over-cap table")
        };
        let OpError::TableTooLarge {
            index: i,
            block_id,
            limit,
        } = &e
        else {
            panic!("{e:?}")
        };
        assert_eq!((*i, *limit), (index, MAX_TABLE_CELLS));
        if let Some(id) = id {
            assert_eq!(block_id, id);
        }
        assert!(e.hint().contains("split"), "{}", e.hint());
        assert_eq!(
            e.to_string(),
            "Tables can have up to 20,000 cells, so nothing was changed."
        );
        let wire = serde_json::to_value(&e).unwrap_or_default();
        assert_eq!(
            (&wire["code"], &wire["limit"]),
            (&json!("table_too_large"), &json!(20_000))
        );
    }

    fn pipe_table(rows: usize, cols: usize) -> String {
        let line = |c: &str| format!("|{}\n", vec![c; cols].join("|"));
        let mut md = format!("{}{}", line(" h "), line("---"));
        md.extend((0..rows).map(|_| line(" c ")));
        md
    }

    #[test]
    fn ops_inserting_an_over_cap_table_are_refused_and_write_nothing() {
        let (y, frag) = page(&doc(vec![para(PARA, "intro")]));
        let before = state(&y);
        let md = pipe_table(10_000, 2);
        let r = apply_ops(
            &mut y.transact_mut(),
            &frag,
            &ops(json!([{"op": "append", "markdown": md}])),
        );
        assert_table_too_large(r, 0, None);
        let blocks = json!([{"op": "append", "markdown": "ok"}, {"op": "insert_after", "block_id": PARA, "blocks": [grid(BIG, 3, 6667)]}]);
        let r = apply_ops(&mut y.transact_mut(), &frag, &ops(blocks));
        assert_table_too_large(r, 1, Some(BIG));
        assert_eq!(state(&y), before);
        let ok = json!([{"op": "append", "markdown": pipe_table(9_999, 2)}]);
        assert!(apply_ops(&mut y.transact_mut(), &frag, &ops(ok)).is_ok());
    }

    #[test]
    fn ops_may_keep_or_shrink_a_stored_over_cap_table_never_grow_it() {
        let (y, frag) = page(&doc(vec![para(PARA, "intro"), grid(BIG, 3, 7000)]));
        let was = (state(&y), element(&y, &frag, 1));
        let grow = json!([{"op": "replace", "block_id": BIG, "blocks": [grid(BIG, 3, 7001)]}]);
        assert_table_too_large(
            apply_ops(&mut y.transact_mut(), &frag, &ops(grow)),
            0,
            Some(BIG),
        );
        assert_eq!((state(&y), element(&y, &frag, 1)), was);
        let edit = json!([{"op": "replace_text", "block_id": PARA, "find": "intro", "replace": "changed"}]);
        assert!(apply_ops(&mut y.transact_mut(), &frag, &ops(edit)).is_ok());
        assert_eq!(element(&y, &frag, 1), was.1);
        let shrink = json!([{"op": "replace", "block_id": BIG, "markdown": pipe_table(10_000, 2)}]);
        let r = apply_ops(&mut y.transact_mut(), &frag, &ops(shrink));
        assert!(r.is_ok(), "{r:?}");
        let read = read_full(&y.transact(), &frag);
        assert_eq!(read.damage.oversized_tables, vec![BIG.to_string()]);
    }

    #[test]
    fn reads_report_oversized_tables_and_stay_editable() {
        let small = grid("tablesml1", 10, 10);
        let second = grid("tablebig2", 1, 20_001);
        let (y, frag) = page(&doc(vec![
            grid(BIG, 2, 10_001),
            para(PARA, "middle"),
            small,
            second,
        ]));
        let read = read_full(&y.transact(), &frag);
        assert_eq!(
            read.damage.oversized_tables,
            vec![BIG.to_string(), "tablebig2".to_string()]
        );
        assert!(
            read.damage.is_empty(),
            "oversized tables are report-only: {:?}",
            read.damage
        );
        let wire = serde_json::to_value(&read.damage).unwrap_or_default();
        assert_eq!(wire["oversized_tables"], json!([BIG, "tablebig2"]));
        let cell_para = read
            .doc
            .find_block(BIG)
            .and_then(|t| t.content[0].content[0].content[0].block_id());
        let cell_para = cell_para.map_or_default(String::from);
        let edits = json!([
            {"op": "insert_after", "block_id": PARA, "markdown": "added"},
            {"op": "replace_text", "block_id": PARA, "find": "middle", "replace": "centre"},
            {"op": "replace", "block_id": cell_para, "markdown": "in a cell"},
        ]);
        let r = apply_ops(&mut y.transact_mut(), &frag, &ops(edits));
        assert!(r.is_ok(), "{r:?}");
        let after = read_full(&y.transact(), &frag);
        assert_eq!(after.damage.oversized_tables, read.damage.oversized_tables);
        assert_eq!(after.doc.blocks().len(), 5);
    }

    /// A 9 091 x 11 = 100 001-cell table (past the client's 100 000-cell display floor), text in the first four columns
    /// (cells are 2 nodes empty, 3 with text: all-text cells would pass `MAX_NODES`).
    fn huge_table() -> (Doc, HashSet<String>) {
        let mut texts = HashSet::new();
        let mut row = |r: usize| -> Vec<Value> {
            (0..11)
                .map(|c| {
                    if c < 4 {
                        texts.insert(format!("r{r}c{c}"));
                        text_cell(&format!("r{r}c{c}"))
                    } else {
                        cell(1, 1)
                    }
                })
                .collect()
        };
        let rows: Vec<Vec<Value>> = (0..9091).map(&mut row).collect();
        (doc(vec![table(BIG, rows)]), texts)
    }

    fn words(s: &str) -> HashSet<String> {
        s.split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|w| w.starts_with('r') && w.contains('c'))
            .map(String::from)
            .collect()
    }

    #[test]
    fn exports_write_every_cell_of_a_100001_cell_table() {
        let (d, texts) = huge_table();
        let html = to_html(&d, &HtmlOpts::default());
        assert_eq!(
            html.matches("<td").count() + html.matches("<th").count(),
            100_001
        );
        assert!(texts.is_subset(&words(&html)));
        let md = to_markdown(&d);
        assert_eq!(texts.len(), 36_364);
        assert!(texts.is_subset(&words(&md)), "to_markdown left cells out");
    }

    #[test]
    fn slot_counts_agreed_with_docs_editor() {
        let colspan_rows = |n: usize| table(BIG, vec![vec![cell(1000, 1)]; n]);
        assert!(fits(colspan_rows(20)), "20 rows x 1000 = 20,000 slots");
        assert!(!fits(colspan_rows(21)), "21 rows x 1000 = 21,000 slots");
        let last_row_span = table(
            BIG,
            vec![repeat(10, &cell(1000, 1)), repeat(10, &cell(1000, 65_534))],
        );
        assert!(
            fits(last_row_span),
            "a rowspan on the last row covers only that row: 2 x 10,000"
        );
        let cut = |rows: usize| {
            table(
                BIG,
                [
                    vec![repeat(10, &cell(1000, 65_534))],
                    vec![vec![]; rows - 1],
                ]
                .concat(),
            )
        };
        assert!(
            fits(cut(2)),
            "rowspan 65534 cut at the last row: 2 rows x 10,000"
        );
        assert!(
            !fits(cut(3)),
            "rowspan 65534 cut at the last row: 3 rows x 10,000"
        );
    }
}
