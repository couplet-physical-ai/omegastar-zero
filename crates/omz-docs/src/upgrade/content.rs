//! v0.1 page and comment content in the v0.2 document schema.
//!
//! v0.1 stored Tiptap JSON from `StarterKit`, link, task list, table and image. It is a subset of the schema.
//! This module rewrites the four differences:
//!
//! - A mention was `@name` text, or `@Name` text under a `person:<uuid>` link.
//! - An image pointed at `/api/v1/docs/attachments/{id}`.
//! - Links and images carried Tiptap attrs the schema does not have: `target`, `rel`, `class`, `title`, `height`.
//! - Blocks carried no ids.

use std::collections::HashMap;
use std::ops::Range;

use omz_docmodel::{Doc, Node};
use serde_json::{Map, Value, json};
use uuid::Uuid;

/// Where v0.1 served an attachment's bytes.
const V1_ATTACHMENT: &str = "/api/v1/docs/attachments/";

/// What the text of a block that could not be read is kept under.
pub(crate) const UNREADABLE: &str = "This block could not be converted from the previous version of Docs. Its text is \
kept below, and the original is kept in the docs_v1 tables.";

/// A person a v0.1 `@name` names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Person {
    pub(crate) id: Uuid,
    pub(crate) name: String,
}

/// What a v0.1 document points at, in v0.2 terms.
#[derive(Debug, Clone, Default)]
pub(crate) struct Refs {
    /// v0.1 attachment ids and their v0.2 file ids.
    pub(crate) files: HashMap<Uuid, Uuid>,
    /// Lower-case email addresses and their parts before the `@`, each naming one person who could read the space.
    pub(crate) names: HashMap<String, Person>,
}

/// A converted document and how many of its top-level blocks needed more than the v0.1 rewrites.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Converted {
    pub(crate) doc: Doc,
    pub(crate) damaged: usize,
}

/// `json`, a v0.1 page body, as a v0.2 document.
/// A body that is not a document becomes one panel holding `fallback_text`.
pub(crate) fn page(json: &Value, refs: &Refs, fallback_text: &str) -> Converted {
    let Some(blocks) = json.get("content").and_then(Value::as_array) else {
        let empty = json.get("type").and_then(Value::as_str) == Some("doc")
            && json.get("content").is_none();
        if empty {
            return Converted {
                doc: Doc::empty(),
                damaged: 0,
            };
        }
        return Converted {
            doc: omz_docmodel::repair(doc_of(vec![unreadable(fallback_text)])),
            damaged: 1,
        };
    };
    let mut damaged = 0;
    let mut kept = Vec::with_capacity(blocks.len());
    for (i, block) in blocks.iter().enumerate() {
        let block = rewrite(block, refs);
        if omz_docmodel::validate_blocks(vec![block.clone()], &format!("/content/{i}")).is_err() {
            damaged += 1;
        }
        match serde_json::from_value::<Node>(block.clone()) {
            Ok(node) => kept.push(node),
            Err(_) => kept.push(unreadable(&all_text(&block))),
        }
    }
    Converted {
        doc: omz_docmodel::repair(doc_of(kept)),
        damaged,
    }
}

fn doc_of(content: Vec<Node>) -> Node {
    Node::element("doc", Map::new(), content)
}

/// A warning panel saying the block could not be read, with its text.
pub(crate) fn unreadable(text: &str) -> Node {
    let mut attrs = Map::new();
    attrs.insert("kind".to_owned(), Value::String("warning".to_owned()));
    let mut content = vec![paragraph(UNREADABLE)];
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
        content.push(paragraph(line));
    }
    Node::element("panel", attrs, content)
}

fn paragraph(text: &str) -> Node {
    Node::element("paragraph", Map::new(), vec![Node::text(text, Vec::new())])
}

/// Every text string inside `v`, one per line.
pub(crate) fn all_text(v: &Value) -> String {
    let mut out = Vec::new();
    collect_text(v, &mut out);
    out.join("\n")
}

fn collect_text(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::String(s) => out.push(s.clone()),
        Value::Array(items) => items.iter().for_each(|i| collect_text(i, out)),
        Value::Object(map) => {
            if let Some(text) = map.get("text") {
                collect_text(text, out);
            }
            if let Some(content) = map.get("content") {
                collect_text(content, out);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

/// `v` with v0.1 mentions as mention nodes and v0.1 attachment images as file images.
/// Links to v0.1 attachments move to the v0.2 content route.
pub(crate) fn rewrite(v: &Value, refs: &Refs) -> Value {
    let Value::Object(map) = v else {
        return v.clone();
    };
    if let Some(mention) = mention(map) {
        return mention;
    }
    let mut out = Map::new();
    for (key, value) in map {
        let value = match key.as_str() {
            "content" => value.as_array().map_or_else(
                || value.clone(),
                |items| Value::Array(items.iter().flat_map(|i| expand(i, refs)).collect()),
            ),
            "marks" => value.as_array().map_or_else(
                || value.clone(),
                |marks| Value::Array(marks.iter().map(link_mark).collect()),
            ),
            _ => value.clone(),
        };
        out.insert(key.clone(), value);
    }
    if out.get("type").and_then(Value::as_str) == Some("image") {
        image(&mut out, &refs.files);
    }
    Value::Object(out)
}

/// `v` rewritten, with a plain text node split around the `@name` mentions it holds.
fn expand(v: &Value, refs: &Refs) -> Vec<Value> {
    split_names(v, refs).unwrap_or_else(|| vec![rewrite(v, refs)])
}

fn split_names(v: &Value, refs: &Refs) -> Option<Vec<Value>> {
    if v.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    let marks = v
        .get("marks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let skip = marks
        .iter()
        .any(|m| matches!(m.get("type").and_then(Value::as_str), Some("link" | "code")));
    if skip {
        return None;
    }
    let text = v.get("text").and_then(Value::as_str)?;
    let found: Vec<(Range<usize>, &Person)> = at_names(text)
        .into_iter()
        .filter_map(|(span, name)| refs.names.get(&name).map(|p| (span, p)))
        .collect();
    if found.is_empty() {
        return None;
    }
    let piece = |part: &str| {
        let mut node = Map::new();
        node.insert("type".to_owned(), Value::String("text".to_owned()));
        node.insert("text".to_owned(), Value::String(part.to_owned()));
        if !marks.is_empty() {
            node.insert("marks".to_owned(), Value::Array(marks.clone()));
        }
        Value::Object(node)
    };
    let mut out = Vec::with_capacity(found.len() * 2 + 1);
    let mut from = 0;
    for (span, person) in found {
        if let Some(part) = text.get(from..span.start).filter(|p| !p.is_empty()) {
            out.push(piece(part));
        }
        let label = text.get(span.start + 1..span.end).unwrap_or_default();
        let label = if person.name.trim().is_empty() {
            label
        } else {
            person.name.trim()
        };
        out.push(
            json!({"type": "mention", "attrs": {"id": person.id.to_string(), "label": label}}),
        );
        from = span.end;
    }
    if let Some(part) = text.get(from..).filter(|p| !p.is_empty()) {
        out.push(piece(part));
    }
    Some(out)
}

/// Each `@name` in `text` as v0.1 found it, with its byte range and its lower-case name.
/// The `@` does not follow a letter or digit.
/// The name starts with a letter or digit, runs over letters, digits and `._%+-@`, and drops a trailing `.` or `@`.
/// A name inside an earlier one is left out.
pub(crate) fn at_names(text: &str) -> Vec<(Range<usize>, String)> {
    let mut found = Vec::new();
    let mut previous = ' ';
    let mut free = 0;
    for (at, c) in text.char_indices() {
        if c == '@' && !previous.is_alphanumeric() && at >= free {
            let rest = text.get(at + 1..).unwrap_or_default();
            let len: usize = rest
                .chars()
                .take_while(|c| c.is_alphanumeric() || "._%+-@".contains(*c))
                .map(char::len_utf8)
                .sum();
            let name = rest
                .get(..len)
                .unwrap_or_default()
                .trim_end_matches(['.', '@']);
            if name.starts_with(char::is_alphanumeric) {
                free = at + 1 + name.len();
                found.push((at..free, name.to_lowercase()));
            }
        }
        previous = c;
    }
    found
}

/// A text node under a `person:<uuid>` link, as the mention node of that person.
fn mention(map: &Map<String, Value>) -> Option<Value> {
    if map.get("type").and_then(Value::as_str) != Some("text") {
        return None;
    }
    let marks = map.get("marks")?.as_array()?;
    let id = marks.iter().find_map(person_link)?;
    let text = map.get("text").and_then(Value::as_str).unwrap_or_default();
    let label = text.trim().trim_start_matches('@').trim();
    let mut attrs = Map::new();
    attrs.insert("id".to_owned(), Value::String(id.to_string()));
    if !label.is_empty() {
        attrs.insert("label".to_owned(), Value::String(label.to_owned()));
    }
    let mut node = Map::new();
    node.insert("type".to_owned(), Value::String("mention".to_owned()));
    node.insert("attrs".to_owned(), Value::Object(attrs));
    Some(Value::Object(node))
}

/// The person a `person:<uuid>` link mark names.
fn person_link(mark: &Value) -> Option<Uuid> {
    if mark.get("type").and_then(Value::as_str) != Some("link") {
        return None;
    }
    let href = mark.get("attrs")?.get("href")?.as_str()?;
    href.trim().strip_prefix("person:")?.parse().ok()
}

/// A v0.1 attachment id in `url`, the whole of `/api/v1/docs/attachments/{id}`.
pub(crate) fn v1_attachment(url: &str) -> Option<Uuid> {
    url.strip_prefix(V1_ATTACHMENT)?.parse().ok()
}

fn link_mark(mark: &Value) -> Value {
    let mut out = mark.clone();
    if mark.get("type").and_then(Value::as_str) != Some("link") {
        return out;
    }
    let Some(attrs) = out.get_mut("attrs").and_then(Value::as_object_mut) else {
        return out;
    };
    attrs.retain(|k, _| k == "href");
    if let Some(id) = attrs
        .get("href")
        .and_then(Value::as_str)
        .and_then(v1_attachment)
    {
        attrs.insert(
            "href".to_owned(),
            Value::String(format!("{V1_ATTACHMENT}{id}/content")),
        );
    }
    out
}

fn image(node: &mut Map<String, Value>, files: &HashMap<Uuid, Uuid>) {
    let Some(attrs) = node.get_mut("attrs").and_then(Value::as_object_mut) else {
        return;
    };
    let title = attrs.remove("title");
    attrs.remove("height");
    if attrs.get("alt").is_none_or(Value::is_null)
        && let Some(title) = title.filter(Value::is_string)
    {
        attrs.insert("alt".to_owned(), title);
    }
    let Some(id) = attrs
        .get("src")
        .and_then(Value::as_str)
        .and_then(v1_attachment)
    else {
        return;
    };
    let Some(file) = files.get(&id) else {
        return;
    };
    attrs.insert("src".to_owned(), Value::Null);
    attrs.insert("attachmentId".to_owned(), Value::String(id.to_string()));
    attrs.insert("blobId".to_owned(), Value::String(file.to_string()));
}

/// A v0.1 comment body (Markdown) with each `[@Name](person:<uuid>)` link rewritten.
/// The result uses `@[Name](person:<uuid>)`, the form the v0.2 Markdown reader takes as a mention.
pub(crate) fn comment_markdown(body: &str) -> String {
    let mut out = String::with_capacity(body.len());
    let mut rest = body;
    while let Some(at) = rest.find("[@") {
        let (before, from) = rest.split_at(at);
        out.push_str(before);
        if let Some((name, id, len)) = link_mention(from) {
            out.push_str("@[");
            out.push_str(name);
            out.push_str("](person:");
            out.push_str(&id.to_string());
            out.push(')');
            rest = from.get(len..).unwrap_or_default();
        } else {
            out.push_str("[@");
            rest = from.get(2..).unwrap_or_default();
        }
    }
    out.push_str(rest);
    out
}

// `[@Name](person:<uuid>)` at the start of `s`: the name, the id and the length of the link.
fn link_mention(s: &str) -> Option<(&str, Uuid, usize)> {
    let inner = s.strip_prefix("[@")?;
    let close = inner.find("](person:")?;
    let name = inner.get(..close)?;
    if name.is_empty() || name.contains(['[', ']', '\n']) {
        return None;
    }
    let after = inner.get(close + "](person:".len()..)?;
    let end = after.find(')')?;
    let id: Uuid = after.get(..end)?.parse().ok()?;
    Some((name, id, "[@".len() + close + "](person:".len() + end + 1))
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use serde_json::{Value, json};
    use uuid::Uuid;

    use super::{
        Person, Refs, UNREADABLE, all_text, at_names, comment_markdown, page, rewrite,
        v1_attachment,
    };

    const ANA: &str = "0193a1b2-0000-7000-8000-0000000000a1";

    #[test]
    fn a_person_link_becomes_a_mention_node() {
        let v = json!({"type":"paragraph","content":[
            {"type":"text","text":"hi "},
            {"type":"text","text":"@Ana Diaz","marks":[{"type":"link","attrs":{"href":format!("person:{ANA}")}}]},
            {"type":"text","text":"x","marks":[{"type":"link","attrs":{"href":"person:nope"}}]},
            {"type":"text","text":"y","marks":[{"type":"bold"}]}
        ]});
        let out = rewrite(&v, &Refs::default());
        assert_eq!(
            out["content"][1],
            json!({"type":"mention","attrs":{"id":ANA,"label":"Ana Diaz"}})
        );
        assert_eq!(out["content"][2]["type"], "text");
        assert_eq!(out["content"][3]["type"], "text");
        let bare = rewrite(
            &json!({"type":"text","text":"@","marks":[{"type":"link","attrs":{"href":format!("person:{ANA}")}}]}),
            &Refs::default(),
        );
        assert_eq!(bare, json!({"type":"mention","attrs":{"id":ANA}}));
        let not_a_link = json!({"type":"text","text":"a","marks":[{"type":"italic","attrs":{"href":format!("person:{ANA}")}}]});
        assert_eq!(rewrite(&not_a_link, &Refs::default()), not_a_link);
        let web = json!({"type":"text","text":"a","marks":[{"type":"link","attrs":{"href":"https://example.org",
            "target":"_blank","rel":"noopener","class":null,"title":"t"}}]});
        assert_eq!(
            rewrite(&web, &Refs::default())["marks"],
            json!([{"type":"link","attrs":{"href":"https://example.org"}}])
        );
        let bare_link = json!({"type":"text","text":"a","marks":[{"type":"link"}]});
        assert_eq!(rewrite(&bare_link, &Refs::default()), bare_link);
    }

    #[test]
    fn attachment_images_point_at_their_file_and_links_at_the_content_route() {
        let att = Uuid::from_u128(0xe1);
        let file = Uuid::from_u128(0xf1);
        let files = Refs {
            files: HashMap::from([(att, file)]),
            ..Refs::default()
        };
        let v = json!({"type":"doc","content":[
            {"type":"image","attrs":{"src":format!("/api/v1/docs/attachments/{att}"),"alt":null,"title":"a.png"}},
            {"type":"image","attrs":{"src":format!("/api/v1/docs/attachments/{att}"),"alt":"kept"}},
            {"type":"image","attrs":{"src":format!("/api/v1/docs/attachments/{}", Uuid::from_u128(9))}},
            {"type":"image","attrs":{"src":"https://example.org/a.png","title":7,"height":20,"width":30}},
            {"type":"image"},
            {"type":"paragraph","content":[{"type":"text","text":"file",
              "marks":[{"type":"link","attrs":{"href":format!("/api/v1/docs/attachments/{att}")}},{"type":"bold"}]}]}
        ]});
        let out = rewrite(&v, &files);
        let first = &out["content"][0]["attrs"];
        assert_eq!(first["src"], Value::Null);
        assert_eq!(first["attachmentId"], json!(att.to_string()));
        assert_eq!(first["blobId"], json!(file.to_string()));
        assert_eq!(first["alt"], "a.png");
        assert_eq!(out["content"][1]["attrs"]["alt"], "kept");
        assert_eq!(out["content"][2], v["content"][2]);
        assert_eq!(
            out["content"][3],
            json!({"type":"image","attrs":{"src":"https://example.org/a.png","width":30}})
        );
        assert_eq!(out["content"][4], v["content"][4]);
        let marks = &out["content"][5]["content"][0]["marks"];
        assert_eq!(
            marks[0]["attrs"]["href"],
            json!(format!("/api/v1/docs/attachments/{att}/content"))
        );
        assert_eq!(marks[1], json!({"type":"bold"}));
    }

    #[test]
    fn only_whole_v1_attachment_paths_name_an_attachment() {
        let id = Uuid::from_u128(0xe1);
        assert_eq!(
            v1_attachment(&format!("/api/v1/docs/attachments/{id}")),
            Some(id)
        );
        assert_eq!(
            v1_attachment(&format!("/api/v1/docs/attachments/{id}/content")),
            None
        );
        assert_eq!(
            v1_attachment(&format!("https://x/api/v1/docs/attachments/{id}")),
            None
        );
    }

    #[test]
    fn every_v1_node_kind_survives_with_block_ids() {
        let v = json!({"type":"doc","content":[
            {"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Title"}]},
            {"type":"paragraph","content":[{"type":"text","text":"b","marks":[{"type":"bold"},{"type":"italic"},
              {"type":"strike"},{"type":"underline"}]},{"type":"hardBreak"},{"type":"text","text":"c","marks":[{"type":"code"}]},
              {"type":"text","text":"l","marks":[{"type":"link","attrs":{"href":"https://example.org","target":"_blank"}}]}]},
            {"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"one"}]}]}]},
            {"type":"orderedList","attrs":{"start":3},"content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"two"}]}]}]},
            {"type":"taskList","content":[{"type":"taskItem","attrs":{"checked":true},"content":[{"type":"paragraph","content":[{"type":"text","text":"done"}]}]}]},
            {"type":"blockquote","content":[{"type":"paragraph","content":[{"type":"text","text":"quoted"}]}]},
            {"type":"codeBlock","attrs":{"language":"rust"},"content":[{"type":"text","text":"fn main() {}"}]},
            {"type":"horizontalRule"},
            {"type":"table","content":[{"type":"tableRow","content":[
              {"type":"tableHeader","attrs":{"colspan":1,"rowspan":1,"colwidth":null},"content":[{"type":"paragraph","content":[{"type":"text","text":"h"}]}]}]},
              {"type":"tableRow","content":[{"type":"tableCell","attrs":{"colspan":1,"rowspan":1,"colwidth":null},"content":[{"type":"paragraph","content":[{"type":"text","text":"cell"}]}]}]}]},
            {"type":"image","attrs":{"src":"https://example.org/a.png","alt":"pic","title":"t"}}
        ]});
        let out = page(&v, &Refs::default(), "");
        assert_eq!(out.damaged, 0);
        let kinds: Vec<&str> = out.doc.blocks().iter().map(|b| b.kind.as_str()).collect();
        assert_eq!(
            kinds,
            [
                "heading",
                "paragraph",
                "bulletList",
                "orderedList",
                "taskList",
                "blockquote",
                "codeBlock",
                "horizontalRule",
                "table",
                "image"
            ]
        );
        assert!(out.doc.blocks().iter().all(|b| b.block_id().is_some()));
        let text = omz_docmodel::to_text(&out.doc);
        for word in [
            "Title",
            "one",
            "two",
            "done",
            "quoted",
            "fn main() {}",
            "cell",
        ] {
            assert!(text.contains(word), "{word} in {text}");
        }
        let md = omz_docmodel::to_markdown(&out.doc);
        assert!(md.contains("- [x] done"), "{md}");
        assert!(md.contains("**"), "{md}");
    }

    #[test]
    fn blocks_outside_the_schema_are_counted_and_unreadable_ones_kept_as_text() {
        let v = json!({"type":"doc","content":[
            {"type":"paragraph","content":[{"type":"text","text":"fine"}]},
            {"type":"youtube","attrs":{"src":"x"},"content":[{"type":"text","text":"odd"}]},
            "just a string",
            {"content":[{"text":"no type"}]}
        ]});
        let out = page(&v, &Refs::default(), "");
        assert_eq!(out.damaged, 3);
        let panels: Vec<_> = out
            .doc
            .blocks()
            .iter()
            .filter(|b| b.kind == "panel")
            .collect();
        assert_eq!(panels.len(), 2);
        let text = omz_docmodel::to_text(&out.doc);
        assert!(
            text.contains("fine") && text.contains("just a string") && text.contains("no type"),
            "{text}"
        );
        assert!(text.contains(UNREADABLE), "{text}");
    }

    #[test]
    fn a_body_that_is_no_document_becomes_one_panel_of_its_text() {
        for v in [
            json!("text"),
            json!({"type":"doc","content":"x"}),
            json!(null),
        ] {
            let out = page(&v, &Refs::default(), "line one\n\n  line two  ");
            assert_eq!(out.damaged, 1, "{v}");
            let blocks = out.doc.blocks();
            assert_eq!(blocks.len(), 1);
            let panel = blocks.first().unwrap();
            assert_eq!(panel.kind, "panel");
            assert_eq!(panel.attrs["kind"], "warning");
            let lines: Vec<String> = panel
                .content
                .iter()
                .map(omz_docmodel::Node::plain_text)
                .collect();
            assert_eq!(lines, [UNREADABLE, "line one", "line two"]);
        }
        let empty = page(&json!({"type":"doc"}), &Refs::default(), "ignored");
        assert_eq!(empty.damaged, 0);
        assert_eq!(omz_docmodel::to_text(&empty.doc).trim(), "");
        assert_eq!(empty.doc.blocks().len(), 1);
    }

    #[test]
    fn text_is_collected_from_text_and_content_only() {
        let v = json!({"type":"x","attrs":{"src":"no"},"text":"a","content":[{"text":"b"},"c",1,null,true,[{"text":"d"}]]});
        assert_eq!(all_text(&v), "a\nb\nc\nd");
    }

    #[test]
    fn comment_link_mentions_take_the_mention_form() {
        let id = Uuid::parse_str(ANA).unwrap();
        assert_eq!(
            comment_markdown(&format!(
                "hi [@Ana D](person:{id}), see [@x](https://e) and [@](person:{id}) [@Bo](person:no)"
            )),
            format!(
                "hi @[Ana D](person:{id}), see [@x](https://e) and [@](person:{id}) [@Bo](person:no)"
            )
        );
        assert_eq!(comment_markdown("no mentions [@"), "no mentions [@");
        assert_eq!(
            comment_markdown(&format!("é[@Ü](person:{id})!")),
            format!("é@[Ü](person:{id})!")
        );
        assert_eq!(
            comment_markdown(&format!("[@a]b](person:{id})")),
            format!("[@a]b](person:{id})")
        );
        assert_eq!(
            comment_markdown(&format!("[@a\nb](person:{id})")),
            format!("[@a\nb](person:{id})")
        );
        assert_eq!(
            comment_markdown(&format!("[@a](person:{id}")),
            format!("[@a](person:{id}")
        );
    }

    #[test]
    fn mentions_read_back_from_markdown_and_rewritten_nodes() {
        let id = Uuid::parse_str(ANA).unwrap();
        let doc = omz_docmodel::from_markdown(&comment_markdown(&format!(
            "ping [@Ana](person:{id}) [@Ana](person:{id})"
        )));
        assert_eq!(omz_docmodel::mentions(&doc), [id]);
        let v = json!({"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"text","text":"@Ana","marks":[{"type":"link","attrs":{"href":format!("person:{id}")}}]}]}]});
        let out = page(&v, &Refs::default(), "");
        assert_eq!(out.damaged, 0);
        assert_eq!(omz_docmodel::mentions(&out.doc), [id]);
        assert!(omz_docmodel::to_markdown(&out.doc).contains(&format!("@[Ana](person:{id})")));
    }

    #[test]
    fn at_names_are_found_where_v1_found_them() {
        let names = |text: &str| -> Vec<(usize, usize, String)> {
            at_names(text)
                .into_iter()
                .map(|(r, n)| (r.start, r.end, n))
                .collect()
        };
        assert_eq!(
            names("ping @mara and @Carl."),
            [(5, 10, "mara".into()), (15, 20, "carl".into())]
        );
        assert_eq!(
            names("(@mara@example.com)"),
            [(1, 18, "mara@example.com".into())]
        );
        assert_eq!(
            names("mail ada@example.com or @ or @@x"),
            [(30, 32, "x".into())]
        );
        assert_eq!(names("@ada_l-b+c%"), [(0, 11, "ada_l-b+c%".into())]);
        assert_eq!(names("end @x@."), [(4, 6, "x".into())]);
        assert_eq!(names("é@ü @Ünï"), [(6, 12, "ünï".into())]);
        assert_eq!(names("@a.@b"), [(0, 5, "a.@b".into())]);
        assert_eq!(names(""), []);
    }

    fn people() -> Refs {
        let ana = Person {
            id: Uuid::parse_str(ANA).unwrap(),
            name: "Ana Diaz".into(),
        };
        let bo = Person {
            id: Uuid::from_u128(0xb0),
            name: " ".into(),
        };
        Refs {
            names: [
                ("ana".into(), ana.clone()),
                ("ana@example.org".into(), ana),
                ("bo".into(), bo),
            ]
            .into(),
            ..Refs::default()
        }
    }

    #[test]
    fn known_at_names_become_mentions_in_plain_text_only() {
        let bo = Uuid::from_u128(0xb0).to_string();
        let v = json!({"type":"paragraph","content":[
            {"type":"text","text":"hi @ana, @Bo and @zed","marks":[{"type":"bold"}]},
            {"type":"text","text":"@ana@example.org"},
            {"type":"text","text":"@ana","marks":[{"type":"code"}]},
            {"type":"text","text":"@ana","marks":[{"type":"link","attrs":{"href":"https://e"}}]},
            {"type":"text","text":"no one @zed"},
            {"type":"hardBreak"}
        ]});
        let out = rewrite(&v, &people());
        assert_eq!(
            out["content"],
            json!([
                {"type":"text","text":"hi ","marks":[{"type":"bold"}]},
                {"type":"mention","attrs":{"id":ANA,"label":"Ana Diaz"}},
                {"type":"text","text":", ","marks":[{"type":"bold"}]},
                {"type":"mention","attrs":{"id":bo,"label":"Bo"}},
                {"type":"text","text":" and @zed","marks":[{"type":"bold"}]},
                {"type":"mention","attrs":{"id":ANA,"label":"Ana Diaz"}},
                {"type":"text","text":"@ana","marks":[{"type":"code"}]},
                {"type":"text","text":"@ana","marks":[{"type":"link","attrs":{"href":"https://e"}}]},
                {"type":"text","text":"no one @zed"},
                {"type":"hardBreak"}
            ])
        );
        let doc = page(&json!({"type":"doc","content":[v]}), &people(), "");
        assert_eq!(doc.damaged, 0);
        assert_eq!(omz_docmodel::mentions(&doc.doc).len(), 2);
        assert_eq!(
            rewrite(&json!({"type":"text"}), &people()),
            json!({"type":"text"})
        );
    }
}
