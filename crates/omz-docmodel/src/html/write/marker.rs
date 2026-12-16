//! The markers of a render read (`crate::render`): the editor's placeholder for content this version cannot show
//! (none of its attrs or content) and the line where the page budget stopped the read.
use super::W;
use crate::model::Node;
use crate::render::marker::{self, CUT, CUT_LABEL, UNKNOWN_LABEL};

pub(super) use marker::{is_block, is_inline};

/// `div.os-unknown` among blocks, or `div.os-cut` with its sentence.
pub(super) fn block(w: &mut W<'_>, n: &Node) {
    let (class, label) = if n.kind == CUT {
        ("os-cut", CUT_LABEL)
    } else {
        ("os-unknown", UNKNOWN_LABEL)
    };
    w.raw("<div");
    w.attr("class", class);
    w.raw(">");
    w.text(label);
    w.raw("</div>");
}

/// `span.os-unknown` inside a textblock.
pub(super) fn inline(w: &mut W<'_>, _: &Node) {
    w.raw("<span class=\"os-unknown\">");
    w.text(UNKNOWN_LABEL);
    w.raw("</span>");
}
