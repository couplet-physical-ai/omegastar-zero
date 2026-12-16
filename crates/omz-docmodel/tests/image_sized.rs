// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Images with and without a stored size against the editor's golden `image-sized.canonical.html` (rendered with a
//! file URL service answering `/files/<attachmentId>`), and the pending box for external images.
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
#![expect(clippy::similar_names, reason = "short names in generated test cases")]
#[cfg(test)]
mod canonical_html;

use canonical_html::{
    El, canonical, canonicalize, class, extra_attr, find_all, first_difference, html_of, parse,
    serialize,
};
use omz_docmodel::{Doc, HtmlOpts, Node, from_html, to_html, validate};
use serde_json::{Value, json};
use std::sync::Arc;

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../../../contract/docs/schema/fixtures/image-sized.json");
    const GOLDEN: &str =
        include_str!("../../../contract/docs/schema/fixtures/image-sized.canonical.html");

    fn fixture() -> Doc {
        let json: Value = serde_json::from_str(FIXTURE).unwrap_or_else(|e| panic!("fixture: {e}"));
        validate(json).unwrap_or_else(|e| panic!("fixture must validate: {e}"))
    }

    fn files() -> HtmlOpts {
        HtmlOpts {
            attachment_url: Some("/files/{id}".into()),
            ..HtmlOpts::default()
        }
    }

    /// CANONICAL.md row "node attrs the view does not show": ids and the stored width ride as `data-*`.
    fn round_trip_attrs(ours: &mut El) {
        let mut figures = Vec::new();
        find_all(ours, &class("os-image"), &mut figures);
        assert_eq!(figures.len(), 3);
        let want: [&[(&str, &str)]; 3] = [
            &[
                ("data-attachment-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789b1"),
                ("data-width", "480"),
            ],
            &[("data-attachment-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789b2")],
            &[("data-attachment-id", "019a8f2e-7c1d-7a3b-9c2e-0123456789b3")],
        ];
        let mut at = 0;
        edit_figures(ours, &mut |fig| {
            want[at].iter().for_each(|(k, v)| extra_attr(fig, k, v));
            at += 1;
        });
    }

    fn edit_figures(el: &mut El, f: &mut dyn FnMut(&mut El)) {
        for kid in &mut el.kids {
            let canonical_html::Tree::El(e) = kid else {
                continue;
            };
            if e.has_class("os-image") {
                f(e);
            } else {
                edit_figures(e, f);
            }
        }
    }

    #[test]
    fn sized_images_are_the_clients_exactly() {
        let doc = fixture();
        let mut ours = canonicalize(parse(&to_html(&doc, &files())));
        round_trip_attrs(&mut ours);
        let (mut a, mut b) = (String::new(), String::new());
        serialize(&ours, &mut a);
        serialize(&canonicalize(parse(GOLDEN)), &mut b);
        assert!(a == b, "{}", first_difference(&a, &b));
        assert_eq!(
            from_html(&to_html(&doc, &files())),
            doc,
            "and it reads back exactly"
        );
    }

    fn image(attrs: Value) -> Doc {
        let mut a = json!({"blockId": "imgaaaaaaa", "alt": "", "src": null, "attachmentId": null});
        a.as_object_mut()
            .into_iter()
            .for_each(|m| m.extend(attrs.as_object().cloned().unwrap_or_default()));
        let doc = json!({"type": "doc", "content": [{"type": "image", "attrs": a}]});
        validate(doc).unwrap_or_else(|e| panic!("{e}"))
    }

    fn figure(doc: &Doc, opts: &HtmlOpts) -> String {
        let mut figs = Vec::new();
        let root = canonicalize(parse(&to_html(doc, opts)));
        find_all(&root, &class("os-image"), &mut figs);
        figs.first().map_or_default(|f| html_of(f))
    }

    #[test]
    fn external_images_are_pending_unless_the_host_proxies_them() {
        let sized = image(
            json!({"src": "https://www.cdn.example/a.png", "naturalWidth": 300, "naturalHeight": 200}),
        );
        let pending = concat!(
            "<figure class=\"os-image\" data-align=\"center\" data-block-id=\"imgaaaaaaa\" data-natural-height=\"200\" ",
            "data-natural-width=\"300\"><div class=\"os-image-frame\" style=\"width: 300px\"><div aria-label=\"Image from ",
            "cdn.example\" class=\"is-pending os-image-missing\" role=\"img\" style=\"aspect-ratio: 300 / 200\"><span ",
            "class=\"os-image-host\">cdn.example</span><a href=\"https://www.cdn.example/a.png\" rel=\"noopener noreferrer ",
            "nofollow\" target=\"_blank\">Open original</a></div></div></figure>"
        );
        assert_eq!(
            figure(&sized, &HtmlOpts::default()),
            pending,
            "no proxy hook"
        );
        let same = HtmlOpts {
            image_proxy: Some(Arc::new(|u: &str| Some(u.to_string()))),
            ..HtmlOpts::default()
        };
        assert_eq!(
            figure(&sized, &same),
            pending,
            "a hook answering the same URL does not proxy it"
        );
        let proxy = Arc::new(|u: &str| Some(format!("/api/v1/unfurl/image?u={u}")));
        let proxied = figure(
            &sized,
            &HtmlOpts {
                image_proxy: Some(proxy),
                ..HtmlOpts::default()
            },
        );
        assert!(
            proxied.contains("src=\"/api/v1/unfurl/image?u=https://www.cdn.example/a.png\""),
            "{proxied}"
        );
        assert!(
            proxied.contains("style=\"aspect-ratio: 300 / 200\" width=\"300\""),
            "{proxied}"
        );
        for doc in [
            sized,
            image(json!({"src": "https://cdn.example/b.png", "alt": "A plot"})),
        ] {
            let out = to_html(&doc, &HtmlOpts::default());
            assert!(!out.contains("<img"), "never a third-party <img>: {out}");
            assert_eq!(
                from_html(&out),
                doc,
                "the pending box reads back to the same image"
            );
        }
    }

    #[test]
    fn pending_labels_and_alts_read_back_exactly() {
        let alts = ["", "A plot", "Image from cdn.example", "Image unavailable"];
        for alt in alts {
            let doc = image(json!({"src": "https://cdn.example/b.png", "alt": alt}));
            let out = to_html(&doc, &HtmlOpts::default());
            assert_eq!(from_html(&out), doc, "alt {alt:?}: {out}");
        }
        let unlabelled = figure(
            &image(json!({"src": "https://cdn.example/b.png"})),
            &HtmlOpts::default(),
        );
        assert!(
            unlabelled.contains("aria-label=\"Image from cdn.example\""),
            "{unlabelled}"
        );
    }

    #[test]
    fn sizes_reach_the_markup_only_as_positive_integers() {
        let none = figure(
            &image(json!({"attachmentId": "019a8f2e-7c1d-7a3b-9c2e-0123456789b3"})),
            &files(),
        );
        assert!(
            !none.contains("aspect-ratio") && !none.contains("width=") && !none.contains("height="),
            "{none}"
        );
        assert!(
            none.contains("decoding=\"async\"") && none.contains("loading=\"lazy\""),
            "{none}"
        );
        let mut node = Node::element("image", serde_json::Map::new(), Vec::new());
        node.attrs.insert("naturalWidth".into(), json!(640.0));
        node.attrs.insert("naturalHeight".into(), json!(360));
        node.attrs.insert(
            "attachmentId".into(),
            json!("019a8f2e-7c1d-7a3b-9c2e-0123456789b3"),
        );
        let doc = omz_docmodel::repair(Node::element("doc", serde_json::Map::new(), vec![node]));
        let out = canonical(&to_html(&doc, &files()));
        assert!(
            out.contains("height=\"360\"") && out.contains("aspect-ratio: 640 / 360"),
            "{out}"
        );
        let standalone = to_html(
            &fixture(),
            &HtmlOpts {
                standalone: true,
                ..files()
            },
        );
        assert_eq!(
            standalone.matches("loading=\"lazy\"").count(),
            3,
            "lazy in the standalone page too"
        );
    }
}
