//! The task engine's mention markup, `<span data-type="kaneo-mention" data-id="<engine user id>">@Name</span>`.
//! OMZ text holds `@[Name](person:<uuid>)`, read and written by `omz_mentions::markup` as in every module.
//! Both directions keep everything else as it is.

use omz_mentions::markup::{self, PERSON};
use uuid::Uuid;

const SPAN_OPEN: &str = "<span";
const SPAN_CLOSE: &str = "</span>";
const MENTION_TYPE: &str = "data-type=\"kaneo-mention\"";
const ID_ATTRIBUTE: &str = "data-id=\"";

/// A mention span found in engine text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Span {
    pub(crate) label: String,
    pub(crate) user: String,
    pub(crate) len: usize,
}

/// Reads a `kaneo-mention` span at the start of `text`.
pub(crate) fn span_at(text: &str) -> Option<Span> {
    let rest = text.strip_prefix(SPAN_OPEN)?;
    let open_end = rest.find('>')?;
    let attributes = rest.get(..open_end)?;
    if !attributes.contains(MENTION_TYPE) {
        return None;
    }
    let id_start = attributes.find(ID_ATTRIBUTE)? + ID_ATTRIBUTE.len();
    let id_len = attributes.get(id_start..)?.find('"')?;
    let user = unescape(attributes.get(id_start..id_start + id_len)?);
    let inner = rest.get(open_end + 1..)?;
    let close = inner.find(SPAN_CLOSE)?;
    let shown = unescape(inner.get(..close)?);
    let label = shown.strip_prefix('@').unwrap_or(&shown).to_owned();
    let len = SPAN_OPEN.len() + open_end + 1 + close + SPAN_CLOSE.len();
    Some(Span { label, user, len })
}

/// The engine's span for a mention of engine user `user` shown as `label`.
pub(crate) fn span(label: &str, user: &str) -> String {
    format!(
        "<span {MENTION_TYPE} {ID_ATTRIBUTE}{}\">@{}</span>",
        escape(user),
        escape(label)
    )
}

/// Rewrites OMZ person mentions for the engine. A person the engine does not know stays as markup.
pub(crate) fn to_engine(text: &str, user_of: impl Fn(Uuid) -> Option<String>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for mention in markup::parse(text) {
        let user = (mention.kind == PERSON)
            .then(|| mention.id.parse::<Uuid>().ok())
            .flatten()
            .and_then(&user_of);
        if let Some(user) = user {
            out.push_str(text.get(last..mention.start).unwrap_or_default());
            out.push_str(&span(&mention.label, &user));
            last = mention.end;
        }
    }
    out.push_str(text.get(last..).unwrap_or_default());
    out
}

/// Rewrites engine spans as OMZ markup. A user OMZ does not know becomes plain `@Label`.
pub(crate) fn to_omz(text: &str, person_of: impl Fn(&str) -> Option<Uuid>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(next) = rest.find('<') {
        let (before, tail) = rest.split_at(next);
        out.push_str(before);
        let width = if let Some(found) = span_at(tail) {
            out.push_str(&person_of(&found.user).map_or_else(
                || format!("@{}", found.label),
                |person| markup::markup(PERSON, &person.to_string(), &found.label),
            ));
            found.len
        } else {
            out.push('<');
            1
        };
        rest = tail.get(width..).unwrap_or_default();
    }
    out.push_str(rest);
    out
}

/// The engine users `text` mentions, each once, in order.
pub(crate) fn engine_users(text: &str) -> Vec<String> {
    let mut users: Vec<String> = Vec::new();
    let mut rest = text;
    while let Some(at) = rest.find(SPAN_OPEN) {
        let Some(tail) = rest.get(at..) else { break };
        let step = match span_at(tail) {
            Some(found) => {
                if !users.contains(&found.user) {
                    users.push(found.user);
                }
                found.len
            }
            None => SPAN_OPEN.len(),
        };
        rest = tail.get(step..).unwrap_or_default();
    }
    users
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::{engine_users, span, span_at, to_engine, to_omz};

    const ADA: Uuid = Uuid::from_u128(0xada);
    const BOB: Uuid = Uuid::from_u128(0xb0b);

    fn user_of(person: Uuid) -> Option<String> {
        (person == ADA).then(|| "kAda".to_owned())
    }

    fn person_of(user: &str) -> Option<Uuid> {
        (user == "kAda").then_some(ADA)
    }

    #[test]
    fn spans_read_their_user_and_label() {
        let text = "<span class=\"m\" data-type=\"kaneo-mention\" data-id=\"k&amp;1\">@A &lt;b&gt;</span>!";
        let found = span_at(text).unwrap();
        assert_eq!(found.user, "k&1");
        assert_eq!(found.label, "A <b>");
        assert_eq!(text.get(found.len..), Some("!"));
        let bare = "<span data-type=\"kaneo-mention\" data-id=\"k\">plain</span>";
        assert_eq!(span_at(bare).unwrap().label, "plain");
        for bad in [
            "<span data-type=\"other\" data-id=\"k\">@A</span>",
            "<span data-type=\"kaneo-mention\">@A</span>",
            "<span data-type=\"kaneo-mention\" data-id=\"k\">@A",
            "<span data-type=\"kaneo-mention\" data-id=\"k>@A</span>",
            "<b>@A</b>",
        ] {
            assert_eq!(span_at(bad), None, "{bad}");
        }
        assert_eq!(
            span("A \"<&>", "k\"1"),
            "<span data-type=\"kaneo-mention\" data-id=\"k&quot;1\">@A &quot;&lt;&amp;&gt;</span>"
        );
    }

    #[test]
    fn text_round_trips_through_the_engine() {
        let text = format!(
            "Hi @[Ada \\] L](person:{ADA}) and @[Bob](person:{BOB}), @[Ada](doc:{ADA}) a@b [x] <i>ü</i>"
        );
        let stored = to_engine(&text, user_of);
        assert_eq!(
            stored,
            format!(
                "Hi <span data-type=\"kaneo-mention\" data-id=\"kAda\">@Ada ] L</span> and @[Bob](person:{BOB}), @[Ada](doc:{ADA}) a@b [x] <i>ü</i>"
            )
        );
        assert_eq!(to_omz(&stored, person_of), text);
        let exported = format!("[@Ada](person:{ADA})!");
        assert_eq!(
            to_omz(&to_engine(&exported, user_of), person_of),
            format!("@[Ada](person:{ADA})!")
        );
        let foreign = "<span data-type=\"kaneo-mention\" data-id=\"kZed\">@Zed</span>?";
        assert_eq!(to_omz(foreign, person_of), "@Zed?");
        assert_eq!(to_omz("ünïcode <", person_of), "ünïcode <");
        assert_eq!(
            to_engine("@[Ada](person:nope) ü", user_of),
            "@[Ada](person:nope) ü"
        );
    }

    #[test]
    fn engine_users_come_once_in_order() {
        let text = format!(
            "{} <span>x</span> {} {}",
            span("Bob", "kBob"),
            span("Ada", "kAda"),
            span("Bob again", "kBob")
        );
        assert_eq!(engine_users(&text), ["kBob", "kAda"]);
        assert_eq!(engine_users("no mentions <span").len(), 0);
    }
}
