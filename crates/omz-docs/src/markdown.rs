use serde_json::{Value, json};

pub(crate) fn from_markdown(markdown: &str) -> Value {
    let lines: Vec<&str> = markdown.lines().collect();
    let mut blocks = Vec::new();
    let mut cursor = 0;
    while let Some(line) = lines.get(cursor).copied() {
        let before = cursor;
        if line.trim().is_empty() {
            cursor = cursor.saturating_add(1);
        } else if is_fence(line) {
            blocks.push(code_block(&lines, &mut cursor));
        } else if let Some((level, text)) = heading(line) {
            blocks.push(json!({"type":"heading","attrs":{"level":level},"content":inline(&text)}));
            cursor = cursor.saturating_add(1);
        } else if line.trim_start().starts_with('>') {
            blocks.push(quote(&lines, &mut cursor));
        } else if list_marker(line).is_some() {
            blocks.push(list(&lines, &mut cursor));
        } else if is_table(
            lines
                .get(cursor.saturating_add(1))
                .copied()
                .unwrap_or_default(),
        ) && line.contains('|')
        {
            blocks.push(table(&lines, &mut cursor));
        } else {
            blocks.push(paragraph(&lines, &mut cursor));
        }
        if cursor == before {
            cursor = cursor.saturating_add(1);
        }
    }
    json!({"type":"doc","content":blocks})
}

pub(crate) fn to_markdown(document: &Value) -> String {
    document
        .get("content")
        .and_then(Value::as_array)
        .map(|blocks| {
            blocks
                .iter()
                .map(render_block)
                .collect::<Vec<_>>()
                .join("\n\n")
        })
        .unwrap_or_default()
}

pub(crate) fn plain_text(document: &Value) -> String {
    let mut lines = Vec::new();
    collect_plain(document, &mut lines);
    lines
        .concat()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn collect_plain(node: &Value, out: &mut Vec<String>) {
    let kind = node.get("type").and_then(Value::as_str).unwrap_or_default();
    if kind == "text" {
        if let Some(text) = node.get("text").and_then(Value::as_str) {
            out.push(text.to_owned());
        }
        return;
    }
    if kind == "hardBreak" {
        out.push(" ".to_owned());
        return;
    }
    if let Some(children) = node.get("content").and_then(Value::as_array) {
        for child in children {
            collect_plain(child, out);
        }
    }
    if matches!(
        kind,
        "paragraph"
            | "heading"
            | "codeBlock"
            | "listItem"
            | "taskItem"
            | "tableCell"
            | "tableHeader"
    ) {
        out.push(" ".to_owned());
    }
}

fn paragraph(lines: &[&str], cursor: &mut usize) -> Value {
    let start = *cursor;
    while let Some(line) = lines.get(*cursor).copied() {
        if line.trim().is_empty() || begins_block(line) {
            break;
        }
        *cursor = (*cursor).saturating_add(1);
    }
    let mut content = Vec::new();
    let mut text = String::new();
    for line in lines.get(start..*cursor).unwrap_or_default() {
        if !text.is_empty() {
            text.push(' ');
        }
        if let Some(kept) = line.strip_suffix("  ") {
            text.push_str(kept.trim_end());
            content.extend(inline(&text));
            content.push(json!({"type":"hardBreak"}));
            text.clear();
        } else {
            text.push_str(line);
        }
    }
    let ends_in_break = content
        .last()
        .and_then(|node| node.get("type"))
        .and_then(Value::as_str)
        == Some("hardBreak");
    if ends_in_break && text.is_empty() {
        content.pop();
    }
    content.extend(inline(&text));
    json!({"type":"paragraph","content":content})
}

fn code_block(lines: &[&str], cursor: &mut usize) -> Value {
    let opener = lines.get(*cursor).copied().unwrap_or_default();
    let marker = opener
        .trim_start()
        .chars()
        .take_while(|ch| *ch == '`' || *ch == '~')
        .collect::<String>();
    *cursor = (*cursor).saturating_add(1);
    let mut code = Vec::new();
    while let Some(line) = lines.get(*cursor).copied() {
        *cursor = (*cursor).saturating_add(1);
        if line.trim_start().starts_with(&marker) {
            break;
        }
        code.push(line);
    }
    json!({"type":"codeBlock","content":[{"type":"text","text":code.join("\n")}]})
}

fn quote(lines: &[&str], cursor: &mut usize) -> Value {
    let mut quoted = Vec::new();
    while let Some(line) = lines.get(*cursor).copied() {
        let Some(line) = line.trim_start().strip_prefix('>') else {
            break;
        };
        quoted.push(line.trim_start());
        *cursor = (*cursor).saturating_add(1);
    }
    let nested = from_markdown(&quoted.join("\n"));
    let content = nested.get("content").cloned().unwrap_or_else(|| json!([]));
    json!({"type":"blockquote","content":content})
}

fn list(lines: &[&str], cursor: &mut usize) -> Value {
    let first = list_marker(lines.get(*cursor).copied().unwrap_or_default());
    let ordered = first.as_ref().is_some_and(|marker| marker.ordered);
    let task = first
        .as_ref()
        .is_some_and(|marker| marker.checked.is_some());
    let list_kind = if task {
        "taskList"
    } else if ordered {
        "orderedList"
    } else {
        "bulletList"
    };
    let mut items = Vec::new();
    while let Some(line) = lines.get(*cursor).copied() {
        let Some(marker) = list_marker(line) else {
            break;
        };
        if marker.ordered != ordered || marker.checked.is_some() != task {
            break;
        }
        *cursor = (*cursor).saturating_add(1);
        let content = json!([{"type":"paragraph","content":inline(&marker.text)}]);
        if task {
            items.push(json!({"type":"taskItem","attrs":{"checked":marker.checked.unwrap_or(false)},"content":content}));
        } else {
            items.push(json!({"type":"listItem","content":content}));
        }
    }
    json!({"type":list_kind,"content":items})
}

fn table(lines: &[&str], cursor: &mut usize) -> Value {
    let header = split_cells(lines.get(*cursor).copied().unwrap_or_default());
    *cursor = (*cursor).saturating_add(2);
    let mut rows = Vec::new();
    rows.push(json!({"type":"tableRow","content":header.iter().map(|cell| json!({"type":"tableHeader","content":[{"type":"paragraph","content":inline(cell)}]})).collect::<Vec<_>>()}));
    while let Some(line) = lines.get(*cursor).copied() {
        if !line.contains('|') {
            break;
        }
        let cells = split_cells(line);
        rows.push(json!({"type":"tableRow","content":cells.iter().map(|cell| json!({"type":"tableCell","content":[{"type":"paragraph","content":inline(cell)}]})).collect::<Vec<_>>()}));
        *cursor = (*cursor).saturating_add(1);
    }
    json!({"type":"table","content":rows})
}

#[derive(Clone)]
struct Marker {
    ordered: bool,
    checked: Option<bool>,
    text: String,
}

fn list_marker(line: &str) -> Option<Marker> {
    let trim = line.trim_start();
    let mut chars = trim.chars();
    let first = chars.next()?;
    let ordered = first.is_ascii_digit();
    if ordered {
        let (prefix, rest) = trim.split_once('.')?;
        if prefix.chars().all(|character| character.is_ascii_digit()) {
            let rest = rest.strip_prefix(' ')?;
            return Some(Marker {
                ordered: true,
                checked: None,
                text: rest.to_owned(),
            });
        }
    }
    if !matches!(first, '-' | '+' | '*') || chars.next()? != ' ' {
        return None;
    }
    let mut text = chars.as_str().to_owned();
    let checked = if let Some(after) = text.strip_prefix("[ ] ") {
        text = after.to_owned();
        Some(false)
    } else if let Some(after) = text
        .strip_prefix("[x] ")
        .or_else(|| text.strip_prefix("[X] "))
    {
        text = after.to_owned();
        Some(true)
    } else {
        None
    };
    Some(Marker {
        ordered: false,
        checked,
        text,
    })
}

fn heading(line: &str) -> Option<(u8, String)> {
    let trim = line.trim_start();
    let count = trim.chars().take_while(|ch| *ch == '#').count();
    if !(1..=6).contains(&count) {
        return None;
    }
    let rest = trim.chars().skip(count).collect::<String>();
    rest.strip_prefix(' ')
        .map(|text| (u8::try_from(count).unwrap_or(6), text.to_owned()))
}

fn is_fence(line: &str) -> bool {
    let trim = line.trim_start();
    trim.starts_with("```") || trim.starts_with("~~~")
}

fn is_table(line: &str) -> bool {
    line.contains('|') && line.chars().any(|ch| ch == '-')
}

fn begins_block(line: &str) -> bool {
    heading(line).is_some()
        || is_fence(line)
        || line.trim_start().starts_with('>')
        || list_marker(line).is_some()
}

fn split_cells(line: &str) -> Vec<String> {
    line.trim()
        .trim_matches('|')
        .split('|')
        .map(|cell| cell.trim().trim_matches(':').trim().to_owned())
        .collect()
}

fn inline(text: &str) -> Vec<Value> {
    let mut rest = text;
    let mut nodes = Vec::new();
    while !rest.is_empty() {
        let mut matched = false;
        for (delimiter, mark) in [
            ("**", "bold"),
            ("__", "bold"),
            ("*", "italic"),
            ("_", "italic"),
            ("`", "code"),
        ] {
            if let Some(inner) = rest.strip_prefix(delimiter) {
                if let Some(end) = find_closing(inner, delimiter) {
                    let (value, tail) = inner.split_at(end);
                    let tail = tail.strip_prefix(delimiter).unwrap_or_default();
                    if mark == "code" {
                        nodes.push(json!({"type":"text","text":value,"marks":[{"type":mark}]}));
                    } else {
                        nodes.extend(with_mark(inline(value), &json!({"type":mark})));
                    }
                    rest = tail;
                    matched = true;
                    break;
                }
            }
        }
        if matched {
            continue;
        }
        if let Some(link) = parse_link(rest) {
            let mark = json!({"type":"link","attrs":{"href":link.href}});
            nodes.extend(with_mark(inline(&link.label), &mark));
            rest = link.rest;
            continue;
        }
        let (ch, tail) = if let Some(after_escape) = rest.strip_prefix('\\') {
            match after_escape.chars().next() {
                Some(ch) => (ch, after_escape.strip_prefix(ch).unwrap_or_default()),
                None => ('\\', ""),
            }
        } else {
            match rest.chars().next() {
                Some(ch) => (ch, rest.strip_prefix(ch).unwrap_or_default()),
                None => (' ', ""),
            }
        };
        push_text(&mut nodes, ch, &[]);
        rest = tail;
    }
    nodes
}

fn find_closing(text: &str, delimiter: &str) -> Option<usize> {
    let mut escaped = false;
    for (index, ch) in text.char_indices() {
        if escaped {
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
        } else if text
            .get(index..)
            .is_some_and(|tail| tail.starts_with(delimiter))
        {
            return Some(index);
        }
    }
    None
}

fn with_mark(mut nodes: Vec<Value>, mark: &Value) -> Vec<Value> {
    for node in &mut nodes {
        if let Some(marks) = node.get_mut("marks").and_then(Value::as_array_mut) {
            marks.push(mark.clone());
        } else if let Some(object) = node.as_object_mut() {
            object.insert("marks".to_owned(), json!([mark]));
        }
    }
    nodes
}

const INLINE_SPECIAL: &[char] = &['\\', '*', '_', '`', '[', ']'];

fn escape_inline(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        if INLINE_SPECIAL.contains(&ch) {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

fn escape_block_start(line: String) -> String {
    if begins_block(&line) || line.trim_start().starts_with('|') {
        format!("\\{line}")
    } else {
        line
    }
}

struct Link<'a> {
    label: String,
    href: String,
    rest: &'a str,
}

fn parse_link(text: &str) -> Option<Link<'_>> {
    let after_open = text.strip_prefix('[')?;
    let (label, after_label) = after_open.split_once("](")?;
    let (href, after_href) = after_label.split_once(')')?;
    Some(Link {
        label: label.to_owned(),
        href: href.to_owned(),
        rest: after_href,
    })
}

fn push_text(nodes: &mut Vec<Value>, ch: char, marks: &[Value]) {
    if let Some(last) = nodes.last_mut() {
        if last
            .get("marks")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
            && marks.is_empty()
        {
            if let Some(text) = last.get("text").and_then(Value::as_str).map(str::to_owned) {
                if let Some(object) = last.as_object_mut() {
                    object.insert("text".to_owned(), json!(format!("{text}{ch}")));
                    return;
                }
            }
        }
    }
    nodes.push(json!({"type":"text","text":ch.to_string()}));
}

fn render_block(block: &Value) -> String {
    let kind = block
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match kind {
        "paragraph" => escape_block_start(render_inline(block)),
        "heading" => {
            let level = block
                .get("attrs")
                .and_then(|attrs| attrs.get("level"))
                .and_then(Value::as_u64)
                .unwrap_or(1)
                .clamp(1, 6);
            format!(
                "{} {}",
                "#".repeat(usize::try_from(level).unwrap_or(1)),
                render_inline(block)
            )
        }
        "codeBlock" => format!("```\n{}\n```", block_text(block)),
        "blockquote" => render_children(block)
            .lines()
            .map(|line| format!("> {line}"))
            .collect::<Vec<_>>()
            .join("\n"),
        "bulletList" | "orderedList" | "taskList" => render_list(block, kind),
        "table" => render_table(block),
        _ => render_children(block),
    }
}

fn render_children(block: &Value) -> String {
    block
        .get("content")
        .and_then(Value::as_array)
        .map(|children| {
            children
                .iter()
                .map(render_block)
                .collect::<Vec<_>>()
                .join("\n\n")
        })
        .unwrap_or_default()
}

fn render_list(block: &Value, kind: &str) -> String {
    block
        .get("content")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .enumerate()
                .map(|(index, item)| {
                    let marker = if kind == "orderedList" {
                        format!("{}. ", index + 1)
                    } else if kind == "taskList" {
                        let checked = item
                            .get("attrs")
                            .and_then(|attrs| attrs.get("checked"))
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        format!("- [{}] ", if checked { "x" } else { " " })
                    } else {
                        "- ".to_owned()
                    };
                    let content = item
                        .get("content")
                        .and_then(Value::as_array)
                        .map(|children| {
                            children
                                .iter()
                                .map(render_block)
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .unwrap_or_default();
                    format!("{marker}{}", content.replace('\n', "\n  "))
                })
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

fn render_table(block: &Value) -> String {
    let rows = block
        .get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let rendered = rows
        .iter()
        .map(|row| {
            row.get("content")
                .and_then(Value::as_array)
                .map(|cells| {
                    format!(
                        "| {} |",
                        cells.iter().map(cell_text).collect::<Vec<_>>().join(" | ")
                    )
                })
                .unwrap_or_default()
        })
        .collect::<Vec<_>>();
    let Some(header) = rendered.first() else {
        return String::new();
    };
    let columns = rows
        .first()
        .and_then(|row| row.get("content"))
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let mut output = vec![
        header.clone(),
        format!("| {} |", vec!["---"; columns].join(" | ")),
    ];
    output.extend(rendered.into_iter().skip(1));
    output.join("\n")
}

fn cell_text(cell: &Value) -> String {
    cell.get("content")
        .and_then(Value::as_array)
        .map(|blocks| {
            blocks
                .iter()
                .map(render_inline)
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default()
}

fn render_inline(block: &Value) -> String {
    block
        .get("content")
        .and_then(Value::as_array)
        .map(|nodes| nodes.iter().map(render_node).collect::<String>())
        .unwrap_or_default()
}

fn render_node(node: &Value) -> String {
    let kind = node.get("type").and_then(Value::as_str).unwrap_or_default();
    if kind != "text" {
        return if kind == "hardBreak" {
            "  \n".to_owned()
        } else {
            String::new()
        };
    }
    let raw = node.get("text").and_then(Value::as_str).unwrap_or_default();
    let marks = node.get("marks").and_then(Value::as_array);
    let code = marks.is_some_and(|marks| {
        marks
            .iter()
            .any(|mark| mark.get("type").and_then(Value::as_str) == Some("code"))
    });
    let mut text = if code {
        raw.to_owned()
    } else {
        escape_inline(raw)
    };
    if let Some(marks) = marks {
        for mark in marks {
            match mark.get("type").and_then(Value::as_str).unwrap_or_default() {
                "bold" => text = format!("**{text}**"),
                "italic" => text = format!("*{text}*"),
                "code" => text = format!("`{text}`"),
                "link" => {
                    if let Some(href) = mark
                        .get("attrs")
                        .and_then(|attrs| attrs.get("href"))
                        .and_then(Value::as_str)
                    {
                        text = format!("[{text}]({href})");
                    }
                }
                _ => {}
            }
        }
    }
    text
}

fn block_text(block: &Value) -> String {
    block
        .get("content")
        .and_then(Value::as_array)
        .map(|nodes| {
            nodes
                .iter()
                .map(|node| node.get("text").and_then(Value::as_str).unwrap_or_default())
                .collect::<String>()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{from_markdown, plain_text, to_markdown};

    #[test]
    fn markdown_and_prosemirror_round_trip_supported_blocks() {
        let cases = [
            (
                "# Heading\n\nA **bold** and *italic* `code` [link](https://example.org).",
                "# Heading\n\nA **bold** and *italic* `code` [link](https://example.org).",
            ),
            ("- one\n- two", "- one\n- two"),
            ("- [x] done\n- [ ] todo", "- [x] done\n- [ ] todo"),
            ("1. first\n2. second", "1. first\n2. second"),
            ("- bullet\n1. number", "- bullet\n\n1. number"),
            ("> quoted text", "> quoted text"),
            ("```\nlet x = 1;\n```", "```\nlet x = 1;\n```"),
            (
                "| name | value |\n| --- | --- |\n| a | b |",
                "| name | value |\n| --- | --- |\n| a | b |",
            ),
        ];
        for (source, expected) in cases {
            let first = from_markdown(source);
            let rendered = to_markdown(&first);
            assert_eq!(rendered, expected, "{source}");
            let decoded = from_markdown(&rendered);
            assert_eq!(to_markdown(&decoded), expected, "{source}");
            assert_eq!(decoded, first, "JSON round trip for {source}");
        }
    }

    const TYPED: [&str; 14] = [
        "Monday: planning",
        "a: b: c",
        "http://x.y",
        "**bold**: text",
        "- [ ] task: x",
        "# Heading: sub",
        "key:value",
        "snake_case in C:\\dir",
        "1. not a list",
        "> not a quote",
        "| not | a table",
        "~~~",
        "`tick`",
        "[x](y)",
    ];

    #[test]
    fn typed_text_round_trips_through_markdown_exactly() {
        for text in TYPED {
            let node = json!({"type":"text","text":text});
            let paragraph = json!({"type":"paragraph","content":[node]});
            for document in [
                json!({"type":"doc","content":[paragraph]}),
                json!({"type":"doc","content":[{"type":"bulletList","content":[{"type":"listItem","content":[paragraph]}]}]}),
                json!({"type":"doc","content":[{"type":"taskList","content":[{"type":"taskItem","attrs":{"checked":false},"content":[paragraph]}]}]}),
                json!({"type":"doc","content":[{"type":"heading","attrs":{"level":2},"content":[node]}]}),
            ] {
                let markdown = to_markdown(&document);
                assert_eq!(from_markdown(&markdown), document, "{text} as {markdown}");
            }
        }
    }

    #[test]
    fn marked_text_with_markdown_characters_round_trips() {
        let document = json!({"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"text","text":"a*b_c","marks":[{"type":"bold"}]},
            {"type":"text","text":" and "},
            {"type":"text","text":"x_y*z","marks":[{"type":"code"}]},
            {"type":"text","text":" "},
            {"type":"text","text":"2*3","marks":[{"type":"italic"}]},
            {"type":"text","text":" "},
            {"type":"text","text":"my_file","marks":[{"type":"link","attrs":{"href":"https://example.org/a_b"}}]}
        ]}]});
        let markdown = to_markdown(&document);
        assert_eq!(
            markdown,
            "**a\\*b\\_c** and `x_y*z` *2\\*3* [my\\_file](https://example.org/a_b)"
        );
        assert_eq!(from_markdown(&markdown), document);
        assert_eq!(plain_text(&document), "a*b_c and x_y*z 2*3 my_file");
        let broken = json!({"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"text","text":"first"},{"type":"hardBreak"},{"type":"text","text":"second"}
        ]}]});
        assert_eq!(plain_text(&broken), "first second");
    }

    #[test]
    fn markdown_with_colons_keeps_every_word() {
        let source = "# Heading: sub\n\n- Monday: planning\n- a: b: c\n- key:value\n\n- [ ] task: x\n\n**bold**: text and [http://x.y](http://x.y)";
        let document = from_markdown(source);
        assert_eq!(to_markdown(&document), source);
        let escaped = "- \\- \\[ \\] task: x\n\n\\# Heading: sub";
        assert_eq!(to_markdown(&from_markdown(escaped)), escaped);
        assert_eq!(
            plain_text(&from_markdown(escaped)),
            "- [ ] task: x # Heading: sub"
        );
        assert_eq!(
            plain_text(&document),
            "Heading: sub Monday: planning a: b: c key:value task: x bold: text and http://x.y"
        );
    }

    #[test]
    fn markdown_tree_has_plain_search_text_and_inline_marks() {
        let document = from_markdown("# Solar notes\n\nUse **clear** steps.");
        assert_eq!(plain_text(&document), "Solar notes Use clear steps.");
        let content = document.get("content").and_then(Value::as_array).unwrap();
        assert_eq!(content.first().unwrap()["type"], json!("heading"));
        assert_eq!(content[1]["content"][1]["marks"][0]["type"], json!("bold"));
    }

    #[test]
    fn table_separator_needs_a_pipe_in_its_header() {
        let document = from_markdown("plain\n---");
        assert_eq!(document["content"][0]["type"], json!("paragraph"));
        assert_eq!(to_markdown(&document), "plain ---");
        let pipe_only = from_markdown("| header |\n| value |");
        assert_eq!(pipe_only["content"][0]["type"], json!("paragraph"));
    }

    #[test]
    fn markdown_export_keeps_hard_breaks() {
        let document = json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"line"},{"type":"hardBreak"},{"type":"text","text":"next"}]}]});
        assert_eq!(to_markdown(&document), "line  \nnext");
        assert_eq!(from_markdown("line  \nnext"), document);
    }

    #[test]
    fn markdown_import_reads_hard_breaks_inside_paragraphs_only() {
        let document = from_markdown("one\ntwo   \nthree  \nfour\nfive  ");
        assert_eq!(
            document["content"][0]["content"],
            json!([
                {"type":"text","text":"one two"},
                {"type":"hardBreak"},
                {"type":"text","text":"three"},
                {"type":"hardBreak"},
                {"type":"text","text":"four five"}
            ])
        );
        assert_eq!(to_markdown(&document), "one two  \nthree  \nfour five");
    }

    #[test]
    fn markdown_links_preserve_labels_and_destinations() {
        let document = from_markdown("[label](https://example.org)");
        let node = &document["content"][0]["content"][0];
        assert_eq!(node["text"], "label");
        assert_eq!(node["marks"][0]["type"], "link");
        assert_eq!(node["marks"][0]["attrs"]["href"], "https://example.org");
    }

    #[test]
    fn paragraphs_stop_before_each_adjacent_block_kind() {
        let cases: [(&str, &[&str]); 3] = [
            ("intro\n> quote", &["paragraph", "blockquote"]),
            ("intro\n- item", &["paragraph", "bulletList"]),
            ("intro\n```rust\ncode\n```", &["paragraph", "codeBlock"]),
        ];
        for (input, expected) in cases {
            let document = from_markdown(input);
            let kinds: Vec<&str> = document["content"]
                .as_array()
                .unwrap()
                .iter()
                .map(|block| block["type"].as_str().unwrap())
                .collect();
            assert_eq!(kinds, expected);
        }
    }
    #[test]
    fn paragraphs_stop_before_adjacent_block_markers() {
        let document = from_markdown(
            "intro\n# heading\n- item\n> quote\n```rust\ncode\n```\n| a |\n| --- |\n| b |",
        );
        let kinds: Vec<&str> = document["content"]
            .as_array()
            .unwrap()
            .iter()
            .map(|block| block["type"].as_str().unwrap())
            .collect();
        assert_eq!(
            kinds,
            [
                "paragraph",
                "heading",
                "bulletList",
                "blockquote",
                "codeBlock",
                "table"
            ]
        );
        let seven_hashes = from_markdown("####### invalid heading");
        assert_eq!(seven_hashes["content"][0]["type"], json!("paragraph"));
    }
}
