// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! One attr case row (the editor's `schema/attr-cases.json` shape) run through `repair` and `validate`.
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use omz_docmodel::{AttrSpec, Doc, Node, doc_schema, repair, validate};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::sync::OnceLock;

#[derive(Debug, Deserialize)]
pub(crate) struct Row {
    #[serde(default)]
    pub node: Option<String>,
    #[serde(default)]
    pub mark: Option<String>,
    pub attr: String,
    pub value: Value,
    /// The node's other attrs for this row (`{...with, [attr]: value}`), e.g. the `colspan` a `colwidth` follows.
    #[serde(default)]
    pub with: Option<Map<String, Value>>,
    pub clean: Value,
    #[serde(default)]
    pub rule: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

/// Attrs whose repaired value is derived from another attr: an embed's provider follows its URL (`norm::fixup`).
const DERIVED: &[(&str, &str, &str)] = &[("embed", "provider", "youtube")];

impl Row {
    fn owner(&self) -> &str {
        self.node.as_deref().or(self.mark.as_deref()).unwrap_or("")
    }

    pub(crate) fn spec(&self) -> Option<&'static AttrSpec> {
        let s = doc_schema();
        match &self.node {
            Some(n) => s.node(n).and_then(|(_, spec)| spec.attr(&self.attr)),
            None => s
                .mark(self.owner())
                .and_then(|(_, spec)| spec.attr(&self.attr)),
        }
    }

    /// `keep` when the row says so, or (no rule) when the clean value is the value.
    fn keeps(&self) -> bool {
        self.rule
            .as_deref()
            .map_or_else(|| same(&self.value, &self.clean), |r| r == "keep")
    }

    /// The expected repaired value: the row's, or the derived one for attrs that follow another.
    fn expected(&self) -> Value {
        let derived = DERIVED
            .iter()
            .find(|(o, a, _)| *o == self.owner() && *a == self.attr);
        match derived {
            Some((_, _, v)) if !self.keeps() => json!(v),
            _ => self.clean.clone(),
        }
    }
}

/// Number-aware equality (JS writes `2.0` as `2`).
pub(crate) fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same(p, q))
        }
        _ => a == b,
    }
}

/// Runs the row; `Err` says how repair or validate disagreed with it.
pub(crate) fn check(row: &Row) -> Result<(), String> {
    let Some(spec) = row.spec() else {
        return Ok(());
    };
    let (doc, path) = context(row);
    let id = stable_id(&doc, row, &path);
    let at = |d: &Doc| attr_at(d, row, &path, id.as_deref());
    let repaired = at(&repair(
        serde_json::from_value::<Node>(doc.clone()).unwrap_or_default(),
    ));
    repaired_ok(row, spec, repaired)?;
    validated_ok(
        row,
        validate(doc).map(|d| at(&d)).map_err(|e| e.to_string()),
    )
}

/// The node's block id when the row is about another attr: repair may drop the node, and a path would then name
/// its next sibling.
fn stable_id(doc: &Value, row: &Row, path: &[usize]) -> Option<String> {
    let mut n = doc;
    for i in path {
        n = n.get("content")?.get(*i)?;
    }
    (row.attr != "blockId")
        .then(|| n["attrs"]["blockId"].as_str().map(String::from))
        .flatten()
}

/// A block id the row clears (`clean` null): the client then gives the block a fresh id, and repair fills one now.
fn fresh_id(row: &Row, got: &Value) -> bool {
    let fresh = got
        .as_str()
        .is_some_and(|s| (6..=64).contains(&s.len()) && s.chars().all(id_char));
    row.attr == "blockId" && row.clean.is_null() && fresh && *got != row.value
}

fn id_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || "_-".contains(c)
}

/// The repaired value is the row's; an attr reset to its default may take its node along when that leaves the node
/// without a required attr (`NodeSpec::missing_required`: `required`, or `requiredWithout` an unset one).
fn repaired_ok(row: &Row, spec: &AttrSpec, got: Option<Value>) -> Result<(), String> {
    let ok = match &got {
        Some(v) => same(v, &row.expected()) || fresh_id(row, v),
        None => same(&row.clean, &spec.default) && incomplete(row),
    };
    if ok {
        Ok(())
    } else {
        Err(format!("repair gave {got:?}, row says {}", row.expected()))
    }
}

/// The row's node or mark, with the row's attr at its clean value, lacks a required attr.
fn incomplete(row: &Row) -> bool {
    let mut attrs = given(row);
    attrs.insert(row.attr.clone(), row.clean.clone());
    let Some(kind) = row.node.as_deref() else {
        return doc_schema()
            .mark(row.owner())
            .is_some_and(|(_, m)| m.missing_required(&attrs).is_some());
    };
    let (mut doc, path) = context(row);
    let mut all = json_at(&mut doc, &path)
        .and_then(|n| n["attrs"].as_object().cloned())
        .unwrap_or_default();
    all.extend(attrs);
    doc_schema()
        .node(kind)
        .is_some_and(|(_, spec)| spec.missing_required(&all).is_some())
}

/// The row's rule is one of the four, and a `lowercase` row's clean value is its value lowercased.
pub(crate) fn rule_ok(row: &Row) -> bool {
    match row.rule.as_deref() {
        Some("lowercase") => row
            .value
            .as_str()
            .map(str::to_ascii_lowercase)
            .is_some_and(|v| row.clean == v),
        rule => rule.is_none_or(|r| ["keep", "clamp", "default"].contains(&r)),
    }
}

/// Validate keeps a kept value exactly; anything else is refused, dropped, or (a refused URL) set to the clean value.
fn validated_ok(row: &Row, got: Result<Option<Value>, String>) -> Result<(), String> {
    let ok = match (&got, row.keeps()) {
        (Ok(Some(v)), true) => same(v, &row.value),
        (Ok(Some(v)), false) => same(v, &row.clean),
        (_, keeps) => !keeps,
    };
    let what = if row.keeps() { "keeps" } else { "refuses" };
    if ok {
        Ok(())
    } else {
        Err(format!("validate gave {got:?} for a row that {what}"))
    }
}

/// True when the row's attr is not in this crate's schema (a newer editor's attr).
pub(crate) fn unknown(row: &Row) -> bool {
    row.spec().is_none()
}

/// The row's attrs: `{...with, [attr]: value}`.
fn given(row: &Row) -> Map<String, Value> {
    let mut out = row.with.clone().unwrap_or_default();
    out.insert(row.attr.clone(), row.value.clone());
    out
}

/// The every-node fixture with the row's attrs set on the first node of its type; marks get a one-text paragraph.
/// An attr tied to a set one by `lengthEquals` and not set itself takes its default, as in the editor's bare run.
fn context(row: &Row) -> (Value, Vec<usize>) {
    let Some(kind) = &row.node else {
        let mark = json!({"type": row.owner(), "attrs": given(row)});
        let text = json!({"type": "text", "text": "x", "marks": [mark]});
        return (
            json!({"type": "doc", "content": [{"type": "paragraph", "content": [text]}]}),
            vec![0, 0],
        );
    };
    let mut doc = fixture().clone();
    let path = find(&doc, kind).unwrap_or_default();
    let mut attrs = json_at(&mut doc, &path)
        .and_then(|n| n["attrs"].as_object().cloned())
        .unwrap_or_default();
    for name in tied(kind, &given(row)) {
        attrs.remove(&name);
    }
    attrs.extend(given(row));
    if let Some(n) = json_at(&mut doc, &path).and_then(Value::as_object_mut) {
        n.insert("attrs".into(), Value::Object(attrs));
    }
    (doc, path)
}

/// Attrs of node `kind` paired by `lengthEquals` with an attr in `set` and not in `set` themselves.
fn tied(kind: &str, set: &Map<String, Value>) -> Vec<String> {
    let specs = doc_schema()
        .node(kind)
        .map_or_default(|(_, n)| n.attrs.as_slice());
    let pairs = specs.iter().filter_map(|a| {
        a.length_equals
            .as_ref()
            .map(|o| [a.name.clone(), o.clone()])
    });
    let touched = pairs.filter(|p| p.iter().any(|n| set.contains_key(n)));
    touched.flatten().filter(|n| !set.contains_key(n)).collect()
}

/// The attr on the node (or the node's mark) with block id `id`, else at `path`, when it is still the row's type.
fn attr_at(doc: &Doc, row: &Row, path: &[usize], id: Option<&str>) -> Option<Value> {
    let n = match id {
        Some(id) => doc.find_block(id)?,
        None => path.iter().try_fold(doc.root(), |n, i| n.content.get(*i))?,
    };
    match &row.node {
        Some(kind) => (n.kind == *kind)
            .then(|| n.attrs.get(&row.attr).cloned())
            .flatten(),
        None => n
            .marks
            .iter()
            .find(|m| m.kind == row.owner())
            .and_then(|m| m.attrs.get(&row.attr).cloned()),
    }
}

pub(crate) fn fixture() -> &'static Value {
    static DOC: OnceLock<Value> = OnceLock::new();
    DOC.get_or_init(|| {
        let raw = include_str!("../../../../contract/docs/schema/fixtures/every-node.json");
        serde_json::from_str(raw).unwrap_or_else(|e| panic!("every-node.json: {e}"))
    })
}

/// The path (content indices) of the first node of type `kind`, depth first.
pub(crate) fn find(v: &Value, kind: &str) -> Option<Vec<usize>> {
    if v["type"] == kind {
        return Some(Vec::new());
    }
    let kids = v["content"].as_array()?;
    kids.iter()
        .enumerate()
        .find_map(|(i, c)| find(c, kind).map(|p| [vec![i], p].concat()))
}

fn json_at<'a>(v: &'a mut Value, path: &[usize]) -> Option<&'a mut Value> {
    let mut n = v;
    for i in path {
        n = n.get_mut("content")?.get_mut(*i)?;
    }
    Some(n)
}

/// This crate's own rows: the number rule (clamp a finite number of the right kind, else default), enum and
/// pattern misses, the reviewer's probe values and lookup-key names.
pub(crate) const LOCAL: &str = r#"[
 {"node":"heading","attr":"level","value":9,"clean":6,"rule":"clamp"},
 {"node":"heading","attr":"level","value":0,"clean":1,"rule":"clamp"},
 {"node":"heading","attr":"level","value":-3,"clean":1,"rule":"clamp"},
 {"node":"heading","attr":"level","value":2.5,"clean":1,"rule":"default"},
 {"node":"heading","attr":"level","value":"3","clean":1,"rule":"default"},
 {"node":"heading","attr":"level","value":true,"clean":1,"rule":"default"},
 {"node":"heading","attr":"level","value":null,"clean":1,"rule":"default"},
 {"node":"heading","attr":"level","value":[3],"clean":1,"rule":"default"},
 {"node":"heading","attr":"level","value":{"valueOf":3},"clean":1,"rule":"default"},
 {"node":"heading","attr":"level","value":4.0,"clean":4,"rule":"keep"},
 {"node":"tableCell","attr":"colspan","value":99999999,"clean":1000,"rule":"clamp"},
 {"node":"tableCell","attr":"colspan","value":18446744073709551615,"clean":1000,"rule":"clamp"},
 {"node":"tableCell","attr":"colspan","value":1.5,"clean":1,"rule":"default"},
 {"node":"tableHeader","attr":"rowspan","value":70000,"clean":65534,"rule":"clamp"},
 {"node":"tableCell","attr":"colwidth","value":[0,99999,120],"with":{"colspan":3},"clean":[0,10000,120],"rule":"clamp"},
 {"node":"tableCell","attr":"colwidth","value":[0,99999,120],"clean":null,"rule":"default"},
 {"node":"tableCell","attr":"colwidth","value":[100,1.5],"with":{"colspan":2},"clean":null,"rule":"default"},
 {"node":"tableCell","attr":"colwidth","value":"100px","clean":null,"rule":"default"},
 {"node":"tableCell","attr":"colwidth","value":[[100]],"clean":null,"rule":"default"},
 {"node":"tableCell","attr":"colwidth","value":[],"clean":null,"rule":"default"},
 {"node":"tableCell","attr":"colwidth","value":[120,80],"with":{"colspan":2.0},"clean":[120,80],"rule":"keep"},
 {"node":"tableCell","attr":"colwidth","value":[120,80],"with":{"colspan":"2"},"clean":null,"rule":"default"},
 {"node":"tableHeader","attr":"colwidth","value":[1e300,-1e300],"with":{"colspan":2},"clean":[10000,0],"rule":"clamp"},
 {"node":"tableHeader","attr":"colwidth","value":[null,5],"with":{"colspan":2},"clean":null,"rule":"default"},
 {"node":"tableHeader","attr":"colwidth","value":[0],"clean":[0],"rule":"keep"},
 {"node":"tableCell","attr":"colspan","value":3,"with":{"colwidth":[1,2,3]},"clean":3,"rule":"keep"},
 {"node":"image","attr":"width","value":5000,"clean":4000,"rule":"clamp"},
 {"node":"image","attr":"width","value":10,"clean":16,"rule":"clamp"},
 {"node":"image","attr":"width","value":200.5,"clean":null,"rule":"default"},
 {"node":"image","attr":"width","value":"999px;position:fixed","clean":null,"rule":"default"},
 {"node":"image","attr":"naturalWidth","value":0,"clean":1,"rule":"clamp"},
 {"node":"column","attr":"width","value":95,"clean":90,"rule":"clamp"},
 {"node":"column","attr":"width","value":5.5,"clean":10,"rule":"clamp"},
 {"node":"column","attr":"width","value":"calc(100% - 1px);position:absolute","clean":null,"rule":"default"},
 {"node":"column","attr":"width","value":"50%","clean":null,"rule":"default"},
 {"node":"orderedList","attr":"start","value":10000000,"clean":999999,"rule":"clamp"},
 {"node":"orderedList","attr":"start","value":-1,"clean":0,"rule":"clamp"},
 {"node":"toc","attr":"minLevel","value":0,"clean":1,"rule":"clamp"},
 {"node":"childPages","attr":"depth","value":9,"clean":5,"rule":"clamp"},
 {"node":"embed","attr":"height","value":99999,"clean":2000,"rule":"clamp"},
 {"node":"file","attr":"size","value":-5,"clean":0,"rule":"clamp"},
 {"node":"file","attr":"size","value":1e20,"clean":9007199254740991,"rule":"clamp"},
 {"node":"paragraph","attr":"indent","value":12,"clean":8,"rule":"clamp"},
 {"node":"paragraph","attr":"textAlign","value":"left;position:fixed;top:0","clean":null,"rule":"default"},
 {"node":"paragraph","attr":"textAlign","value":"LEFT","clean":null,"rule":"default"},
 {"node":"paragraph","attr":"textAlign","value":7,"clean":null,"rule":"default"},
 {"node":"paragraph","attr":"textAlign","value":"justify","clean":"justify","rule":"keep"},
 {"node":"panel","attr":"kind","value":"info\" onmouseover=\"alert(1)","clean":"info","rule":"default"},
 {"node":"codeBlock","attr":"language","value":"js\" onload=\"alert(1)","clean":null,"rule":"default"},
 {"node":"codeBlock","attr":"language","value":"a b","clean":null,"rule":"default"},
 {"node":"codeBlock","attr":"language","value":"abcdefghijklmnopqrstuvwxyz0123456","clean":null,"rule":"default"},
 {"node":"codeBlock","attr":"language","value":"c++","clean":"c++","rule":"keep"},
 {"node":"tableCell","attr":"background","value":"red;}x{color:red","clean":null,"rule":"default"},
 {"node":"tableCell","attr":"background","value":"red","clean":"red","rule":"keep"},
 {"node":"table","attr":"layout","value":"position:absolute","clean":"default","rule":"default"},
 {"node":"decisionItem","attr":"state","value":"maybe","clean":"decided","rule":"default"},
 {"mark":"highlight","attr":"color","value":"url(javascript:alert(1))","clean":"yellow","rule":"default"},
 {"mark":"textColor","attr":"color","value":"red;position:fixed","clean":"gray","rule":"default"},
 {"mark":"link","attr":"href","value":"javascript:alert(1)","clean":null,"rule":"default"},
 {"node":"mention","attr":"email","value":null,"with":{"id":null},"clean":null,"rule":"default"},
 {"node":"mention","attr":"email","value":"a@x.io","with":{"id":"0190A8F2-7C1D-7A3B-9C2E-0123456789AB"},"clean":"a@x.io","rule":"keep"},
 {"node":"mention","attr":"id","value":"0190A8F2-7C1D-7A3B-9C2E-0123456789AB","with":{"email":null},"clean":"0190a8f2-7c1d-7a3b-9c2e-0123456789ab","rule":"lowercase"},
 {"node":"mention","attr":"id","value":"person-ana","with":{"email":null},"clean":null,"rule":"default"}
]"#;

/// `maxItems` and `lengthEquals` at their edges: `colwidth` at 1000 and 1001 items, each item clamped or one bad.
pub(crate) fn item_rows() -> Vec<Row> {
    let row = |node: &str, value: Vec<Value>, span: u64, clean: Value, rule: &str| Row {
        node: Some(node.into()),
        mark: None,
        attr: "colwidth".into(),
        value: Value::Array(value),
        with: Some(Map::from_iter([("colspan".into(), json!(span))])),
        clean,
        rule: Some(rule.into()),
        note: None,
    };
    let mut bad = vec![json!(10); 1000];
    bad[999] = json!("10");
    vec![
        row(
            "tableCell",
            vec![json!(10_001); 1000],
            1000,
            json!(vec![10_000; 1000]),
            "clamp",
        ),
        row(
            "tableHeader",
            vec![json!(0); 1000],
            1000,
            json!(vec![0; 1000]),
            "keep",
        ),
        row(
            "tableCell",
            vec![json!(5); 1001],
            1001,
            json!(null),
            "default",
        ),
        row(
            "tableHeader",
            vec![json!(5); 999],
            1000,
            json!(null),
            "default",
        ),
        row("tableCell", bad, 1000, json!(null), "default"),
    ]
}

/// Lookup-key names as values (docs-editor's rows): plain data where the attr's rule takes them (the entity kind
/// pattern takes only `constructor`), else the default.
pub(crate) fn lookup_rows() -> Vec<Row> {
    let attrs: [(&str, &str, Option<Value>); 9] = [
        ("codeBlock", "language", None),
        ("panel", "emoji", None),
        ("status", "tone", Some(json!("neutral"))),
        ("embed", "provider", Some(json!(null))),
        ("panel", "kind", Some(json!("info"))),
        ("image", "align", Some(json!("center"))),
        ("orderedList", "type", Some(json!(null))),
        ("mention", "label", None),
        ("entityLink", "kind", None),
    ];
    let keys = ["__proto__", "constructor", "toString", "hasOwnProperty"];
    let mut rows = Vec::new();
    for key in keys {
        for (node, attr, reset) in &attrs {
            let keep = reset.is_none() && (*node != "entityLink" || key == "constructor");
            let clean = if keep {
                json!(key)
            } else {
                reset.clone().unwrap_or(Value::Null)
            };
            let rule = Some(if keep { "keep" } else { "default" }.to_string());
            let (node, attr) = (Some(node.to_string()), attr.to_string());
            rows.push(Row {
                node,
                mark: None,
                attr,
                value: json!(key),
                with: None,
                clean,
                rule,
                note: None,
            });
        }
    }
    rows
}
