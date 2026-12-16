// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Ids a write-back gives new blocks never name another block, now or before: a new block takes neither a block id
//! the stored page holds (deleted in the same write) nor one an earlier write gave a block since deleted.
use omz_docmodel::{
    Doc, FRAGMENT, MarkdownOpts, Node, WriteSource, from_markdown_onto, to_markdown_with, validate,
    write_y, write_y_checked,
};
use serde_json::json;
use yrs::{Doc as YDoc, Transact};

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn md(d: &Doc) -> String {
        to_markdown_with(
            d,
            &MarkdownOpts {
                block_ids: true,
                ..MarkdownOpts::default()
            },
        )
    }

    fn start() -> Doc {
        let x = json!({"type": "paragraph", "attrs": {"blockId": "xblock001x"}, "content": [{"type": "text", "text": "alpha"}]});
        validate(json!({"type": "doc", "content": [x]})).unwrap_or_else(|e| panic!("{e}"))
    }

    fn ids(d: &Doc) -> Vec<String> {
        d.blocks()
            .iter()
            .filter_map(|b| b.block_id().map(String::from))
            .collect()
    }

    /// Write 1: the agent adds N after X. Returns the page and N's id.
    fn with_n() -> (Doc, String) {
        let page = start();
        let one = from_markdown_onto(&page, &format!("{}\nnew N\n", md(&page)));
        let n = ids(&one)
            .get(1)
            .cloned()
            .unwrap_or_else(|| panic!("N got no id: {:?}", one.to_json()));
        (one, n)
    }

    /// One write deletes N and adds M after X: M must not take N's id (`IdFiller::avoid`).
    #[test]
    fn a_block_added_where_one_was_deleted_in_the_same_write_gets_a_new_id() {
        let (one, n) = with_n();
        let two = from_markdown_onto(&one, &format!("{}\nnew M\n", md(&start())));
        let m = ids(&two).get(1).cloned().unwrap_or_default();
        assert_ne!(m, n, "M took the id of N, deleted in the same write");
        assert_eq!(
            two.blocks().get(1).map(Node::plain_text),
            Some("new M".to_string())
        );
    }

    /// Write 2 deletes N; write 3 adds M after X: M must not take N's old id either.
    #[test]
    fn a_block_added_after_an_earlier_delete_gets_a_new_id() {
        let (one, n) = with_n();
        let two = from_markdown_onto(&one, &md(&start()));
        assert_eq!(ids(&two), ["xblock001x"], "write 2 deletes N");
        let three = from_markdown_onto(&two, &format!("{}\nnew M\n", md(&two)));
        let m = ids(&three).get(1).cloned().unwrap_or_default();
        assert_ne!(m, n, "M took N's id, deleted one write earlier");
    }

    /// `merge_prop`'s seed 8549336170044528086 shape: [P0 empty, P1 text, P2 empty, P3 empty]; the agent deletes P2 and
    /// P3 and pastes two copies of P0 in their place, in markdown and HTML.
    fn shape(p1: &str) -> (Doc, String, String) {
        let p = |id: &str, t: &str| {
            let content = if t.is_empty() {
                json!([])
            } else {
                json!([{"type": "text", "text": t}])
            };
            json!({"type": "paragraph", "attrs": {"blockId": id}, "content": content})
        };
        let page = json!({"type": "doc", "content": [p("pzero0001x", ""), p("pone00001x", "text"), p("ptwo00001x", ""),
        p("pthree001x", "")]});
        let page = validate(page).unwrap_or_else(|e| panic!("{e}"));
        let copies = |s: String| {
            s.replace("ptwo00001x", "pzero0001x")
                .replace("pthree001x", "pzero0001x")
        };
        let html = omz_docmodel::to_html(&page, &omz_docmodel::HtmlOpts::default());
        (
            page.clone(),
            copies(md(&page))
                .replacen(">text<", &format!(">{p1}<"), 1)
                .replacen("\ntext\n", &format!("\n{p1}\n"), 1),
            copies(html).replacen(">text<", &format!(">{p1}<"), 1),
        )
    }

    /// Ids alone: moving ids between equal blocks is a no-op in both formats (the stored page, every id kept).
    #[test]
    fn soak_seed_8549336170044528086_moving_ids_between_equal_blocks_is_a_no_op_in_both_formats() {
        let (page, md, html) = shape("text");
        assert_eq!(from_markdown_onto(&page, &md), page, "markdown");
        assert_eq!(omz_docmodel::from_html_onto(&page, &html), page, "html");
    }

    /// The same shape plus a real edit of P1: no longer a no-op. P2 and P3 are deleted in both formats (the agent
    /// removed their ids), so what is anchored on them goes with them; the copies get fresh ids.
    #[test]
    fn the_same_shape_with_a_real_edit_deletes_p2_and_p3_in_both_formats() {
        let (page, md, html) = shape("text edited");
        let by_md = from_markdown_onto(&page, &md);
        let by_html = omz_docmodel::from_html_onto(&page, &html);
        for (what, d) in [("markdown", &by_md), ("html", &by_html)] {
            let got = ids(d);
            assert_eq!(got.len(), 4, "{what}: {got:?}");
            assert_eq!(got[..2], ["pzero0001x", "pone00001x"], "{what}");
            assert!(
                !got.iter().any(|i| i == "ptwo00001x" || i == "pthree001x"),
                "{what}: {got:?}"
            );
            assert_eq!(d.blocks()[1].plain_text(), "text edited", "{what}");
        }
        assert_eq!(
            no_ids(&by_md),
            no_ids(&by_html),
            "both formats give the same page (the copies' new ids differ)"
        );
        let (y, f) = (YDoc::new(), FRAGMENT);
        let frag = y.get_or_insert_xml_fragment(f);
        write_y(&mut y.transact_mut(), &frag, &page);
        let w = write_y_checked(
            &mut y.transact_mut(),
            &frag,
            &by_md,
            WriteSource::Markdown(&md),
        );
        let w = w.unwrap_or_else(|e| panic!("{e:?}"));
        assert_eq!(
            w.deleted,
            ["ptwo00001x", "pthree001x"],
            "the write names what it deleted"
        );
    }

    fn no_ids(d: &Doc) -> Vec<(String, String)> {
        d.blocks()
            .iter()
            .map(|b| (b.kind.clone(), b.plain_text()))
            .collect()
    }

    /// New ids are random but well formed: 10 characters of [0-9a-z], unique on the page.
    #[test]
    fn new_ids_keep_the_block_id_format_and_are_unique() {
        let (page, md, _) = shape("text edited");
        let got = ids(&from_markdown_onto(&page, &md));
        assert!(got.iter().all(|i| {
            i.len() == 10
                && i.bytes()
                    .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
        }));
        assert_eq!(
            got.iter().collect::<HashSet<_>>().len(),
            got.len(),
            "{got:?}"
        );
    }

    /// The agent's write adding N after X with no id marker, as markdown and as HTML, written against `base`.
    fn add_n(base: &Doc) -> [(usize, String); 2] {
        let html = omz_docmodel::to_html(base, &omz_docmodel::HtmlOpts::default());
        [
            (0, format!("{}\nnew N\n", md(base))),
            (1, html.replacen("alpha</p>", "alpha</p><p>new N</p>", 1)),
        ]
    }

    fn onto(fmt: usize, cur: &Doc, text: &str) -> Doc {
        if fmt == 0 {
            from_markdown_onto(cur, text)
        } else {
            omz_docmodel::from_html_onto(cur, text)
        }
    }

    fn texts(d: &Doc) -> Vec<String> {
        d.blocks().iter().map(Node::plain_text).collect()
    }

    /// Retry safety rests on the no-op rule: the same write-back applied again returns the stored page (no new ids).
    #[test]
    fn retrying_the_same_write_back_is_a_no_op_in_both_formats() {
        let page0 = start();
        for (fmt, text) in add_n(&page0) {
            let one = onto(fmt, &page0, &text);
            assert_eq!(texts(&one), ["alpha", "new N"]);
            assert_eq!(
                onto(fmt, &one, &text),
                one,
                "format {fmt}: the retry changed the page"
            );
        }
    }

    /// A two-way retry after someone else's edit writes the agent's page as a whole: no second N, but the other edit
    /// (Y) is gone and N is re-created; the server's base-version (`if_match`) path exists for this.
    #[test]
    fn a_two_way_retry_after_another_edit_writes_its_own_page() {
        let page0 = start();
        for (fmt, text) in add_n(&page0) {
            let one = onto(fmt, &page0, &text);
            let third = with_y(&one);
            let retry = onto(fmt, &third, &text);
            assert_eq!(texts(&retry), ["alpha", "new N"], "format {fmt}");
            assert_ne!(
                ids(&retry)[1],
                ids(&one)[1],
                "format {fmt}: N is re-created"
            );
        }
    }

    /// A retry rebased on its old base after the first attempt landed adds N twice, with or without another edit in
    /// between: the crate does not guess identity from content, so the write route must recognise retries itself.
    #[test]
    fn a_retry_rebased_on_its_old_base_adds_the_block_twice_so_the_route_must_dedupe_retries() {
        let page0 = start();
        for (fmt, text) in add_n(&page0) {
            let one = onto(fmt, &page0, &text);
            let mine = onto(fmt, &page0, &text);
            for current in [one.clone(), with_y(&one)] {
                let got = omz_docmodel::rebase_onto(&page0, &mine, &current)
                    .unwrap_or_else(|e| panic!("{e:?}"));
                assert_eq!(
                    texts(&got).iter().filter(|t| *t == "new N").count(),
                    2,
                    "format {fmt}: {:?}",
                    texts(&got)
                );
            }
        }
    }

    fn with_y(d: &Doc) -> Doc {
        let mut v = d.to_json();
        let y = json!({"type": "paragraph", "attrs": {"blockId": "thirdy001x"}, "content": [{"type": "text", "text": "Y"}]});
        v["content"]
            .as_array_mut()
            .into_iter()
            .for_each(|c| c.push(y.clone()));
        validate(v).unwrap_or_else(|e| panic!("{e}"))
    }

    /// Property cases reproduce from their seed: with the test hook, the same seed mints the same new ids.
    #[test]
    fn seeded_new_ids_reproduce() {
        let (page, md, _) = shape("text edited");
        let run = || {
            omz_docmodel::seed_new_block_ids(Some(7));
            let got = ids(&from_markdown_onto(&page, &md));
            omz_docmodel::seed_new_block_ids(None);
            got
        };
        assert_eq!(run(), run());
    }
}
