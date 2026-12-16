use serde_json::Value;

const MAX_CELL: usize = 48;

/// How answers are printed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Output {
    Human,
    Json,
}

/// The text printed for an API answer.
pub(crate) fn render(value: &Value, output: Output) -> String {
    match (output, value) {
        (Output::Json, _) => pretty(value),
        (Output::Human, Value::Null) => String::new(),
        (Output::Human, Value::Object(map)) => match map.get("items").and_then(Value::as_array) {
            Some(items) => match map.get("next_cursor").and_then(Value::as_str) {
                Some(cursor) => format!("{}\nmore: --cursor {cursor}", table(items)),
                None => table(items),
            },
            None => fields(map.iter()),
        },
        (Output::Human, Value::Array(items)) => table(items),
        (Output::Human, Value::String(text)) => text.clone(),
        (Output::Human, Value::Bool(_) | Value::Number(_)) => value.to_string(),
    }
}

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_never| value.to_string())
}

fn cell(value: &Value) -> String {
    let text = match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Bool(_) | Value::Number(_) | Value::Array(_) | Value::Object(_) => value.to_string(),
    };
    let flat = text.replace(['\n', '\t'], " ");
    if flat.chars().count() > MAX_CELL {
        let cut: String = flat.chars().take(MAX_CELL - 1).collect();
        format!("{cut}…")
    } else {
        flat
    }
}

fn fields<'a>(entries: impl Iterator<Item = (&'a String, &'a Value)>) -> String {
    let entries: Vec<(&String, &Value)> = entries.collect();
    let width = entries
        .iter()
        .map(|(k, _)| k.chars().count())
        .max()
        .unwrap_or(0);
    entries
        .iter()
        .map(|(key, value)| match value {
            Value::Object(_) | Value::Array(_) => format!("{key:width$}  {value}"),
            Value::String(text) if !text.contains(['\n', '\t']) => {
                format!("{key:width$}  {text}")
            }
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
                format!("{key:width$}  {}", cell(value))
                    .trim_end()
                    .to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Columns are the keys of the first object, in order; rows that are not objects show as one cell.
fn table(items: &[Value]) -> String {
    let Some(first) = items.first() else {
        return "(none)".to_owned();
    };
    let Some(columns) = first
        .as_object()
        .map(|o| o.keys().cloned().collect::<Vec<_>>())
    else {
        return items.iter().map(cell).collect::<Vec<_>>().join("\n");
    };
    let rows: Vec<Vec<String>> = items
        .iter()
        .map(|item| {
            columns
                .iter()
                .map(|c| cell(item.get(c).unwrap_or(&Value::Null)))
                .collect()
        })
        .collect();
    let widths: Vec<usize> = columns
        .iter()
        .enumerate()
        .map(|(i, name)| {
            rows.iter()
                .filter_map(|row| row.get(i))
                .map(|c| c.chars().count())
                .chain([name.chars().count()])
                .max()
                .unwrap_or(0)
        })
        .collect();
    let line = |cells: &[String]| {
        cells
            .iter()
            .zip(&widths)
            .map(|(c, w)| format!("{c:w$}"))
            .collect::<Vec<_>>()
            .join("  ")
            .trim_end()
            .to_owned()
    };
    let header: Vec<String> = columns.iter().map(|c| c.to_uppercase()).collect();
    [line(&header)]
        .into_iter()
        .chain(rows.iter().map(|row| line(row)))
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{Output, render};

    #[test]
    fn renders_answers_for_people() {
        let long = "x".repeat(60);
        let cases = [
            (
                json!({"items": [{"id": 1, "name": "Ann"}, {"id": 22, "name": null}], "next_cursor": "c2"}),
                "ID  NAME\n1   Ann\n22\nmore: --cursor c2".to_owned(),
            ),
            (
                json!({"items": [], "next_cursor": null}),
                "(none)".to_owned(),
            ),
            (json!(["a", 2]), "a\n2".to_owned()),
            (
                json!({"id": 7, "long_name": "multi\nline", "tags": ["a"]}),
                "id         7\nlong_name  multi line\ntags       [\"a\"]".to_owned(),
            ),
            (json!({"n": long}), format!("n  {long}")),
            (
                json!({"n": format!("{long}\n")}),
                format!("n  {}…", "x".repeat(47)),
            ),
            (
                json!({"n": "y".repeat(48)}),
                format!("n  {}", "y".repeat(48)),
            ),
            (json!("plain"), "plain".to_owned()),
            (json!(true), "true".to_owned()),
            (json!(null), String::new()),
        ];
        for (value, expected) in cases {
            assert_eq!(render(&value, Output::Human), expected, "{value}");
        }
    }

    #[test]
    fn json_output_is_pretty_and_complete() {
        let value = json!({"items": [{"id": 1}], "next_cursor": null});
        assert_eq!(
            render(&value, Output::Json),
            "{\n  \"items\": [\n    {\n      \"id\": 1\n    }\n  ],\n  \"next_cursor\": null\n}"
        );
    }
}
