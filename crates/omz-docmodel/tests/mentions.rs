// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Mentions name people by id and store no address (API.md §8, STRIP): `normalize_mentions` stamps the id a caller
//! resolved on id-less mentions only and drops every email; renderers never show one.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#[cfg(test)]
#[path = "mentions/markup.rs"]
mod markup;
#[cfg(test)]
#[path = "mentions/shapes.rs"]
mod shapes;
#[cfg(test)]
#[path = "mentions/strip.rs"]
mod strip;

use omz_docmodel::{
    BlockOp, Doc, FRAGMENT, HtmlOpts, MarkdownOpts, PERSON_ID_PATTERN, PageRead, apply_ops,
    doc_schema, from_html, from_markdown, name_mentions, normalize_mentions, read_full, refs,
    to_html, to_markdown, to_markdown_with, to_text, validate,
};
use serde_json::{Value, json};
use std::collections::HashMap;
pub use strip::people;
use yrs::types::xml::XmlFragment;
use yrs::{Doc as YDoc, ReadTxn, Transact, Xml, XmlElementPrelim, XmlFragmentRef, XmlTextPrelim};

#[cfg(test)]
pub const ANA: &str = "0190a8f2-7c1d-7a3b-9c2e-0123456789ab";

#[cfg(test)]
fn mention(id: Option<&str>, email: &str) -> Value {
    json!({"type": "mention", "attrs": {"id": id, "email": email, "label": "Name"}})
}

/// Ana by id and address, Bea and Cal by address only, an import placeholder, Ana again.
#[cfg(test)]
fn page() -> Doc {
    let kids = [
        mention(Some(ANA), "ana@x.io"),
        mention(None, "bea@x.io"),
        mention(None, "cal@x.io"),
        mention(None, "cfref-3@unresolved.invalid"),
        mention(Some(ANA), "ana@x.io"),
    ];
    let p = json!({"type": "paragraph", "attrs": {"blockId": "mentionp01"}, "content": kids});
    validate(json!({"type": "doc", "content": [p]})).unwrap_or_else(|e| panic!("{e}"))
}

/// A room whose one paragraph holds a mention with `attrs` as written (old content, or a peer), then " there".
#[cfg(test)]
pub fn room_of(attrs: &[(&str, &str)]) -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    {
        let mut txn = y.transact_mut();
        let p = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        p.insert_attribute(&mut txn, "blockId", "mentionp02");
        p.push_back(&mut txn, XmlTextPrelim::new("hi "));
        let m = p.push_back(&mut txn, XmlElementPrelim::empty("mention"));
        for (k, v) in attrs {
            m.insert_attribute(&mut txn, *k, *v);
        }
        p.push_back(&mut txn, XmlTextPrelim::new(" there"));
    }
    (y, frag)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::slice;
    const BEA: &str = "0190a8f2-7c1d-7a3b-9c2e-0123456789cd";
    const CAL: &str = "0190a8f2-7c1d-7a3b-9c2e-0123456789ef";

    fn ids_of(d: &Doc) -> Vec<Option<String>> {
        let p = d
            .blocks()
            .first()
            .cloned()
            .unwrap_or_else(|| panic!("no block"));
        p.content
            .iter()
            .map(|m| m.attr_str("id").map(String::from))
            .collect()
    }

    #[test]
    fn refs_lists_mention_ids_and_id_less_addresses_apart() {
        let r = refs(&page());
        assert_eq!(
            r.mentions,
            [ANA],
            "ids only; a mention with an id and an address lists its id"
        );
        assert_eq!(
            r.mention_emails,
            ["bea@x.io", "cal@x.io"],
            "id-less, as written; placeholders are no refs"
        );
        let wire = serde_json::to_value(&r).unwrap_or_default();
        assert_eq!(wire["mentionEmails"], json!(["bea@x.io", "cal@x.io"]));
    }

    #[test]
    fn normalizing_stamps_id_less_mentions_once_never_restamps_and_drops_every_email() {
        let ps = people(
            &[
                ("ana@x.io", BEA),
                ("bea@x.io", BEA),
                ("cal@x.io", CAL),
                ("x@x.io", "nope"),
            ],
            &[],
        );
        let stamped =
            normalize_mentions(&page(), &ps).unwrap_or_else(|| panic!("Bea and Cal get ids"));
        let want = [Some(ANA), Some(BEA), Some(CAL), None, Some(ANA)].map(|s| s.map(String::from));
        assert_eq!(
            ids_of(&stamped),
            want,
            "Ana keeps her id although the map has her address"
        );
        assert!(
            normalize_mentions(&stamped, &ps).is_none(),
            "normalizing again changes nothing"
        );
        assert!(validate(stamped.to_json()).is_ok());
        let r = refs(&stamped);
        assert_eq!(
            (r.mentions, r.mention_emails),
            (vec![ANA.to_string(), BEA.into(), CAL.into()], vec![])
        );
        let label = |d: &Doc| d.blocks()[0].content[1].attr_str("label").map(String::from);
        assert_eq!(label(&stamped), Some("Name".into()), "the label stays");
        assert!(strip::no_email_attr(&stamped), "{}", stamped.to_json());
        let none = people(&[("zed@x.io", CAL)], &[]);
        let kept = normalize_mentions(&page(), &none).unwrap_or_else(|| panic!("emails go"));
        assert_eq!(
            ids_of(&kept),
            [Some(ANA), None, None, None, Some(ANA)].map(|s| s.map(String::from))
        );
        assert!(
            strip::no_email_attr(&kept) && refs(&kept).mention_emails.is_empty(),
            "an unmatched address goes"
        );
    }

    /// An agent writes the address only; once stamped, a re-read shows the id form, and markdown keeps the id.
    #[test]
    fn a_stamped_mention_keeps_its_id_through_markdown() {
        let written = from_markdown(":mention[Bea]{email=bea@x.io}\n");
        assert_eq!(refs(&written).mention_emails, ["bea@x.io"]);
        let stored = normalize_mentions(&written, &people(&[("bea@x.io", BEA)], &[]))
            .unwrap_or_else(|| panic!("stamped"));
        let md = to_markdown(&stored);
        assert!(
            md.contains(&format!("@[Bea](person:{BEA})"))
                && !md.contains("email")
                && !md.contains("bea@"),
            "{md}"
        );
        for again in [
            from_markdown(&md),
            from_markdown(&to_markdown_with(&stored, &MarkdownOpts::default())),
        ] {
            assert_eq!(refs(&again).mentions, [BEA]);
            assert_eq!(refs(&again).mention_emails, [] as [String; 0]);
        }
    }

    /// Neither id nor email (label only): a valid, unresolved mention in every format, shown as `@Ana`.
    #[test]
    fn a_mention_with_neither_id_nor_email_is_an_unresolved_mention() {
        for (format, kept) in shapes::read_every_format(None, None) {
            assert_eq!(
                kept,
                Some((vec![], vec![])),
                "{format}: a mention naming no one"
            );
        }
        let m = json!({"type": "mention", "attrs": {"label": "Ana"}});
        let d =
            validate(json!({"type": "doc", "content": [{"type": "paragraph", "content": [m]}]}));
        assert_eq!(d.ok().map(|d| to_text(&d)).as_deref(), Some("@Ana"));
        let (y, frag) = room_of(&[("label", "Ana")]);
        assert_eq!(
            to_text(&read_full(&y.transact(), &frag).doc),
            "hi @Ana there"
        );
        assert_eq!(
            to_text(&from_html(
                "<p>hi <span class=\"os-mention\">@Ana</span> there</p>"
            )),
            "hi @Ana there"
        );
    }

    const UPPER: &str = "0190A8F2-7C1D-7A3B-9C2E-0123456789AB";
    const MIXED: &str = "0190a8F2-7c1D-7A3b-9c2E-0123456789aB";

    fn one_mention(id: &str) -> Value {
        let p = json!({"type": "paragraph", "attrs": {"blockId": "mentionp02"}, "content": [mention(Some(id), "ana@x.io")]});
        json!({"type": "doc", "content": [p]})
    }

    fn room_with(id: &str) -> (YDoc, XmlFragmentRef) {
        room_of(&[("id", id), ("email", "ana@x.io")])
    }

    fn stored_with(id: &str) -> PageRead {
        let (y, frag) = room_with(id);
        read_full(&y.transact(), &frag)
    }

    fn the_mention(d: &Doc) -> Option<omz_docmodel::Node> {
        d.blocks()
            .first()
            .and_then(|p| p.content.iter().find(|m| m.kind == "mention").cloned())
    }

    /// One stored form: a person uuid of any case from any input is kept lowercase, and the stored body re-validates.
    #[test]
    fn person_ids_of_any_case_are_stored_lowercase_from_every_input() {
        for given in [UPPER, MIXED] {
            let d = validate(one_mention(given)).unwrap_or_else(|e| panic!("{given}: {e}"));
            assert_eq!(refs(&d).mentions, [ANA], "JSON write {given}");
            let again = validate(d.to_json()).unwrap_or_else(|e| panic!("{e}"));
            assert_eq!(
                again.to_json(),
                d.to_json(),
                "read back and re-validated unchanged"
            );
            let md = from_markdown(&format!(":mention[Ana]{{id={given} email=ana@x.io}}\n"));
            assert_eq!(refs(&md).mentions, [ANA], "markdown {given}");
            let span = format!(
                "<p><span class=\"os-mention\" data-id=\"{given}\" data-email=\"ana@x.io\">@Ana</span></p>"
            );
            assert_eq!(refs(&from_html(&span)).mentions, [ANA], "html {given}");
            let read = stored_with(given);
            assert_eq!(refs(&read.doc).mentions, [ANA], "stored {given}");
            assert!(
                read.damage.attr_fixes.contains_key("mentionp02"),
                "a lowered stored id is reported"
            );
            let stamped = normalize_mentions(
                &from_markdown(":mention[Bea]{email=bea@x.io}\n"),
                &people(&[("bea@x.io", given)], &[]),
            );
            assert_eq!(
                refs(&stamped.unwrap_or_else(|| panic!("stamped"))).mentions,
                [ANA],
                "map value {given}"
            );
        }
        assert!(
            stored_with(ANA).damage.attr_fixes.is_empty(),
            "a lowercase id is already canonical"
        );
    }

    /// Anything that is not a 36-character uuid is no person id: readers drop it, a JSON write is refused.
    #[test]
    fn ids_that_are_not_uuids_read_as_absent_and_are_refused_on_json_writes() {
        let uuid_37 = format!("{ANA}0");
        for given in [
            format!("person:{ANA}"),
            "ana@x.io".to_string(),
            uuid_37,
            String::new(),
        ] {
            let md = from_markdown(&format!(":mention[Ana]{{id=\"{given}\" email=ana@x.io}}\n"));
            let r = refs(&md);
            assert!(
                r.mentions.is_empty() && r.mention_emails == ["ana@x.io"],
                "markdown {given:?}: {r:?}"
            );
            let read = stored_with(&given);
            assert_eq!(
                refs(&read.doc).mention_emails,
                ["ana@x.io"],
                "stored {given:?}"
            );
            let err = validate(one_mention(&given))
                .err()
                .unwrap_or_else(|| panic!("{given:?} accepted"));
            assert_eq!(
                serde_json::to_value(&err).unwrap_or_default()["code"],
                "bad_attr",
                "{given:?}"
            );
        }
    }

    /// The crate's person-id rule is schema.json's `mention.id` pattern; `entityLink.id` has its own spec.
    #[test]
    fn person_id_pattern_is_the_schema_mention_id_pattern() {
        let spec = |node: &str| {
            doc_schema()
                .node(node)
                .and_then(|(_, n)| n.attr("id"))
                .unwrap_or_else(|| panic!("{node}"))
        };
        let pattern = |node: &str| spec(node).regex.as_ref().map(|r| r.as_str().to_string());
        assert_eq!(
            (pattern("mention").as_deref(), spec("mention").lowercase),
            (Some(PERSON_ID_PATTERN), true)
        );
        assert_eq!(spec("mention").max_length, Some(36));
        assert_ne!(
            pattern("entityLink").as_deref(),
            Some(PERSON_ID_PATTERN),
            "entityLink ids are not person ids"
        );
        assert!(!spec("entityLink").lowercase);
    }

    /// A socket client writes an UPPER-case person id straight into the room: the read lowercases it, reports it and
    /// never refuses (derive keeps reading the page).
    #[test]
    fn yjs_read_lowercases_an_upper_case_mention_id() {
        let read = stored_with(UPPER);
        assert_eq!(
            the_mention(&read.doc)
                .and_then(|m| m.attr_str("id").map(String::from))
                .as_deref(),
            Some(ANA)
        );
        let why = read
            .damage
            .attr_fixes
            .get("mentionp02")
            .cloned()
            .unwrap_or_default();
        assert!(
            why.contains("lowered"),
            "attr_fixes: {:?}",
            read.damage.attr_fixes
        );
        assert_eq!(
            refs(&read.doc).mentions,
            [ANA],
            "linked by its lowercase id"
        );
        assert!(
            validate(read.doc.to_json()).is_ok(),
            "the read page validates"
        );
    }

    /// Mention casing is a quiet fix, never damage: what derive stores as damage, ops and reads all see a clean page.
    #[test]
    fn an_upper_case_mention_id_is_a_quiet_fix_not_damage() {
        let (y, frag) = room_with(UPPER);
        let before = y.transact().state_vector();
        let read = read_full(&y.transact(), &frag);
        let d = &read.damage;
        assert!(
            d.is_empty() && d.elements == 0 && d.attrs_reset == 0,
            "{d:?}"
        );
        assert!(
            d.unreadable.is_empty()
                && d.lossy.is_empty()
                && d.unknown.is_empty()
                && d.cut.is_none()
        );
        assert_eq!(y.transact().state_vector(), before, "a read writes nothing");
        let ops = [
            json!({"op": "replace_text", "block_id": "mentionp02", "find": "there", "replace": "here"}),
            json!({"op": "set_attrs", "block_id": "mentionp02", "attrs": {"textAlign": "center"}}),
        ];
        for op in ops {
            let op: BlockOp = serde_json::from_value(op).unwrap_or_else(|e| panic!("{e}"));
            let (y, frag) = room_with(UPPER);
            let r = apply_ops(&mut y.transact_mut(), &frag, slice::from_ref(&op));
            assert!(r.is_ok(), "{op:?}: {r:?}");
        }
    }

    const DAN: &str = "0190a8f2-7c1d-7a3b-9c2e-0123456789aa";

    /// Ana and Bea by id, Dan by an id the map lacks, Cal by address only; each labelled as stored.
    fn labelled_page() -> Doc {
        let m = |id: Option<&str>, label: &str| json!({"type": "mention", "attrs": {"id": id, "email": "x@x.io", "label": label}});
        let kids = [
            m(Some(ANA), "Old Ana"),
            m(Some(BEA), "Bea"),
            m(Some(DAN), "Dan"),
            m(None, "Cal"),
        ];
        let p = json!({"type": "paragraph", "attrs": {"blockId": "mentionp04"}, "content": kids});
        validate(json!({"type": "doc", "content": [p]})).unwrap_or_else(|e| panic!("{e}"))
    }

    fn labels(d: &Doc) -> Vec<Option<String>> {
        d.blocks()[0]
            .content
            .iter()
            .map(|m| m.attr_str("label").map(String::from))
            .collect()
    }

    fn names(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    /// A read copy shows current names: a renamed person everywhere; an unknown id, an empty name and an id-less mention
    /// keep their labels; the input is never changed.
    #[test]
    fn name_mentions_shows_current_names_on_a_read_copy() {
        let d = labelled_page();
        let before = d.to_json();
        let map = names(&[(ANA, "Ana Ruiz"), (BEA, ""), (CAL, "Not Cal")]);
        let named = name_mentions(&d, &map).unwrap_or_else(|| panic!("Ana is renamed"));
        let want = ["Ana Ruiz", "Bea", "Dan", "Cal"].map(|s| Some(s.to_string()));
        assert_eq!(
            labels(&named),
            want,
            "unknown id, empty name and id-less mention keep their labels"
        );
        assert!(
            to_text(&named).contains("@Ana Ruiz") && !to_text(&named).contains("Old Ana"),
            "{}",
            to_text(&named)
        );
        assert!(
            to_markdown(&named).contains("@[Ana Ruiz](person:"),
            "{}",
            to_markdown(&named)
        );
        assert!(to_html(&named, &HtmlOpts::default()).contains(">@Ana Ruiz<"));
        assert_eq!(d.to_json(), before, "the input doc is unchanged");
        assert!(
            name_mentions(&named, &map).is_none(),
            "nothing left to change"
        );
        assert!(name_mentions(&d, &HashMap::new()).is_none());
    }

    /// A name past the label's 200 UTF-16 units is cut at a char boundary, so the copy still validates.
    #[test]
    fn a_long_name_is_cut_to_the_label_limit() {
        let long = format!("a{}", "\u{1d49c}".repeat(299));
        assert_eq!(long.chars().count(), 300);
        let named = name_mentions(&labelled_page(), &names(&[(ANA, &long)]))
            .unwrap_or_else(|| panic!("renamed"));
        let label = labels(&named)[0].clone().unwrap_or_default();
        assert_eq!(
            (label.encode_utf16().count(), label.chars().count()),
            (199, 100),
            "a surrogate pair is never split"
        );
        assert!(long.starts_with(&label));
        assert!(
            validate(named.to_json()).is_ok(),
            "{:?}",
            validate(named.to_json())
        );
    }
}
