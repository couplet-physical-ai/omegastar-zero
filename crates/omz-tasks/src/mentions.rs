//! Mentions in task text. OMZ writes `@[Name](person:<uuid>)`, as every module does; the task engine
//! keeps `<span data-type="kaneo-mention" data-id="<engine user id>">@Name</span>`.
//! Both directions keep everything else as it is.

use uuid::Uuid;

const PERSON: &str = "person:";
const SPAN_OPEN: &str = "<span";
const SPAN_CLOSE: &str = "</span>";
const MENTION_TYPE: &str = "data-type=\"kaneo-mention\"";
const ID_ATTRIBUTE: &str = "data-id=\"";

/// A person mention found in OMZ markup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Markup {
    pub(crate) label: String,
    pub(crate) person: Uuid,
    /// Byte length of the whole `@[…](person:…)`.
    pub(crate) len: usize,
}

/// Reads `@[Label](person:<uuid>)` or `[@Label](person:<uuid>)` at the start of `text`.
pub(crate) fn markup_at(text: &str) -> Option<Markup> {
    let rest = text
        .strip_prefix("@[")
        .or_else(|| text.strip_prefix("[@"))?;
    let mut label = String::new();
    let mut chars = rest.char_indices();
    let end = loop {
        let (at, c) = chars.next()?;
        match c {
            '\\' => label.push(chars.next()?.1),
            ']' => break at,
            '\n' | '\r' => return None,
            other => label.push(other),
        }
    };
    let after = rest.get(end..)?.strip_prefix("](")?.strip_prefix(PERSON)?;
    let close = after.find(')')?;
    let person = Uuid::parse_str(after.get(..close)?).ok()?;
    if label.trim().is_empty() {
        return None;
    }
    let len = text.len() - after.len() + close + 1;
    Some(Markup { label, person, len })
}

/// OMZ markup for a mention of `person` shown as `label`.
pub(crate) fn markup(label: &str, person: Uuid) -> String {
    let mut escaped = String::with_capacity(label.len());
    for c in label
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
    {
        if matches!(c, '\\' | ']') {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    format!("@[{escaped}]({PERSON}{person})")
}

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

/// Rewrites OMZ markup for the engine. A person the engine does not know stays as markup.
pub(crate) fn to_engine(text: &str, user_of: impl Fn(Uuid) -> Option<String>) -> String {
    rewrite(text, |rest| {
        let found = markup_at(rest)?;
        let user = user_of(found.person)?;
        Some((span(&found.label, &user), found.len))
    })
}

/// Rewrites engine spans as OMZ markup. A user OMZ does not know becomes plain `@Label`.
pub(crate) fn to_omz(text: &str, person_of: impl Fn(&str) -> Option<Uuid>) -> String {
    rewrite(text, |rest| {
        let found = span_at(rest)?;
        let shown = person_of(&found.user).map_or_else(
            || format!("@{}", found.label),
            |person| markup(&found.label, person),
        );
        Some((shown, found.len))
    })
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

/// The people OMZ markup in `text` mentions, each once, in order.
pub(crate) fn people(text: &str) -> Vec<Uuid> {
    let mut people: Vec<Uuid> = Vec::new();
    let mut rest = text;
    while let Some(at) = rest.find(['@', '[']) {
        let Some(tail) = rest.get(at..) else { break };
        let step = match markup_at(tail) {
            Some(found) => {
                if !people.contains(&found.person) {
                    people.push(found.person);
                }
                found.len
            }
            None => 1,
        };
        rest = tail.get(step..).unwrap_or_default();
    }
    people
}

/// Copies `text`, letting `at` replace what starts at each `@`, `[` or `<`.
fn rewrite(text: &str, at: impl Fn(&str) -> Option<(String, usize)>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(next) = rest.find(['@', '[', '<']) {
        let (before, tail) = rest.split_at(next);
        out.push_str(before);
        if let Some((replaced, len)) = at(tail) {
            out.push_str(&replaced);
            rest = tail.get(len..).unwrap_or_default();
        } else {
            let width = tail.chars().next().map_or(1, char::len_utf8);
            out.push_str(tail.get(..width).unwrap_or_default());
            rest = tail.get(width..).unwrap_or_default();
        }
    }
    out.push_str(rest);
    out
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

    use super::{engine_users, markup, markup_at, people, span, span_at, to_engine, to_omz};

    const ADA: Uuid = Uuid::from_u128(0xada);
    const BOB: Uuid = Uuid::from_u128(0xb0b);

    fn user_of(person: Uuid) -> Option<String> {
        (person == ADA).then(|| "kAda".to_owned())
    }

    fn person_of(user: &str) -> Option<Uuid> {
        (user == "kAda").then_some(ADA)
    }

    #[test]
    fn markup_reads_both_forms_and_escapes() {
        let text = format!("@[Ada \\] L\\\\](person:{ADA}) rest");
        let found = markup_at(&text).unwrap();
        assert_eq!(found.label, "Ada ] L\\");
        assert_eq!(found.person, ADA);
        assert_eq!(text.get(found.len..), Some(" rest"));
        let link = format!("[@Ada](person:{ADA})");
        assert_eq!(markup_at(&link).unwrap().len, link.len());
        for bad in [
            format!("@[](person:{ADA})"),
            format!("@[ ](person:{ADA})"),
            format!("@[Ada](doc:{ADA})"),
            "@[Ada](person:nope)".to_owned(),
            format!("@[A\nda](person:{ADA})"),
            format!("[Ada](person:{ADA})"),
            "@[Ada".to_owned(),
            "@[Ada\\".to_owned(),
            format!("@[Ada](person:{ADA}"),
        ] {
            assert_eq!(markup_at(&bad), None, "{bad}");
        }
        assert_eq!(
            markup("Ada  ]\\\n Lovelace", ADA),
            format!("@[Ada \\]\\\\ Lovelace](person:{ADA})")
        );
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
        let text = format!("Hi @[Ada](person:{ADA}) and @[Bob](person:{BOB}), a@b [x] <i>ü</i>");
        let stored = to_engine(&text, user_of);
        assert_eq!(
            stored,
            format!(
                "Hi <span data-type=\"kaneo-mention\" data-id=\"kAda\">@Ada</span> and @[Bob](person:{BOB}), a@b [x] <i>ü</i>"
            )
        );
        assert_eq!(to_omz(&stored, person_of), text);
        let foreign = "<span data-type=\"kaneo-mention\" data-id=\"kZed\">@Zed</span>?";
        assert_eq!(to_omz(foreign, person_of), "@Zed?");
        assert_eq!(to_omz("ünïcode <", person_of), "ünïcode <");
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

    #[test]
    fn people_come_once_in_order() {
        let text =
            format!("@[Bob](person:{BOB}) [x](y) [@Ada](person:{ADA}) @[Bob too](person:{BOB}) @");
        assert_eq!(people(&text), [BOB, ADA]);
        assert_eq!(people("@ no [mentions").len(), 0);
    }
}
