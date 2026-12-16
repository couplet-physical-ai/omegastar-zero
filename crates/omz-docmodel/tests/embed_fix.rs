//! A stored embed whose attrs needed repair is reported against its own block.
#[cfg(test)]
mod tests {
    use omz_docmodel::{FRAGMENT, read_full};
    use yrs::{Doc as YDoc, Transact, Xml, XmlElementPrelim, XmlFragment};

    fn embed_page(url: &str) -> YDoc {
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        let mut txn = y.transact_mut();
        let e = frag.push_back(&mut txn, XmlElementPrelim::empty("embed"));
        e.insert_attribute(&mut txn, "blockId", "eprobe0001");
        e.insert_attribute(&mut txn, "url", url);
        e.insert_attribute(&mut txn, "height", "tall;position:fixed");
        drop(txn);
        y
    }

    #[test]
    fn a_repaired_embed_names_its_block() {
        let y = embed_page("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        let txn = y.transact();
        let read = read_full(&txn, &frag);
        let kind = read.doc.find_block("eprobe0001").map(|n| n.kind.clone());
        assert_eq!(kind.as_deref(), Some("embed"));
        let d = &read.damage;
        assert_eq!(d.attrs_reset, 1, "{d:?}");
        assert_eq!(
            d.attr_fixes.get("eprobe0001").map(String::as_str),
            Some("attr `height` reset")
        );
    }
}
