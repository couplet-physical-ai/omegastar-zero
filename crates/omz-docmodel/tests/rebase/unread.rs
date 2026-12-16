// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Pinned 2: content current cannot read (a newer editor's elements, a lossy entityLink) is carried through as stored,
//! and an agent change to a block that gained such content since the base is `BothChanged` (`rebase_read`).
use super::edits::Op;
use super::hand::{doc, ed, p, text};
use super::ydoc::Page;
use omz_docmodel::{ConflictKind, PageRead, read_full, rebase_onto, rebase_read};
use serde_json::json;
use yrs::branch::Branch;
use yrs::types::xml::XmlFragment;
use yrs::{GetString, ReadTxn, Transact, Xml, XmlElementPrelim, XmlElementRef, XmlOut};

fn read(page: &Page) -> PageRead {
    let txn = page.y.transact();
    read_full(&txn, &page.f)
}

/// Every element of an unread kind, with its Yjs id and stored content, in document order.
fn unread_elements(page: &Page) -> Vec<String> {
    let txn = page.y.transact();
    let mut out = Vec::new();
    page.f.children(&txn).for_each(|c| walk(&txn, &c, &mut out));
    out
}

fn walk<T: ReadTxn>(txn: &T, n: &XmlOut, out: &mut Vec<String>) {
    let XmlOut::Element(e) = n else { return };
    if matches!(
        e.tag().as_ref(),
        "futureInline" | "futureBlock" | "entityLink" | "linkCard"
    ) {
        let b: &Branch = e.as_ref();
        out.push(format!("{:?} {}", b.id(), e.get_string(txn)));
    }
    e.children(txn).for_each(|c| walk(txn, &c, out));
}

fn named(
    r: Result<omz_docmodel::Doc, omz_docmodel::RebaseConflict>,
) -> Vec<(String, ConflictKind)> {
    match r {
        Ok(_) => panic!("expected a conflict"),
        Err(e) => e
            .conflicts
            .into_iter()
            .map(|c| (c.block_id, c.kind))
            .collect(),
    }
}

fn element(page: &Page, i: u32) -> XmlElementRef {
    let txn = page.y.transact();
    match page.f.get(&txn, i) {
        Some(XmlOut::Element(e)) => e,
        _ => panic!("no element at {i}"),
    }
}

/// p1, p2, p3 and two quotes; then a newer client adds an unknown inline atom to p2 (the read shows no change), a
/// kindless entityLink to p3, an unknown block at the top and one in quote 1, a link card without url in quote 2.
fn pages() -> (Page, PageRead, PageRead) {
    let quote = |id: &str, pid: &str| json!({"type": "blockquote", "attrs": {"blockId": id}, "content": [p(pid, "q")]});
    let blocks = json!([
        p("aaaaaa01", "1"),
        p("aaaaaa02", "2"),
        p("aaaaaa03", "3"),
        quote("quoteaa1", "aaaaaa04"),
        quote("quoteaa2", "aaaaaa05")
    ]);
    let page = Page::load(&doc(blocks));
    let base = read(&page);
    let (p2, p3, q, q2) = (
        element(&page, 1),
        element(&page, 2),
        element(&page, 3),
        element(&page, 4),
    );
    {
        let mut txn = page.y.transact_mut();
        let f = p2.push_back(&mut txn, XmlElementPrelim::empty("futureInline"));
        f.insert_attribute(&mut txn, "payload", "must stay");
        let m = p3.push_back(&mut txn, XmlElementPrelim::empty("entityLink"));
        m.insert_attribute(&mut txn, "label", "@Ana");
        let top = page
            .f
            .insert(&mut txn, 0, XmlElementPrelim::empty("futureBlock"));
        top.insert_attribute(&mut txn, "blockId", "futureb01");
        q.push_back(&mut txn, XmlElementPrelim::empty("futureBlock"));
        let card = q2.push_back(&mut txn, XmlElementPrelim::empty("linkCard"));
        card.insert_attribute(&mut txn, "blockId", "cardbad01");
    }
    let current = read(&page);
    (page, base, current)
}

#[test]
fn unread_content_of_current_is_carried_through() {
    let (page, base, current) = pages();
    assert_eq!(
        current.doc.find_block("aaaaaa02"),
        base.doc.find_block("aaaaaa02"),
        "the inline atom is invisible"
    );
    let before = unread_elements(&page);
    assert_eq!(before.len(), 5);
    let mine = ed(&base.doc, &[text("aaaaaa01", "1 by agent")]);
    let got = rebase_read(&base, &mine, &current).unwrap_or_else(|e| panic!("{e:?}"));
    page.write(&got);
    assert_eq!(
        unread_elements(&page),
        before,
        "unread elements stay as stored, never re-created"
    );
    assert_eq!(
        read(&page)
            .doc
            .find_block("aaaaaa01")
            .map(omz_docmodel::Node::plain_text),
        Some("1 by agent".into())
    );
}

#[test]
fn agent_change_to_a_block_that_gained_unread_content_is_both_changed() {
    let (_, base, current) = pages();
    let mine = ed(&base.doc, &[text("aaaaaa02", "2 by agent")]);
    assert!(
        rebase_onto(&base.doc, &mine, &current.doc).is_ok(),
        "the documents alone cannot see it"
    );
    assert_eq!(
        named(rebase_read(&base, &mine, &current)),
        [("aaaaaa02".into(), ConflictKind::BothChanged)]
    );
    let lossy = ed(&base.doc, &[text("aaaaaa03", "3 by agent")]);
    assert_eq!(
        named(rebase_read(&base, &lossy, &current)),
        [("aaaaaa03".into(), ConflictKind::BothChanged)]
    );
    let into_quote = Op::Insert {
        parent: Some("quoteaa1".into()),
        after: None,
        node: super::edits::para("agentnew1", "x"),
    };
    let quote = ed(&base.doc, &[into_quote]);
    assert_eq!(
        named(rebase_read(&base, &quote, &current)),
        [("quoteaa1".into(), ConflictKind::BothChanged)]
    );
    let into_card_quote = Op::Insert {
        parent: Some("quoteaa2".into()),
        after: None,
        node: super::edits::para("agentnew2", "x"),
    };
    let card = ed(&base.doc, &[into_card_quote]);
    assert_eq!(
        current.damage.holders.get("cardbad01").map(String::as_str),
        Some("quoteaa2")
    );
    assert_eq!(
        named(rebase_read(&base, &card, &current)),
        [("quoteaa2".into(), ConflictKind::BothChanged)]
    );
    let same_base = rebase_read(&current, &mine, &current);
    assert!(
        same_base.is_ok(),
        "a holder the agent already read is no conflict"
    );
}

/// The budget cut: a typist pastes more than `MAX_TEXT` into the quote, so current reads up to there. Blocks past
/// the cut are kept by the write; an agent change at the cut's holder conflicts, one past it is `ChangedDeleted`.
#[test]
fn content_past_the_read_budget_is_kept_and_guarded() {
    let quote = json!({"type": "blockquote", "attrs": {"blockId": "quoteaa1"}, "content": [p("aaaaaa02", "2")]});
    let page = Page::load(&doc(json!([p("aaaaaa01", "1"), quote, p("aaaaaa03", "3")])));
    let base = read(&page);
    let q = element(&page, 1);
    {
        let mut txn = page.y.transact_mut();
        let big = q.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        big.insert_attribute(&mut txn, "blockId", "bigpara01");
        big.push_back(
            &mut txn,
            yrs::XmlTextPrelim::new("y".repeat(omz_docmodel::MAX_TEXT + 1)),
        );
    }
    let current = read(&page);
    assert!(
        current.was_cut() && current.doc.find_block("aaaaaa03").is_none(),
        "{:?}",
        current.damage.cut
    );
    assert_eq!(
        current.damage.holders.get("bigpara01").map(String::as_str),
        Some("quoteaa1")
    );
    let mine = ed(&base.doc, &[text("aaaaaa01", "1 by agent")]);
    let got = rebase_read(&base, &mine, &current).unwrap_or_else(|e| panic!("{e:?}"));
    page.write(&got);
    let tops: Vec<String> = {
        let txn = page.y.transact();
        page.f
            .children(&txn)
            .map(|c| {
                if let XmlOut::Element(e) = c {
                    e.get_string(&txn).len().to_string()
                } else {
                    "text".into()
                }
            })
            .collect()
    };
    assert_eq!(tops.len(), 3, "the block past the cut stays");
    assert!(
        tops.get(1)
            .and_then(|s| s.parse::<usize>().ok())
            .is_some_and(|n| n > omz_docmodel::MAX_TEXT)
    );
    let into_quote = Op::Insert {
        parent: Some("quoteaa1".into()),
        after: None,
        node: super::edits::para("agentnew1", "x"),
    };
    let quote = ed(&base.doc, &[into_quote]);
    assert_eq!(
        named(rebase_read(&base, &quote, &current)),
        [("quoteaa1".into(), ConflictKind::BothChanged)]
    );
    let past = ed(&base.doc, &[text("aaaaaa03", "3 by agent")]);
    assert_eq!(
        named(rebase_read(&base, &past, &current)),
        [("aaaaaa03".into(), ConflictKind::ChangedDeleted)]
    );
}
