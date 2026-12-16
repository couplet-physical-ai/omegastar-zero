//! Hostile markers: `<!-- os-unknown -->` typed as text (paragraph, code block, inline code) is content, never eaten
//! nor counted; only real markers (comment, `span.os-unknown`) count, and only in blocks holding unread inline.
#![expect(clippy::similar_names, reason = "short names in generated test cases")]
use super::cases::{PL, PU, fresh, ids};
use super::page::{page, save, state};
use omz_docmodel::{
    HtmlOpts, WriteSource, from_html, from_html_onto, from_markdown_onto, read_full, render_page,
    to_html, to_markdown_with,
};
use serde_json::json;
use yrs::Transact;

const MARKER: &str = "<!-- os-unknown -->";
const SPAN: &str = "<span class=\"os-unknown\">Content this version cannot show</span>";

/// A page whose text holds the marker as typed content, everywhere it can.
fn typed() -> serde_json::Value {
    let text = |t: &str| json!({"type": "text", "text": t});
    let code = json!({"type": "text", "text": MARKER, "marks": [{"type": "code"}]});
    json!({"type": "doc", "content": [
        {"type": "paragraph", "attrs": {"blockId": "pt00000001"}, "content": [text(&format!("see {MARKER} here"))]},
        {"type": "paragraph", "attrs": {"blockId": "pt00000002"}, "content": [text(MARKER)]},
        {"type": "codeBlock", "attrs": {"blockId": "pc00000001"}, "content": [text(MARKER)]},
        {"type": "paragraph", "attrs": {"blockId": "pt00000003"}, "content": [text("inline "), code, text(" code")]}
    ]})
}

#[test]
fn typed_markers_round_trip_byte_identical() {
    let (y, f) = page(&typed(), true);
    let s0 = state(&y);
    let read = read_full(&y.transact(), &f);
    let rendered = render_page(&y.transact(), &f);
    let mds = [
        to_markdown_with(&read.doc, &ids()),
        rendered.markdown(&ids()),
    ];
    let htmls = [
        to_html(&read.doc, &HtmlOpts::default()),
        rendered.html(&HtmlOpts::default()),
    ];
    for md in mds {
        let next = from_markdown_onto(&read.doc, &md);
        save(&y, &f, &next, WriteSource::Markdown(&md)).unwrap_or_else(|e| panic!("{e}"));
        assert!(
            state(&y) == s0,
            "markdown write changed typed markers:\n{md}"
        );
    }
    for html in htmls {
        let next = from_html_onto(&read.doc, &html);
        save(&y, &f, &next, WriteSource::Html(&html)).unwrap_or_else(|e| panic!("{e}"));
        assert!(state(&y) == s0, "HTML write changed typed markers:\n{html}");
    }
}

#[test]
fn typed_markers_never_stand_for_a_lost_real_one_in_markdown() {
    let pg = fresh(true);
    let s0 = state(&pg.y);
    let real = pg.rendered_md();
    for fake in [
        "\\<!-- os-unknown -->",
        "`<!-- os-unknown -->`",
        "&lt;!-- os-unknown --&gt;",
    ] {
        let md = real
            .replacen(MARKER, "", 1)
            .replace("world and more", &format!("world {fake} and more"));
        let next = from_markdown_onto(&pg.read().doc, &md);
        let err = save(&pg.y, &pg.f, &next, WriteSource::Markdown(&md)).err();
        assert_eq!(
            err.map(|e| e.block_ids().join(",")),
            Some(PU.to_string()),
            "not refused with {fake}:\n{md}"
        );
        assert!(state(&pg.y) == s0, "a refused write changed the page");
    }
}

#[test]
fn typed_markers_never_stand_for_a_lost_real_one_in_html() {
    let pg = fresh(true);
    let s0 = state(&pg.y);
    let real = pg.rendered_html();
    let fakes = [
        format!("<code>{SPAN}</code>"),
        "&lt;span class=\"os-unknown\"&gt;".to_string(),
        format!("<pre>{SPAN}</pre>"),
    ];
    for fake in fakes {
        let html = real
            .replacen(SPAN, "", 1)
            .replace("world and more", &format!("world {fake} and more"));
        let next = from_html_onto(&pg.read().doc, &html);
        let err = save(&pg.y, &pg.f, &next, WriteSource::Html(&html)).err();
        assert_eq!(
            err.map(|e| e.block_ids().join(",")),
            Some(PU.to_string()),
            "not refused with {fake}:\n{html}"
        );
        assert!(state(&pg.y) == s0, "a refused write changed the page");
    }
}

#[test]
fn a_real_marker_where_nothing_is_unread_adds_and_refuses_nothing() {
    let pg = fresh(true);
    let md = pg
        .rendered_md()
        .replace("Other text", &format!("Other {MARKER}text"));
    let next = from_markdown_onto(&pg.read().doc, &md);
    save(&pg.y, &pg.f, &next, WriteSource::Markdown(&md)).unwrap_or_else(|e| panic!("{e}"));
    pg.intact();
    assert_eq!(pg.line("po00000001"), "Other text");
    let md = pg
        .rendered_md()
        .replacen(MARKER, "", 1)
        .replace("world and more", "world and MORE");
    let md = md.replace("Other text", &format!("Other {MARKER}text"));
    let err = save(
        &pg.y,
        &pg.f,
        &from_markdown_onto(&pg.read().doc, &md),
        WriteSource::Markdown(&md),
    )
    .err();
    assert_eq!(
        err.map(|e| e.block_ids().join(",")),
        Some(PU.to_string()),
        "{md}"
    );
}

/// The HTML reader (eb-html) and the check see the same markers: a real span is skipped by `from_html` and counts;
/// one inside `code` stays text and does not count.
#[test]
fn html_reader_and_check_agree_on_real_markers() {
    let pg = fresh(true);
    let real = pg.rendered_html();
    let mut parts = real.splitn(3, SPAN);
    let (a, b, c) = (
        parts.next().unwrap_or(""),
        parts.next().unwrap_or(""),
        parts.next().unwrap_or(""),
    );
    let html =
        format!("{a}<code>{SPAN}</code>{b}{SPAN}{c}").replace("world and more", "world and MORE");
    let html = html.replace(" tail", " TAIL");
    let read = from_html(&html);
    let text = omz_docmodel::to_text(&read);
    assert_eq!(
        text.matches("Content this version cannot show").count(),
        1,
        "reader: {text}"
    );
    let err = save(
        &pg.y,
        &pg.f,
        &from_html_onto(&pg.read().doc, &html),
        WriteSource::Html(&html),
    )
    .err();
    assert_eq!(
        err.map(|e| e.block_ids().join(",")),
        Some(PU.to_string()),
        "check:\n{html}"
    );
    let html = format!("{a}{SPAN}{b}{SPAN}{c}").replace(" tail", " TAIL");
    save(
        &pg.y,
        &pg.f,
        &from_html_onto(&pg.read().doc, &html),
        WriteSource::Html(&html),
    )
    .unwrap_or_else(|e| panic!("{e}"));
    pg.intact();
    assert_eq!(pg.line(PL), "item [futureInline] TAIL");
}

/// The check's first-choice token, typed into the page (in a paragraph and right after a real marker), changes
/// neither the counts nor the refusal.
#[test]
fn typed_first_choice_token_changes_nothing() {
    let token = "\u{10FFF0}\u{10FFF3}\u{10FFF1}0\u{10FFF2}";
    let pg = fresh(true);
    let s0 = state(&pg.y);
    let lose_pu = pg
        .rendered_md()
        .replacen(MARKER, "", 1)
        .replace("world and more", "world and MORE");
    let typed = lose_pu
        .replace("Other text", &format!("Other {token} text"))
        .replace(MARKER, &format!("{MARKER}{token}"));
    assert!(typed.contains(&format!("{MARKER}{token}")), "{typed}");
    for md in [&lose_pu, &typed] {
        let err = save(
            &pg.y,
            &pg.f,
            &from_markdown_onto(&pg.read().doc, md),
            WriteSource::Markdown(md),
        )
        .err();
        assert_eq!(
            err.map(|e| e.block_ids().join(",")),
            Some(PU.to_string()),
            "{md}"
        );
        assert!(state(&pg.y) == s0, "a refused write changed the page");
    }
    let keep = pg.rendered_md().replace("world and more", "world and MORE");
    let typed = keep
        .replace("Other text", &format!("Other {token} text"))
        .replace(MARKER, &format!("{MARKER}{token}"));
    save(
        &pg.y,
        &pg.f,
        &from_markdown_onto(&pg.read().doc, &typed),
        WriteSource::Markdown(&typed),
    )
    .unwrap_or_else(|e| panic!("{e}\n{typed}"));
    pg.intact();
    assert_eq!(
        pg.line(PU),
        format!("Hello [futureInline]{token}world and MORE")
    );
}
