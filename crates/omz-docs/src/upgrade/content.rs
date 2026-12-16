//! v0.1 page and comment content in the v0.2 document schema.
//!
//! v0.1 stored Tiptap JSON from `StarterKit`, link, task list, table and image. It is a subset of the schema.
//! This module rewrites the four differences.
//! A mention was `@Name` text under a `person:<uuid>` link.
//! An image pointed at `/api/v1/docs/attachments/{id}`.
//! Links and images carried Tiptap attrs the schema does not have: `target`, `rel`, `class`, `title`, `height`.
//! Blocks carried no ids.

use std::collections::HashMap;

use omz_docmodel::{Doc, Node};
use serde_json::{Map, Value};
use uuid::Uuid;

/// Where v0.1 served an attachment's bytes.
const V1_ATTACHMENT: &str = "/api/v1/docs/attachments/";

/// What the text of a block that could not be read is kept under.
pub(crate) const UNREADABLE: &str = "This block could not be converted from the previous version of Docs. Its text is \
kept below, and the original is kept in the docs_v1 tables.";

/// A converted document and how many of its top-level blocks needed more than the v0.1 rewrites.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Converted {
    pub(crate) doc: Doc,
    pub(crate) damaged: usize,
}

/// `json`, a v0.1 page body, as a v0.2 document. `files` maps v0.1 attachment ids to their v0.2 file ids.
/// A body that is not a document becomes one panel holding `fallback_text`.
pub(crate) fn page(json: &Value, files: &HashMap<Uuid, Uuid>, fallback_text: &str) -> Converted {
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
        let block = rewrite(block, files);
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
pub(crate) fn rewrite(v: &Value, files: &HashMap<Uuid, Uuid>) -> Value {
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
                |items| Value::Array(items.iter().map(|i| rewrite(i, files)).collect()),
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
        image(&mut out, files);
    }
    Value::Object(out)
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

    use super::{UNREADABLE, all_text, comment_markdown, page, rewrite, v1_attachment};

    const ANA: &str = "0193a1b2-0000-7000-8000-0000000000a1";

    #[test]
    fn a_person_link_becomes_a_mention_node() {
        let v = json!({"type":"paragraph","content":[
            {"type":"text","text":"hi "},
            {"type":"text","text":"@Ana Diaz","marks":[{"type":"link","attrs":{"href":format!("person:{ANA}")}}]},
            {"type":"text","text":"x","marks":[{"type":"link","attrs":{"href":"person:nope"}}]},
            {"type":"text","text":"y","marks":[{"type":"bold"}]}
        ]});
        let out = rewrite(&v, &HashMap::new());
        assert_eq!(
            out["content"][1],
            json!({"type":"mention","attrs":{"id":ANA,"label":"Ana Diaz"}})
        );
        assert_eq!(out["content"][2]["type"], "text");
        assert_eq!(out["content"][3]["type"], "text");
        let bare = rewrite(
            &json!({"type":"text","text":"@","marks":[{"type":"link","attrs":{"href":format!("person:{ANA}")}}]}),
            &HashMap::new(),
        );
        assert_eq!(bare, json!({"type":"mention","attrs":{"id":ANA}}));
        let not_a_link = json!({"type":"text","text":"a","marks":[{"type":"italic","attrs":{"href":format!("person:{ANA}")}}]});
        assert_eq!(rewrite(&not_a_link, &HashMap::new()), not_a_link);
        let web = json!({"type":"text","text":"a","marks":[{"type":"link","attrs":{"href":"https://example.org",
            "target":"_blank","rel":"noopener","class":null,"title":"t"}}]});
        assert_eq!(
            rewrite(&web, &HashMap::new())["marks"],
            json!([{"type":"link","attrs":{"href":"https://example.org"}}])
        );
        let bare_link = json!({"type":"text","text":"a","marks":[{"type":"link"}]});
        assert_eq!(rewrite(&bare_link, &HashMap::new()), bare_link);
    }

    #[test]
    fn attachment_images_point_at_their_file_and_links_at_the_content_route() {
        let att = Uuid::from_u128(0xe1);
        let file = Uuid::from_u128(0xf1);
        let files = HashMap::from([(att, file)]);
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
        let out = page(&v, &HashMap::new(), "");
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
        let out = page(&v, &HashMap::new(), "");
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
            let out = page(&v, &HashMap::new(), "line one\n\n  line two  ");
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
        let empty = page(&json!({"type":"doc"}), &HashMap::new(), "ignored");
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
        let out = page(&v, &HashMap::new(), "");
        assert_eq!(out.damaged, 0);
        assert_eq!(omz_docmodel::mentions(&out.doc), [id]);
        assert!(omz_docmodel::to_markdown(&out.doc).contains(&format!("@[Ana](person:{id})")));
    }
}
