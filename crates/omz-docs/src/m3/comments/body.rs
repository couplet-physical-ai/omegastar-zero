//! A comment body: Markdown (a string, with `@[Name](person:<uuid>)` mentions) or a `ProseMirror` doc, validated
//! against the schema and then the comment subset, with its text and the people it names.

use axum::http::StatusCode;
use omz_core::{Error, Result};
use omz_docmodel::{
    Doc, Node, People, SchemaError, from_markdown, mention_addresses, normalize_mentions,
    to_markdown, to_text, validate,
};
use serde_json::Value;
use uuid::Uuid;

use crate::m3::mentions::comment_people;

/// Largest stored body JSON.
pub const MAX_BODY_BYTES: usize = 64 * 1024;
const BLOCKS: &[&str] = &[
    "doc",
    "paragraph",
    "bulletList",
    "orderedList",
    "listItem",
    "blockquote",
    "codeBlock",
];
const INLINE: &[&str] = &["text", "mention", "pageLink", "emoji", "hardBreak"];
const MARKS: &[&str] = &["bold", "italic", "underline", "strike", "code", "link"];

#[derive(Debug)]
pub struct Body {
    pub json: Value,
    pub text: String,
    /// The people the body names by id, in order.
    pub people: Vec<Uuid>,
}

fn read(sent: &Value) -> Result<(Doc, Option<&str>)> {
    match sent {
        Value::String(markdown) => Ok((from_markdown(markdown), Some(markdown.as_str()))),
        Value::Object(_) => Ok((validate(sent.clone()).map_err(|e| invalid(&e))?, None)),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::Array(_) => {
            Err(Error::BadRequest {
                code: "bad_request",
                message: "body must be Markdown text or a ProseMirror doc".to_owned(),
            })
        }
    }
}

/// The addresses a body's id-less mentions and `mailto:` links name: what `parse` needs looked up in People.
pub fn addresses(sent: &Value) -> Vec<String> {
    read(sent).map_or_default(|(doc, _)| mention_addresses(&doc))
}

/// A body as sent: a Markdown string or a `ProseMirror` doc object.
/// Mentions keep only person ids: an address `people` maps becomes its id, and every address goes.
pub fn parse(sent: &Value, people: &People) -> Result<Body> {
    let (doc, markdown) = read(sent)?;
    let doc = normalize_mentions(&doc, people).unwrap_or(doc);
    subset(doc.root(), "")?;
    let text = to_text(&doc);
    if text.trim().is_empty() {
        return Err(Error::BadRequest {
            code: "bad_request",
            message: "a comment needs some text".to_owned(),
        });
    }
    let json = doc.to_json();
    if serde_json::to_vec(&json).map_or(usize::MAX, |bytes| bytes.len()) > MAX_BODY_BYTES {
        return Err(content("a comment body is at most 64 KiB".to_owned()));
    }
    let people = comment_people(markdown, &doc);
    Ok(Body { json, text, people })
}

/// A stored body as Markdown, mentions written `@[Name](person:<uuid>)`.
pub fn markdown(stored: &Value) -> String {
    validate(stored.clone()).map_or_default(|doc| to_markdown(&doc))
}

fn invalid(error: &SchemaError) -> Error {
    content(format!("{} at {}", error.message, error.path))
}

fn content(message: String) -> Error {
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code: "docs_invalid_content",
        message,
        hint: "Comments take paragraphs, lists, quotes and code with bold, italic, underline, strike, code and links; \
               put anything longer or richer on a page and link it.",
    }
}

fn subset(node: &Node, path: &str) -> Result<()> {
    let at = if path.is_empty() { "/" } else { path };
    if !BLOCKS.contains(&node.kind.as_str()) && !INLINE.contains(&node.kind.as_str()) {
        return Err(content(format!(
            "`{}` is not allowed in a comment at {at}",
            node.kind
        )));
    }
    if let Some(mark) = node
        .marks
        .iter()
        .find(|mark| !MARKS.contains(&mark.kind.as_str()))
    {
        return Err(content(format!(
            "the `{}` mark is not allowed in a comment at {at}",
            mark.kind
        )));
    }
    node.content
        .iter()
        .enumerate()
        .try_for_each(|(index, child)| subset(child, &format!("{path}/content/{index}")))
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use uuid::Uuid;

    use omz_docmodel::People;

    use super::{addresses, markdown, parse};

    const BO: &str = "01930000-0000-7000-8000-0000000000b0";

    fn refused(sent: &serde_json::Value) -> String {
        parse(sent, &People::default())
            .unwrap_err()
            .body()
            .error
            .message
    }

    #[test]
    fn markdown_bodies_keep_their_text_and_mentions() {
        let sent = json!(format!("Can you check this, @[Bo Li](person:{BO})?"));
        let body = parse(&sent, &People::default()).unwrap();
        assert_eq!(body.people, vec![Uuid::parse_str(BO).unwrap()]);
        assert!(body.text.contains("Can you check this"), "{}", body.text);
        let back = markdown(&body.json);
        assert!(back.contains(&format!("@[Bo Li](person:{BO})")), "{back}");
        assert_eq!(markdown(&json!({"type": "nope"})), "");
        assert_eq!(markdown(&json!(3)), "");
    }

    #[test]
    fn json_bodies_are_validated_and_held_to_the_comment_subset() {
        let doc = json!({"type": "doc", "content": [{"type": "paragraph", "content": [
            {"type": "text", "text": "hi", "marks": [{"type": "bold"}]}]}]});
        assert_eq!(parse(&doc, &People::default()).unwrap().text.trim(), "hi");
        assert!(
            refused(
                &json!({"type": "doc", "content": [{"type": "heading", "attrs": {"level": 1},
            "content": [{"type": "text", "text": "x"}]}]})
            )
            .contains("`heading` is not allowed in a comment at /content/0")
        );
        let marked = json!({"type": "doc", "content": [{"type": "paragraph", "content": [
            {"type": "text", "text": "hi", "marks": [{"type": "highlight"}]}]}]});
        assert!(
            refused(&marked).contains("the `highlight` mark is not allowed"),
            "{}",
            refused(&marked)
        );
        assert!(refused(&json!({"type": "nonsense"})).contains(" at "));
        assert!(refused(&json!(7)).contains("Markdown text or a ProseMirror doc"));
        assert!(refused(&json!("   ")).contains("needs some text"));
        assert!(refused(&json!("# Title")).contains("`heading`"));
        assert!(refused(&json!("word ".repeat(13_200))).contains("at most 64 KiB"));
        assert!(parse(&json!("word ".repeat(6_400)), &People::default()).is_ok());
        let size = |text: &str| {
            let body = parse(&json!(text), &People::default()).unwrap();
            serde_json::to_vec(&body.json).unwrap().len()
        };
        let edge = "x".repeat(65_536 - (size("x") - 1));
        assert_eq!(size(&edge), 65_536, "the largest body is kept");
    }

    #[test]
    fn addresses_become_ids_and_never_stay() {
        let mention = |attrs: serde_json::Value| {
            json!({"type": "doc", "content": [{"type": "paragraph", "content": [
                {"type": "text", "text": "hi "}, {"type": "mention", "attrs": attrs}]}]})
        };
        let by_address = mention(json!({"id": null, "email": "Bo@Example.org", "label": "Bo"}));
        assert_eq!(addresses(&by_address), vec!["bo@example.org".to_owned()]);
        assert_eq!(addresses(&json!(3)), Vec::<String>::new());
        let mut people = People::default();
        people
            .ids
            .insert("bo@example.org".to_owned(), BO.to_owned());
        people.known.insert("bo@example.org".to_owned());
        let body = parse(&by_address, &people).unwrap();
        assert_eq!(body.people, vec![Uuid::parse_str(BO).unwrap()]);
        assert!(
            !body.json.to_string().contains("example.org"),
            "{}",
            body.json
        );
        let unknown = parse(&by_address, &People::default()).unwrap();
        assert_eq!(unknown.people, Vec::<Uuid>::new());
        assert!(
            !unknown.json.to_string().contains("example.org"),
            "{}",
            unknown.json
        );
        let with_id = parse(
            &mention(json!({"id": BO, "email": "bo@example.org", "label": "Bo"})),
            &people,
        );
        assert!(!with_id.unwrap().json.to_string().contains("example.org"));
    }
}
