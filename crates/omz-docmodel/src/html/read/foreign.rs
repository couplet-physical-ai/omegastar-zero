//! Other editors' markup with a meaning in our model: Slack's paragraph breaks.
use super::flow::Flow;
use super::{Ctx, Handler, Reader};
use crate::html::arena::El;

pub(super) fn handler(el: El<'_>) -> Option<Handler> {
    let slack = el.attr("data-stringify-type") == Some("paragraph-break");
    let found: Handler = paragraph_break;
    slack.then_some(found)
}

fn paragraph_break(_: &mut Reader<'_>, _: El<'_>, _: &Ctx, flow: &mut Flow) {
    flow.flush();
}
