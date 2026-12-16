//! The mention markup of `contract/mentions.md`: `@[Label](kind:id)`,
//! or `[@Label](kind:id)` as a rich text's Markdown export writes it.
//! In a label `\` escapes the next character.

use serde_json::Value;
use uuid::Uuid;

/// The kind every module knows: a person in the directory.
pub const PERSON: &str = "person";

/// One mention in a text, from byte `start` up to `end` of the markup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mention {
    pub kind: String,
    pub id: String,
    pub label: String,
    pub start: usize,
    pub end: usize,
}

/// The stored form of one mention; the label is put on one line and escaped.
pub fn markup(kind: &str, id: &str, label: &str) -> String {
    let mut escaped = String::new();
    for word in label.split_whitespace() {
        if !escaped.is_empty() {
            escaped.push(' ');
        }
        for character in word.chars() {
            if matches!(character, '\\' | ']') {
                escaped.push('\\');
            }
            escaped.push(character);
        }
    }
    format!("@[{escaped}]({kind}:{id})")
}

/// Every mention in `text`, in order.
pub fn parse(text: &str) -> Vec<Mention> {
    let mut found = Vec::new();
    let mut done = 0;
    for (open, _) in text.match_indices('[') {
        let written = open
            .checked_sub(1)
            .filter(|at| *at >= done && text.get(*at..open) == Some("@"))
            .and_then(|at| mention_at(text, at, open + 1));
        let exported = || {
            (open >= done && text.get(open + 1..open + 2) == Some("@"))
                .then(|| mention_at(text, open, open + 2))
                .flatten()
        };
        if let Some(mention) = written.or_else(exported) {
            done = mention.end;
            found.push(mention);
        }
    }
    found
}

/// The mention whose label starts at byte `label` and whose markup starts at `start`.
fn mention_at(text: &str, start: usize, label: usize) -> Option<Mention> {
    let (close, label_text) = read_label(text, label)?;
    let rest = text.get(close + 1..)?.strip_prefix('(')?;
    let (target, _) = rest.split_once(')')?;
    let (kind, id) = target.split_once(':')?;
    let kind_ok = kind.starts_with(|c: char| c.is_ascii_lowercase())
        && kind
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
    let id_ok = !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    (kind_ok && id_ok).then(|| Mention {
        kind: kind.to_owned(),
        id: id.to_owned(),
        label: label_text,
        start,
        end: close + 2 + target.len() + 1,
    })
}

/// The unescaped label from byte `from` to its closing `]`, and where that `]` is.
fn read_label(text: &str, from: usize) -> Option<(usize, String)> {
    let mut label = String::new();
    let mut characters = text.get(from..)?.char_indices();
    while let Some((offset, character)) = characters.next() {
        match character {
            ']' if !label.is_empty() => return Some((from + offset, label)),
            '\\' => match characters.next() {
                Some((_, '\n')) | None => return None,
                Some((_, escaped)) => label.push(escaped),
            },
            ']' | '\n' => return None,
            other => label.push(other),
        }
    }
    None
}

fn replace(text: &str, with: impl Fn(&Mention) -> String) -> String {
    let mut shown = String::new();
    let mut last = 0;
    for mention in parse(text) {
        shown.push_str(text.get(last..mention.start).unwrap_or_default());
        shown.push_str(&with(&mention));
        last = mention.end;
    }
    shown.push_str(text.get(last..).unwrap_or_default());
    shown
}

/// `text` as people read it, each mention shown as `@Label`.
pub fn plain(text: &str) -> String {
    replace(text, |mention| format!("@{}", mention.label))
}

/// `text` without its mentions, for readers that look for `@name` in the rest.
pub fn without_mentions(text: &str) -> String {
    replace(text, |_| String::new())
}

/// The people `text` mentions, each once, in the order they first appear.
pub fn people(text: &str) -> Vec<Uuid> {
    let mut found = Vec::new();
    for mention in parse(text) {
        if mention.kind == PERSON
            && let Ok(id) = mention.id.parse::<Uuid>()
            && !found.contains(&id)
        {
            found.push(id);
        }
    }
    found
}

/// The person a `person:<id>` link points at.
pub fn person_of_href(href: &str) -> Option<Uuid> {
    href.trim().strip_prefix("person:")?.parse().ok()
}

fn person_link(node: &Value) -> Option<Uuid> {
    node.get("marks")?.as_array()?.iter().find_map(|mark| {
        (mark.get("type")?.as_str()? == "link")
            .then(|| person_of_href(mark.get("attrs")?.get("href")?.as_str()?))
            .flatten()
    })
}

/// The people a rich-text document (`ProseMirror` JSON) links as `person:<id>`, each once, in reading order.
pub fn linked_people(document: &Value) -> Vec<Uuid> {
    fn visit(node: &Value, found: &mut Vec<Uuid>) {
        if let Some(id) = person_link(node)
            && !found.contains(&id)
        {
            found.push(id);
        }
        for child in node
            .get("content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            visit(child, found);
        }
    }
    let mut found = Vec::new();
    visit(document, &mut found);
    found
}

/// `document` without the text of its person links, for readers that look for `@name` in the rest.
pub fn without_linked_people(document: &Value) -> Value {
    fn strip(node: &mut Value) {
        if let Some(children) = node.get_mut("content").and_then(Value::as_array_mut) {
            children.retain(|child| person_link(child).is_none());
            children.iter_mut().for_each(strip);
        }
    }
    let mut copy = document.clone();
    strip(&mut copy);
    copy
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use uuid::Uuid;

    use super::{
        linked_people, markup, parse, people, person_of_href, plain, without_linked_people,
        without_mentions,
    };

    const ADA: &str = "0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4";
    const MARA: &str = "0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d5";

    fn found(text: &str) -> Vec<(String, String, String, usize, usize)> {
        parse(text)
            .into_iter()
            .map(|m| (m.kind, m.id, m.label, m.start, m.end))
            .collect()
    }

    fn m(
        kind: &str,
        id: &str,
        label: &str,
        start: usize,
        end: usize,
    ) -> (String, String, String, usize, usize) {
        (kind.into(), id.into(), label.into(), start, end)
    }

    #[test]
    fn reads_both_forms_and_escapes() {
        let cases = [
            (
                "hi @[Ada](person:a1) there",
                vec![m("person", "a1", "Ada", 3, 20)],
            ),
            (
                "[@Ada L](person:a1)",
                vec![m("person", "a1", "Ada L", 0, 19)],
            ),
            (
                r"@[Plan \[v2\]](doc:d-1)",
                vec![m("doc", "d-1", "Plan [v2]", 0, 23)],
            ),
            (r"@[a\\b](x_y-2:Z9)", vec![m("x_y-2", "Z9", r"a\b", 0, 17)]),
            ("@[@x](person:1)", vec![m("person", "1", "@x", 0, 15)]),
            ("é @[Ü](person:1)", vec![m("person", "1", "Ü", 3, 18)]),
            (
                "@[A](p:1)@[B](p:2)",
                vec![m("p", "1", "A", 0, 9), m("p", "2", "B", 9, 18)],
            ),
            ("[x] @[A](p:1)", vec![m("p", "1", "A", 4, 13)]),
            ("@[x [@y](p:1)", vec![m("p", "1", "x [@y", 0, 13)]),
            ("[Ada](p:1) [x [@y](p:2)", vec![m("p", "2", "y", 14, 23)]),
        ];
        for (text, expected) in cases {
            assert_eq!(found(text), expected, "{text}");
        }
    }

    #[test]
    fn leaves_what_is_not_a_mention() {
        for text in [
            "@[](person:1)",
            "@[A](Person:1)",
            "@[A](1x:1)",
            "@[A](person:)",
            "@[A](person:a/b)",
            "@[A](person 1)",
            "@[A] (person:1)",
            "@[A\nB](person:1)",
            "@[A\\\nB](person:1)",
            "@[A\\",
            "@[A](person:1",
            "[A](person:1)",
            "@[A]",
            "",
        ] {
            assert_eq!(found(text), [], "{text:?}");
        }
    }

    #[test]
    fn writes_what_it_reads() {
        let written = markup("doc", "d-1", "  Plan [v2]\n\\ draft ");
        assert_eq!(written, r"@[Plan [v2\] \\ draft](doc:d-1)");
        assert_eq!(
            found(&written),
            [m("doc", "d-1", r"Plan [v2] \ draft", 0, written.len())]
        );
    }

    #[test]
    fn shows_mentions_as_names() {
        assert_eq!(
            plain("ask @[Ada](person:1) or [@Mara](person:2)."),
            "ask @Ada or @Mara."
        );
        assert_eq!(plain("no mentions"), "no mentions");
        assert_eq!(
            without_mentions("ask @[Ada](person:1) or [@Mara](person:2)."),
            "ask  or ."
        );
    }

    #[test]
    fn lists_people_once_and_skips_other_kinds_and_bad_ids() {
        let text = format!(
            "@[A](person:{MARA}) @[B](doc:{ADA}) @[C](person:12) [@D](person:{ADA}) @[E](person:{MARA})"
        );
        let expected: Vec<Uuid> = vec![MARA.parse().unwrap(), ADA.parse().unwrap()];
        assert_eq!(people(&text), expected);
    }

    #[test]
    fn reads_person_links() {
        assert_eq!(person_of_href(&format!(" person:{ADA} ")), ADA.parse().ok());
        assert_eq!(
            person_of_href(&format!("https://example.org/person:{ADA}")),
            None
        );
        assert_eq!(person_of_href("person:12"), None);
    }

    #[test]
    fn finds_and_strips_people_linked_in_rich_text() {
        let link = |id: &str| json!({"type":"text","text":"@Someone","marks":[{"type":"bold"},{"type":"link","attrs":{"href":format!("person:{id}")}}]});
        let document = json!({"type":"doc","content":[
            {"type":"paragraph","content":[link(MARA), {"type":"text","text":" and @carl"}, link(ADA)]},
            {"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[
                link(MARA),
                {"type":"text","text":"site","marks":[{"type":"link","attrs":{"href":"https://example.org"}}]}
            ]}]}]}
        ]});
        let expected: Vec<Uuid> = vec![MARA.parse().unwrap(), ADA.parse().unwrap()];
        assert_eq!(linked_people(&document), expected);
        let stripped = without_linked_people(&document);
        assert_eq!(
            stripped,
            json!({"type":"doc","content":[
                {"type":"paragraph","content":[{"type":"text","text":" and @carl"}]},
                {"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[
                    {"type":"text","text":"site","marks":[{"type":"link","attrs":{"href":"https://example.org"}}]}
                ]}]}]}
            ]})
        );
        assert_eq!(linked_people(&stripped), Vec::<Uuid>::new());
    }
}
