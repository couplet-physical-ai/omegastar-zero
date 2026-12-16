// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Hand cases: an unknown inline element (`futureInline` between runs) and a lossy atom (an entityLink without kind
//! and id, read as its label `@Ana`) under word edits, unchanged saves, removed placeholders and omitted blocks, in every format.
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
use super::page::{Seen, edit, line, page, save, save_plain, state, unread, without};
use omz_docmodel::{
    Doc, HtmlOpts, MarkdownOpts, PageRead, WriteSource, from_html_onto, from_markdown_onto,
    read_full, render_page, to_html, to_markdown_with,
};
use serde_json::{Value, json};
use yrs::{Doc as YDoc, Transact, XmlFragmentRef};

pub(crate) const PU: &str = "pu00000001";
pub(crate) const PM: &str = "pm00000001";
pub(crate) const PL: &str = "pl00000001";
const UNKNOWN_LINE: &str = "Hello [futureInline]world and more";
const LINK_LINE: &str = "Ping [entityLink] about the plan";
const MARKER: &str = "<!-- os-unknown -->";

/// heading, a paragraph with `futureInline` between runs, one with a kind- and id-less entityLink, a list item holding
/// another `futureInline`, a plain paragraph.
pub(crate) fn fixture() -> Value {
    let unknown = json!({"type": "futureInline", "attrs": {"flavor": "newer", "weight": 3},
        "content": [{"type": "text", "text": "hidden inner"}]});
    let text = |t: &str| json!({"type": "text", "text": t});
    json!({"type": "doc", "content": [
        {"type": "heading", "attrs": {"blockId": "hd00000001", "level": 2}, "content": [text("Plan")]},
        {"type": "paragraph", "attrs": {"blockId": PU}, "content": [text("Hello "), unknown, text("world and more")]},
        {"type": "paragraph", "attrs": {"blockId": PM}, "content": [text("Ping "),
            {"type": "entityLink", "attrs": {"label": "@Ana"}}, text(" about the plan")]},
        {"type": "bulletList", "attrs": {"blockId": "bl00000001"}, "content": [
            {"type": "listItem", "attrs": {"blockId": "li00000001"}, "content": [
                {"type": "paragraph", "attrs": {"blockId": PL}, "content": [text("item "), unknown, text(" tail")]}]}]},
        {"type": "paragraph", "attrs": {"blockId": "po00000001"}, "content": [text("Other text")]}
    ]})
}

pub(crate) struct Pg {
    pub y: YDoc,
    pub f: XmlFragmentRef,
    pub before: Vec<Seen>,
}

pub(crate) fn fresh(utf16: bool) -> Pg {
    let (y, f) = page(&fixture(), utf16);
    let before = unread(&y, &f);
    assert_eq!(before.len(), 3, "planted: {before:?}");
    Pg { y, f, before }
}

impl Pg {
    pub(crate) fn read(&self) -> PageRead {
        read_full(&self.y.transact(), &self.f)
    }

    pub(crate) fn md(&self) -> String {
        to_markdown_with(&self.read().doc, &ids())
    }

    pub(crate) fn rendered_md(&self) -> String {
        render_page(&self.y.transact(), &self.f).markdown(&ids())
    }

    pub(crate) fn rendered_html(&self) -> String {
        render_page(&self.y.transact(), &self.f).html(&HtmlOpts::default())
    }

    pub(crate) fn line(&self, id: &str) -> String {
        line(&self.y, &self.f, id).unwrap_or_else(|| panic!("block {id} gone"))
    }

    /// Every planted element is still there: the same Yjs item, attrs and content, in the same block.
    pub(crate) fn intact(&self) {
        assert_eq!(
            unread(&self.y, &self.f),
            self.before,
            "an unread inline element changed"
        );
    }
}

pub(crate) fn ids() -> MarkdownOpts<'static> {
    MarkdownOpts {
        block_ids: true,
        ..MarkdownOpts::default()
    }
}

fn md_doc(pg: &Pg, md: &str) -> Doc {
    from_markdown_onto(&pg.read().doc, md)
}

#[test]
fn json_word_edits_keep_the_unknown_inline_in_place() {
    for utf16 in [false, true] {
        let pg = fresh(utf16);
        let next = edit(&pg.read().doc, PU, "world and more", "world and much more");
        save(&pg.y, &pg.f, &next, WriteSource::Json).unwrap_or_else(|e| panic!("{e}"));
        pg.intact();
        assert_eq!(pg.line(PU), "Hello [futureInline]world and much more");
        let next = edit(&pg.read().doc, PU, "Hello ", "Hi there ");
        save(&pg.y, &pg.f, &next, WriteSource::Json).unwrap_or_else(|e| panic!("{e}"));
        pg.intact();
        assert_eq!(pg.line(PU), "Hi there [futureInline]world and much more");
    }
}

#[test]
fn json_word_edit_keeps_the_lossy_link_and_its_text_once() {
    let pg = fresh(true);
    let next = edit(&pg.read().doc, PM, "about the plan", "about the new plan");
    save(&pg.y, &pg.f, &next, WriteSource::Json).unwrap_or_else(|e| panic!("{e}"));
    pg.intact();
    assert_eq!(pg.line(PM), "Ping [entityLink] about the new plan");
}

/// Markdown without markers (`to_markdown` of the read) still carries the lossy text, but an edited block holding
/// an unknown element has no marker for it: refused.
#[test]
fn markdown_without_markers_keeps_lossy_and_refuses_unknown_edits() {
    let pg = fresh(true);
    let md = pg.md().replace("about the plan", "about the PLAN");
    save(&pg.y, &pg.f, &md_doc(&pg, &md), WriteSource::Markdown(&md))
        .unwrap_or_else(|e| panic!("{e}"));
    pg.intact();
    assert_eq!(pg.line(PM), "Ping [entityLink] about the PLAN");
    let s0 = state(&pg.y);
    let md = pg.md().replace("world and more", "world and MORE");
    let err = save(&pg.y, &pg.f, &md_doc(&pg, &md), WriteSource::Markdown(&md)).err();
    let err = err.unwrap_or_else(|| panic!("not refused:\n{md}"));
    assert_eq!(
        (err.block_ids(), err.blocks[0].placeholders.clone()),
        (vec![PU], vec![MARKER.to_string()])
    );
    assert!(state(&pg.y) == s0, "a refused write changed the page");
}

#[test]
fn rendered_markdown_markers_are_read_as_nothing() {
    let pg = fresh(true);
    let md = pg.rendered_md();
    assert_eq!(md.matches("<!-- os-unknown -->").count(), 2, "{md}");
    let md = md
        .replace("world and more", "world and MORE")
        .replace("item ", "item one ");
    save(&pg.y, &pg.f, &md_doc(&pg, &md), WriteSource::Markdown(&md))
        .unwrap_or_else(|e| panic!("{e}"));
    pg.intact();
    assert_eq!(pg.line(PU), "Hello [futureInline]world and MORE");
    assert_eq!(pg.line(PL), "item one [futureInline] tail");
}

#[test]
fn html_word_edits_keep_both() {
    let pg = fresh(false);
    let html =
        to_html(&pg.read().doc, &HtmlOpts::default()).replace("about the plan", "about the PLAN");
    let next = from_html_onto(&pg.read().doc, &html);
    save(&pg.y, &pg.f, &next, WriteSource::Html(&html)).unwrap_or_else(|e| panic!("{e}"));
    pg.intact();
    assert_eq!(pg.line(PM), "Ping [entityLink] about the PLAN");
    assert_eq!(pg.line(PU), UNKNOWN_LINE);
}

/// Depends on the HTML reader skipping `span.os-unknown` (eb-html).
#[test]
fn rendered_html_markers_are_read_as_nothing() {
    let pg = fresh(true);
    let html = pg.rendered_html();
    assert_eq!(html.matches("class=\"os-unknown\"").count(), 2, "{html}");
    let html = html.replace("world and more", "world and MORE");
    let next = from_html_onto(&pg.read().doc, &html);
    save(&pg.y, &pg.f, &next, WriteSource::Html(&html)).unwrap_or_else(|e| panic!("{e}"));
    pg.intact();
    assert_eq!(pg.line(PU), "Hello [futureInline]world and MORE");
}

#[test]
fn unchanged_saves_write_nothing_in_every_format() {
    let pg = fresh(true);
    let s0 = state(&pg.y);
    let read = pg.read();
    let md = pg.md();
    let rmd = pg.rendered_md();
    let html = to_html(&read.doc, &HtmlOpts::default());
    let saves: [(&str, Doc, WriteSource<'_>); 4] = [
        ("json", read.doc.clone(), WriteSource::Json),
        (
            "markdown",
            from_markdown_onto(&read.doc, &md),
            WriteSource::Markdown(&md),
        ),
        (
            "rendered markdown",
            from_markdown_onto(&read.doc, &rmd),
            WriteSource::Markdown(&rmd),
        ),
        (
            "html",
            from_html_onto(&read.doc, &html),
            WriteSource::Html(&html),
        ),
    ];
    for (name, next, source) in saves {
        save(&pg.y, &pg.f, &next, source).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert!(
            state(&pg.y) == s0,
            "{name}: an unchanged save changed the Yjs state"
        );
    }
}

#[test]
fn removing_the_lossy_text_from_an_edited_block_is_refused() {
    let pg = fresh(true);
    let s0 = state(&pg.y);
    let next = edit(&pg.read().doc, PM, "@Ana about", "about");
    let err = save(&pg.y, &pg.f, &next, WriteSource::Json)
        .err()
        .unwrap_or_else(|| panic!("not refused"));
    assert_eq!(err.block_ids(), [PM]);
    assert_eq!(err.blocks[0].placeholders, ["@Ana"]);
    assert_eq!(err.code(), "unread_content");
    assert!(err.hint().contains("`@Ana`"), "{}", err.hint());
    assert!(state(&pg.y) == s0, "a refused write changed the page");
    let md = pg
        .md()
        .replace("Ping @Ana about the plan", "Ping about the PLAN");
    let err = save(&pg.y, &pg.f, &md_doc(&pg, &md), WriteSource::Markdown(&md)).err();
    assert_eq!(
        err.map(|e| e.block_ids().join(",")),
        Some(PM.to_string()),
        "{md}"
    );
    assert!(state(&pg.y) == s0, "a refused write changed the page");
}

#[test]
fn write_y_alone_never_deletes_the_element_whose_placeholder_went() {
    let pg = fresh(true);
    let next = edit(&pg.read().doc, PM, "@Ana about", "about");
    omz_docmodel::write_y(&mut pg.y.transact_mut(), &pg.f, &next);
    pg.intact();
}

#[test]
fn removing_a_real_marker_from_an_edited_block_is_refused() {
    let pg = fresh(true);
    let s0 = state(&pg.y);
    let md = pg
        .rendered_md()
        .replacen("<!-- os-unknown -->", "", 1)
        .replace("world and more", "world and MORE");
    let err = save(&pg.y, &pg.f, &md_doc(&pg, &md), WriteSource::Markdown(&md)).err();
    let err = err.unwrap_or_else(|| panic!("not refused:\n{md}"));
    assert_eq!(err.block_ids(), [PU]);
    assert_eq!(err.blocks[0].placeholders, ["<!-- os-unknown -->"]);
    assert!(state(&pg.y) == s0, "a refused write changed the page");
    let md = pg.rendered_md().replacen("<!-- os-unknown -->", "", 1);
    save(&pg.y, &pg.f, &md_doc(&pg, &md), WriteSource::Markdown(&md))
        .unwrap_or_else(|e| panic!("unedited: {e}"));
    assert!(state(&pg.y) == s0, "a block left as it was changed");
}

/// JSON has no marker: an edit not wholly on one side of an unknown element in both alignments (text changed around
/// it, inserted at it, or ` tail` -> `tail`: either space may go) is refused; one-sided edits keep it in place.
#[test]
fn json_edits_touching_the_unknown_inline_are_refused() {
    let pg = fresh(true);
    let s0 = state(&pg.y);
    let touching = [
        (PU, "Hello world and more", "Bye"),
        (PL, "item ", "item one "),
        (PL, " tail", "tail"),
    ];
    for (id, from, to) in touching {
        let next = edit(&pg.read().doc, id, from, to);
        let err = save(&pg.y, &pg.f, &next, WriteSource::Json).err();
        let err = err.unwrap_or_else(|| panic!("`{from}` -> `{to}` not refused"));
        assert_eq!(err.block_ids(), [id]);
        assert!(
            err.blocks[0].ambiguous && err.blocks[0].placeholders.is_empty(),
            "{err:?}"
        );
        assert!(err.hint().contains(MARKER), "{}", err.hint());
        assert!(state(&pg.y) == s0, "a refused write changed the page");
    }
    let next = edit(&pg.read().doc, PU, "Hello ", "Hi, hello ");
    save(&pg.y, &pg.f, &next, WriteSource::Json).unwrap_or_else(|e| panic!("{e}"));
    pg.intact();
    assert_eq!(pg.line(PU), "Hi, hello [futureInline]world and more");
    let pg = fresh(true);
    let sided = [
        (PU, "Hello ", "Hi", "Hi[futureInline]world and more"),
        (PL, " tail", "-tail", "item [futureInline]-tail"),
    ];
    for (id, from, to, want) in sided {
        let next = edit(&pg.read().doc, id, from, to);
        save(&pg.y, &pg.f, &next, WriteSource::Json)
            .unwrap_or_else(|e| panic!("`{from}` -> `{to}`: {e}"));
        pg.intact();
        assert_eq!(
            pg.line(id),
            want,
            "the change lies entirely on one side in every alignment"
        );
    }
}

/// The holder rule (eb-holder, write.rs): an omitted block holding unread inline content stays, reduced to it.
#[test]
fn omitting_a_block_keeps_its_unread_inline_in_every_format() {
    let make = |pg: &Pg, f: usize| -> (Doc, String) {
        let read = pg.read();
        let gone = without(&without(&read.doc, PU), PM);
        match f {
            0 => (gone, String::new()),
            1 => {
                let md = to_markdown_with(&gone, &ids());
                (from_markdown_onto(&read.doc, &md), md)
            }
            _ => {
                let html = to_html(&gone, &HtmlOpts::default());
                (from_html_onto(&read.doc, &html), html)
            }
        }
    };
    for f in 0..3 {
        let pg = fresh(true);
        let (next, body) = make(&pg, f);
        let source = [
            WriteSource::Json,
            WriteSource::Markdown(&body),
            WriteSource::Html(&body),
        ][f];
        save(&pg.y, &pg.f, &next, source).unwrap_or_else(|e| panic!("format {f}: {e}"));
        pg.intact();
        assert_eq!(pg.line(PU), "[futureInline]", "format {f}");
        assert_eq!(pg.line(PM), "[entityLink]", "format {f}");
    }
}

#[test]
fn reads_mark_the_damage() {
    let pg = fresh(true);
    let read = pg.read();
    assert!(
        read.damage.lossy.contains_key(PM) && read.damage.lossy.contains_key(PU),
        "{:?}",
        read.damage
    );
    assert_eq!(
        read.damage
            .unknown
            .iter()
            .filter(|u| u.in_block.as_deref() == Some(PU))
            .count(),
        1
    );
    assert_eq!(pg.line(PU), UNKNOWN_LINE);
    assert_eq!(pg.line(PM), LINK_LINE);
}

/// An insertion exactly at the unknown element is ambiguous by text alone: markdown places the element at the real
/// marker (`write_y_checked`); JSON cannot say, so it is refused.
#[test]
fn insertion_at_the_element_follows_the_marker() {
    let pg = fresh(true);
    let md = pg.rendered_md().replace(
        "item <!-- os-unknown --> tail",
        "item one <!-- os-unknown --> tail",
    );
    assert!(md.contains("item one <!-- os-unknown --> tail"), "{md}");
    save(&pg.y, &pg.f, &md_doc(&pg, &md), WriteSource::Markdown(&md))
        .unwrap_or_else(|e| panic!("{e}"));
    pg.intact();
    assert_eq!(pg.line(PL), "item one [futureInline] tail");
    let md = pg.rendered_md().replace(
        "item one <!-- os-unknown --> tail",
        "item one <!-- os-unknown -->two tail",
    );
    save(&pg.y, &pg.f, &md_doc(&pg, &md), WriteSource::Markdown(&md))
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(pg.line(PL), "item one [futureInline]two tail");
    let pg = fresh(true);
    let next = edit(&pg.read().doc, PL, "item ", "item one ");
    let err = save(&pg.y, &pg.f, &next, WriteSource::Json).err();
    assert!(
        err.is_some_and(|e| e.blocks[0].ambiguous),
        "a JSON insertion at the element must be refused"
    );
}

/// The two-call form (check, then plain `write_y`) keeps the elements too; only the marker position is lost.
#[test]
fn check_then_plain_write_y_keeps_the_elements() {
    let pg = fresh(true);
    let md = pg
        .rendered_md()
        .replace("world and more", "world and MORE")
        .replace("item ", "item one ");
    save_plain(&pg.y, &pg.f, &md_doc(&pg, &md), WriteSource::Markdown(&md))
        .unwrap_or_else(|e| panic!("{e}"));
    pg.intact();
    assert_eq!(pg.line(PU), "Hello [futureInline]world and MORE");
}

/// The same through rendered HTML: the element goes where the `span.os-unknown` is.
#[test]
fn insertion_at_the_element_follows_the_html_marker() {
    let pg = fresh(true);
    let span = "<span class=\"os-unknown\">Content this version cannot show</span>";
    let html = pg.rendered_html().replace(
        &format!("item {span} tail"),
        &format!("item one {span} tail"),
    );
    assert!(html.contains(&format!("item one {span}")), "{html}");
    let next = from_html_onto(&pg.read().doc, &html);
    save(&pg.y, &pg.f, &next, WriteSource::Html(&html)).unwrap_or_else(|e| panic!("{e}"));
    pg.intact();
    assert_eq!(pg.line(PL), "item one [futureInline] tail");
}
