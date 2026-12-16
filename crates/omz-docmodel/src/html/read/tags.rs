//! Plain HTML tags → handlers (after our own vocabulary and the foreign classes had their turn).
use super::{Handler, block, blocks, hard_break, image, inline, lists, skip, table};

/// The handler for a plain HTML tag; any other element is unwrapped inline.
pub(super) fn by_tag(name: &str) -> Handler {
    let fallback: Handler = inline;
    TAGS.iter()
        .find(|(t, _)| *t == name)
        .map_or(fallback, |(_, h)| *h)
}

const TAGS: &[(&str, Handler)] = &[
    ("p", blocks::paragraph),
    ("h1", blocks::heading),
    ("h2", blocks::heading),
    ("h3", blocks::heading),
    ("h4", blocks::heading),
    ("h5", blocks::heading),
    ("h6", blocks::heading),
    ("ul", lists::bullet),
    ("menu", lists::bullet),
    ("dir", lists::bullet),
    ("ol", lists::ordered),
    ("blockquote", blocks::quote),
    ("pre", blocks::code),
    ("listing", blocks::code),
    ("xmp", blocks::code),
    ("plaintext", blocks::code),
    ("hr", blocks::rule),
    ("table", table::table),
    ("img", image::image),
    ("figure", image::figure),
    ("details", blocks::expand),
    ("br", hard_break),
    ("colgroup", skip),
    ("col", skip),
    ("head", block),
    ("address", block),
    ("article", block),
    ("aside", block),
    ("body", block),
    ("caption", block),
    ("center", block),
    ("dd", block),
    ("dialog", block),
    ("div", block),
    ("dl", block),
    ("dt", block),
    ("fieldset", block),
    ("figcaption", block),
    ("footer", block),
    ("form", block),
    ("header", block),
    ("hgroup", block),
    ("html", block),
    ("legend", block),
    ("li", block),
    ("main", block),
    ("nav", block),
    ("search", block),
    ("section", block),
    ("summary", block),
    ("tbody", block),
    ("td", block),
    ("tfoot", block),
    ("th", block),
    ("thead", block),
    ("tr", block),
];
