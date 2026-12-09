use std::collections::BTreeMap;

use serde_json::{Map, Value};

use super::model::{Layout, LayoutNode, LayoutOp, LayoutWarning, Placement, SetValues};
use crate::plugins::model::{PluginInput, PluginStatus};

/// One overlay's ops in resolution order. A person overlay cannot show what a locked overlay hid.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Layer {
    pub(crate) overlay: String,
    pub(crate) ops: Vec<LayoutOp>,
    pub(crate) person: bool,
    pub(crate) locked: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Root {
    Global,
    Space,
    Page,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Segment {
    kind: String,
    id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Address {
    root: Root,
    path: Vec<Segment>,
}

/// `^[a-z0-9][a-z0-9._:/~-]{0,127}$`: a node id.
pub(crate) fn is_node_id(id: &str) -> bool {
    let mut chars = id.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && id.len() <= 128
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "._:/~-".contains(c))
}

fn is_kind(kind: &str) -> bool {
    let mut chars = kind.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && kind.len() <= 32
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// `%XX` escapes decoded; `None` when malformed or not UTF-8.
fn percent_decode(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.bytes();
    while let Some(byte) = rest.next() {
        if byte == b'%' {
            let high = char::from(rest.next()?).to_digit(16)?;
            let low = char::from(rest.next()?).to_digit(16)?;
            bytes.push(u8::try_from(high * 16 + low).ok()?);
        } else {
            bytes.push(byte);
        }
    }
    String::from_utf8(bytes).ok()
}

fn parse_segment(raw: &str) -> Option<Segment> {
    let (kind, id) = raw.split_once(':')?;
    let id = percent_decode(id)?;
    (is_kind(kind) && is_node_id(&id)).then(|| Segment {
        kind: kind.to_owned(),
        id,
    })
}

/// `global/nav:home`, `space:ops/nav:tasks`, `page:tasks/section:list`, or a bare `global`, `space`, `page`.
fn parse_address(text: &str) -> Option<Address> {
    let mut parts = text.split('/');
    let head = parts.next().unwrap_or_default();
    let rest: Vec<&str> = parts.collect();
    let mut address = match head {
        "global" => Address {
            root: Root::Global,
            path: Vec::new(),
        },
        "space" | "page" if !rest.is_empty() => return None,
        "space" => Address {
            root: Root::Space,
            path: Vec::new(),
        },
        "page" => Address {
            root: Root::Page,
            path: Vec::new(),
        },
        _ => {
            let segment = parse_segment(head)?;
            let root = match segment.kind.as_str() {
                "space" => Root::Space,
                "page" => Root::Page,
                _ => return None,
            };
            Address {
                root,
                path: vec![segment],
            }
        }
    };
    for raw in rest {
        address.path.push(parse_segment(raw)?);
    }
    Some(address)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Level {
    Nav,
    Space,
    Page,
    Section,
}

impl Level {
    fn below(self) -> Option<Self> {
        match self {
            Self::Space => Some(Self::Nav),
            Self::Page | Self::Section => Some(Self::Section),
            Self::Nav => None,
        }
    }

    fn kind_of(self, node: &LayoutNode) -> &str {
        match self {
            Self::Nav => "nav",
            Self::Space => "space",
            Self::Page => "page",
            Self::Section => node.kind.as_deref().unwrap_or("section"),
        }
    }
}

fn kids_mut(node: &mut LayoutNode, level: Level) -> Option<&mut Vec<LayoutNode>> {
    match level {
        Level::Space => Some(&mut node.nav),
        Level::Page => Some(&mut node.sections),
        Level::Section => Some(&mut node.children),
        Level::Nav => None,
    }
}

/// Where a list sits: under the global nav, the spaces, or a page's sections, then down `path`.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Base {
    Global,
    Spaces,
    Page(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct List {
    base: Base,
    path: Vec<usize>,
    level: Level,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Holder {
    List(List),
    Pages,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Spot {
    Item(List, usize),
    Page(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Miss {
    Missing,
    Kind,
}

impl Miss {
    fn code(self, missing: &'static str) -> &'static str {
        match self {
            Self::Missing => missing,
            Self::Kind => "kind_mismatch",
        }
    }
}

#[derive(Debug, Default)]
struct Tree {
    global: Vec<LayoutNode>,
    spaces: Vec<LayoutNode>,
    pages: BTreeMap<String, LayoutNode>,
}

impl Tree {
    fn list_mut(&mut self, list: &List) -> Option<&mut Vec<LayoutNode>> {
        let (mut nodes, mut level) = match &list.base {
            Base::Global => (&mut self.global, Level::Nav),
            Base::Spaces => (&mut self.spaces, Level::Space),
            Base::Page(id) => (&mut self.pages.get_mut(id)?.sections, Level::Section),
        };
        for &i in &list.path {
            nodes = kids_mut(nodes.get_mut(i)?, level)?;
            level = level.below()?;
        }
        Some(nodes)
    }

    fn node_mut(&mut self, spot: &Spot) -> Option<&mut LayoutNode> {
        match spot {
            Spot::Page(id) => self.pages.get_mut(id),
            Spot::Item(list, index) => self.list_mut(list)?.get_mut(*index),
        }
    }

    fn locate(&mut self, holder: &Holder, segment: &Segment) -> Result<Spot, Miss> {
        let List { base, path, level } = match holder {
            Holder::Pages => {
                self.pages.get(&segment.id).ok_or(Miss::Missing)?;
                return if segment.kind == "page" {
                    Ok(Spot::Page(segment.id.clone()))
                } else {
                    Err(Miss::Kind)
                };
            }
            Holder::List(list) => list,
        };
        let list = List {
            base: base.clone(),
            path: path.clone(),
            level: *level,
        };
        let nodes = self.list_mut(&list).ok_or(Miss::Missing)?;
        let index = nodes
            .iter()
            .position(|n| n.id == segment.id)
            .ok_or(Miss::Missing)?;
        let node = nodes.get(index).ok_or(Miss::Missing)?;
        if level.kind_of(node) == segment.kind {
            Ok(Spot::Item(list, index))
        } else {
            Err(Miss::Kind)
        }
    }

    fn find(&mut self, address: &Address) -> Result<Spot, Miss> {
        let (first, rest) = address.path.split_first().ok_or(Miss::Missing)?;
        let mut spot = self.locate(&root(address.root), first)?;
        for segment in rest {
            spot = self.locate(&inner(&spot)?, segment)?;
        }
        Ok(spot)
    }

    fn holder_at(&mut self, text: &str) -> Result<Holder, &'static str> {
        let address = parse_address(text).ok_or("invalid_op")?;
        if address.path.is_empty() {
            return Ok(root(address.root));
        }
        let spot = self
            .find(&address)
            .map_err(|miss| miss.code("parent_missing"))?;
        inner(&spot).map_err(|miss| miss.code("parent_missing"))
    }

    fn node_at(&mut self, text: &str) -> Result<Spot, &'static str> {
        let address = parse_address(text)
            .filter(|a| !a.path.is_empty())
            .ok_or("invalid_op")?;
        self.find(&address)
            .map_err(|miss| miss.code("target_missing"))
    }

    /// Whether the node at `text`, or a node above it, is hidden by a locked overlay.
    fn locked_above(&mut self, text: &str) -> bool {
        let Some(address) = parse_address(text) else {
            return false;
        };
        (1..=address.path.len()).rev().any(|k| {
            let prefix = Address {
                root: address.root,
                path: address.path.iter().take(k).cloned().collect(),
            };
            self.find(&prefix)
                .ok()
                .and_then(|spot| self.node_mut(&spot).map(|n| n.hidden && n.mark.locked_hide))
                .unwrap_or(false)
        })
    }
}

fn root(root: Root) -> Holder {
    match root {
        Root::Global => Holder::List(List {
            base: Base::Global,
            path: Vec::new(),
            level: Level::Nav,
        }),
        Root::Space => Holder::List(List {
            base: Base::Spaces,
            path: Vec::new(),
            level: Level::Space,
        }),
        Root::Page => Holder::Pages,
    }
}

/// The list of children of the node at `spot`.
fn inner(spot: &Spot) -> Result<Holder, Miss> {
    match spot {
        Spot::Page(id) => Ok(Holder::List(List {
            base: Base::Page(id.clone()),
            path: Vec::new(),
            level: Level::Section,
        })),
        Spot::Item(list, index) => {
            let level = list.level.below().ok_or(Miss::Kind)?;
            let mut path = list.path.clone();
            path.push(*index);
            Ok(Holder::List(List {
                base: list.base.clone(),
                path,
                level,
            }))
        }
    }
}

/// Puts `node` into `list` at `place`; `true` when its anchor was missing and it went last.
fn put(list: &mut Vec<LayoutNode>, node: LayoutNode, place: &Placement) -> bool {
    let at = |id: &str| list.iter().position(|n| n.id == id);
    let (index, missing) = match (&place.before, &place.after, place.index) {
        (Some(before), _, _) => at(before).map_or((list.len(), true), |i| (i, false)),
        (None, Some(after), _) => at(after).map_or((list.len(), true), |i| (i + 1, false)),
        (None, None, Some(index)) => {
            let count = i64::try_from(list.len()).unwrap_or(i64::MAX);
            (
                usize::try_from(index.clamp(0, count)).unwrap_or(list.len()),
                false,
            )
        }
        (None, None, None) => (list.len(), false),
    };
    list.insert(index, node);
    missing
}

fn placed(place: &Placement) -> bool {
    place.before.is_some() || place.after.is_some() || place.index.is_some()
}

fn merge(into: &mut Map<String, Value>, patch: &Map<String, Value>) {
    for (key, value) in patch {
        match (value, into.get_mut(key)) {
            (Value::Null, _) => {
                into.remove(key);
            }
            (Value::Object(patch), Some(Value::Object(stored))) => merge(stored, patch),
            (value, _) => {
                into.insert(key.clone(), value.clone());
            }
        }
    }
}

fn apply_set(node: &mut LayoutNode, values: &SetValues) {
    let fields = [
        (&mut node.title, &values.title),
        (&mut node.label, &values.label),
        (&mut node.icon, &values.icon),
        (&mut node.description, &values.description),
    ];
    for (field, value) in fields {
        if value.is_some() {
            field.clone_from(value);
        }
    }
    if values.params.is_some() {
        node.params.clone_from(&values.params);
    }
    if let Some(props) = &values.props {
        merge(&mut node.props, props);
    }
}

fn adopt(node: &mut LayoutNode, level: Level) {
    node.mark.added = true;
    let below = level.below();
    if let (Some(kids), Some(below)) = (kids_mut(node, level), below) {
        for kid in kids {
            adopt(kid, below);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Visibility {
    Hidden,
    Shown,
}

struct Resolver {
    tree: Tree,
    person: bool,
    locked: bool,
}

type Applied = Result<(), &'static str>;

impl Resolver {
    fn apply(&mut self, op: &LayoutOp) -> Applied {
        match op {
            LayoutOp::Hide { target } => self.set_hidden(target, Visibility::Hidden),
            LayoutOp::Show { target } => self.set_hidden(target, Visibility::Shown),
            LayoutOp::Set { target, values } => {
                let spot = self.tree.node_at(target)?;
                let node = self.tree.node_mut(&spot).ok_or("target_missing")?;
                apply_set(node, values);
                Ok(())
            }
            LayoutOp::Move {
                target,
                parent,
                place,
            } => self.apply_move(target, parent.as_deref(), place),
            LayoutOp::Add {
                parent,
                node,
                place,
            } => self.apply_add(parent, node, place),
            LayoutOp::Remove { target } => self.apply_remove(target),
        }
    }

    fn set_hidden(&mut self, target: &str, visibility: Visibility) -> Applied {
        let spot = self.tree.node_at(target)?;
        if self.person && visibility == Visibility::Shown && self.tree.locked_above(target) {
            return Err("locked");
        }
        let (person, locked) = (self.person, self.locked);
        let node = self.tree.node_mut(&spot).ok_or("target_missing")?;
        node.hidden = visibility == Visibility::Hidden;
        if visibility == Visibility::Shown {
            node.mark.locked_hide = false;
        } else if !person && locked {
            node.mark.locked_hide = true;
        }
        Ok(())
    }

    fn apply_add(&mut self, parent: &str, node: &LayoutNode, place: &Placement) -> Applied {
        if !is_node_id(&node.id) {
            return Err("invalid_op");
        }
        let list = match self.tree.holder_at(parent)? {
            Holder::Pages => {
                if let Some(existing) = self.tree.pages.get_mut(&node.id) {
                    apply_set(existing, &SetValues::from(node));
                } else {
                    let mut page = node.clone();
                    adopt(&mut page, Level::Page);
                    self.tree.pages.insert(page.id.clone(), page);
                }
                return Ok(());
            }
            Holder::List(list) => list,
        };
        let level = list.level;
        let nodes = self.tree.list_mut(&list).ok_or("parent_missing")?;
        if let Some(at) = nodes.iter().position(|n| n.id == node.id) {
            if let Some(existing) = nodes.get_mut(at) {
                apply_set(existing, &SetValues::from(node));
            }
            if !placed(place) {
                return Ok(());
            }
            let existing = nodes.remove(at);
            return if put(nodes, existing, place) {
                Err("anchor_missing")
            } else {
                Ok(())
            };
        }
        let mut new = node.clone();
        if level == Level::Section && new.kind.is_none() {
            new.kind = Some("section".into());
        }
        adopt(&mut new, level);
        if put(nodes, new, place) {
            Err("anchor_missing")
        } else {
            Ok(())
        }
    }

    fn apply_move(&mut self, target: &str, parent: Option<&str>, place: &Placement) -> Applied {
        let Spot::Item(from, index) = self.tree.node_at(target)? else {
            return Err("kind_mismatch");
        };
        let to = match parent {
            None => from.clone(),
            Some(parent) => match self.tree.holder_at(parent)? {
                Holder::List(list) if list.level == from.level => list,
                Holder::List(_) | Holder::Pages => return Err("kind_mismatch"),
            },
        };
        let mut inside = from.path.clone();
        inside.push(index);
        if to.base == from.base && to.path.starts_with(&inside) {
            return Err("invalid_op");
        }
        let id = self
            .tree
            .node_mut(&Spot::Item(from.clone(), index))
            .map(|n| n.id.clone())
            .ok_or("target_missing")?;
        if to != from
            && self
                .tree
                .list_mut(&to)
                .is_some_and(|nodes| nodes.iter().any(|n| n.id == id))
        {
            return Err("id_conflict");
        }
        let node = self
            .tree
            .list_mut(&from)
            .ok_or("target_missing")?
            .remove(index);
        // Removing the node moved its later siblings up, so the destination is found again by its address.
        let to = match parent {
            Some(parent) => match self.tree.holder_at(parent) {
                Ok(Holder::List(list)) => list,
                Ok(Holder::Pages) | Err(_) => from,
            },
            None => from,
        };
        let nodes = self.tree.list_mut(&to).ok_or("parent_missing")?;
        if put(nodes, node, place) {
            Err("anchor_missing")
        } else {
            Ok(())
        }
    }

    fn apply_remove(&mut self, target: &str) -> Applied {
        let spot = self.tree.node_at(target)?;
        let added = self
            .tree
            .node_mut(&spot)
            .ok_or("target_missing")?
            .mark
            .added;
        if !added {
            return self.set_hidden(target, Visibility::Hidden);
        }
        match spot {
            Spot::Page(id) => {
                self.tree.pages.remove(&id);
            }
            Spot::Item(list, index) => {
                self.tree
                    .list_mut(&list)
                    .ok_or("target_missing")?
                    .remove(index);
            }
        }
        Ok(())
    }
}

/// The id of a plugin's page: `plugin:<plugin-id>/<page>`.
pub(crate) fn plugin_page(plugin: &str, page: &str) -> String {
    format!("plugin:{plugin}/{page}")
}

/// An id as an address segment: `:` and `/` escaped.
fn segment(kind: &str, id: &str) -> String {
    format!("{kind}:{}", id.replace(':', "%3A").replace('/', "%2F"))
}

fn at(index: Option<i64>) -> Placement {
    Placement {
        index,
        ..Placement::default()
    }
}

/// A plugin's contributions as a layer after every overlay; none when the person dismissed it.
pub(crate) fn plugin_layer(plugin: &PluginInput) -> Option<Layer> {
    if plugin.status == PluginStatus::Dismissed {
        return None;
    }
    let id = &plugin.id;
    let c = &plugin.contributes;
    let spaces = c.spaces.iter().map(|s| LayoutOp::Add {
        parent: "space".into(),
        node: Box::new(LayoutNode {
            id: s.id.clone(),
            title: Some(s.name.clone()),
            icon: s.icon.clone(),
            home: Some(plugin_page(id, &s.home)),
            plugin: Some(id.clone()),
            ..LayoutNode::default()
        }),
        place: at(s.index),
    });
    let pages = c.pages.iter().map(|p| LayoutOp::Add {
        parent: "page".into(),
        node: Box::new(LayoutNode {
            id: plugin_page(id, &p.id),
            title: Some(p.title.clone()),
            icon: p.icon.clone(),
            source: Some("plugin".into()),
            plugin: Some(id.clone()),
            component: Some(plugin_page(id, p.component.trim_start_matches("./"))),
            ..LayoutNode::default()
        }),
        place: Placement::default(),
    });
    let nav = c.nav.iter().map(|n| LayoutOp::Add {
        parent: segment("space", &n.space),
        node: Box::new(LayoutNode {
            id: format!("{id}.{}", n.page),
            label: Some(n.label.clone().unwrap_or_else(|| n.page.clone())),
            icon: n.icon.clone(),
            page: Some(plugin_page(id, &n.page)),
            ..LayoutNode::default()
        }),
        place: at(n.index),
    });
    Some(Layer {
        overlay: format!("plugin:{id}"),
        ops: spaces.chain(pages).chain(nav).collect(),
        person: false,
        locked: false,
    })
}

fn mark_locked(nodes: &mut [LayoutNode], level: Level) {
    for node in nodes {
        if node.hidden && node.mark.locked_hide {
            node.locked = true;
        }
        if let (Some(below), Some(kids)) = (level.below(), kids_mut(node, level)) {
            mark_locked(kids, below);
        }
    }
}

/// Applies every layer's ops to a copy of `base`, in order. Ops that cannot apply become warnings.
pub(crate) fn resolve(base: &Layout, layers: &[Layer]) -> Layout {
    let mut resolver = Resolver {
        tree: Tree {
            global: base.global.clone(),
            spaces: base.spaces.clone(),
            pages: base.pages.clone(),
        },
        person: false,
        locked: false,
    };
    let mut warnings = base.warnings.clone();
    for layer in layers {
        resolver.person = layer.person;
        resolver.locked = layer.locked && !layer.person;
        for (i, op) in layer.ops.iter().enumerate() {
            if let Err(code) = resolver.apply(op) {
                warnings.push(LayoutWarning {
                    overlay: layer.overlay.clone(),
                    op: i,
                    code: code.to_owned(),
                    target: op.address().to_owned(),
                });
            }
        }
    }
    let mut tree = resolver.tree;
    mark_locked(&mut tree.spaces, Level::Space);
    mark_locked(&mut tree.global, Level::Nav);
    for page in tree.pages.values_mut() {
        if page.hidden && page.mark.locked_hide {
            page.locked = true;
        }
        mark_locked(&mut page.sections, Level::Section);
    }
    Layout {
        global: tree.global,
        spaces: tree.spaces,
        pages: tree.pages,
        warnings,
        ..base.clone()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{Layer, parse_address, plugin_layer, resolve};
    use crate::layout::model::{Layout, LayoutOp};
    use crate::plugins::model::PluginInput;

    fn base() -> Layout {
        serde_json::from_value(json!({
            "schema": "omegastar-layout/1", "revision": "1", "base": "stored-1",
            "global": [{"id": "home", "page": "home"}],
            "spaces": [
                {"id": "ops", "title": "Ops", "nav": [{"id": "tasks", "page": "tasks"}, {"id": "board", "page": "board"}]},
                {"id": "sales", "title": "Sales", "nav": [{"id": "leads", "page": "leads"}]}
            ],
            "pages": {
                "tasks": {"id": "tasks", "title": "Tasks", "sections": [
                    {"id": "list", "kind": "section", "component": "os.table", "props": {"api": "parts", "view": {"dense": true}}},
                    {"id": "side", "kind": "column", "children": [{"id": "note", "kind": "section"}]}
                ]},
                "board": {"id": "board", "title": "Board"},
                "home": {"id": "home", "title": "Home"},
                "leads": {"id": "leads", "title": "Leads"}
            },
            "warnings": [{"overlay": "base", "op": 0, "code": "kept", "target": "x"}]
        }))
        .unwrap()
    }

    fn layer(name: &str, ops: Value) -> Layer {
        Layer {
            overlay: name.into(),
            ops: serde_json::from_value(ops).unwrap(),
            person: false,
            locked: false,
        }
    }

    fn person(ops: Value) -> Layer {
        Layer {
            person: true,
            ..layer("me", ops)
        }
    }

    fn locked(name: &str, ops: Value) -> Layer {
        Layer {
            locked: true,
            ..layer(name, ops)
        }
    }

    fn run(layers: &[Layer]) -> Value {
        serde_json::to_value(resolve(&base(), layers)).unwrap()
    }

    fn ids(list: &Value) -> Vec<&str> {
        list.as_array()
            .unwrap()
            .iter()
            .map(|n| n["id"].as_str().unwrap())
            .collect()
    }

    /// The warnings an overlay's ops produced, as `(op, code)`.
    fn warned(out: &Value) -> Vec<(u64, &str)> {
        let all = out["warnings"].as_array().unwrap().iter().skip(1);
        all.map(|w| (w["op"].as_u64().unwrap(), w["code"].as_str().unwrap()))
            .collect()
    }

    #[test]
    fn addresses_name_roots_and_escaped_segments() {
        let ok = [
            ("global", 0),
            ("space", 0),
            ("page", 0),
            ("global/nav:home", 1),
            ("space:ops/nav:tasks", 2),
            ("page:plugin%3Aacme.board%2Fmain/section:list", 2),
        ];
        for (text, depth) in ok {
            assert_eq!(
                parse_address(text).map(|a| a.path.len()),
                Some(depth),
                "{text}"
            );
        }
        let kinds = ["tab_1", "a-b", "z9", &"k".repeat(32)].map(|k| format!("page:tasks/{k}:x"));
        for text in kinds {
            assert_eq!(
                parse_address(&text).map(|a| a.path[1].kind.clone()),
                text.split(['/', ':']).nth(2).map(str::to_owned)
            );
        }
        let bad_kinds =
            ["1a", "aB", "a.b", "_a", &"k".repeat(33)].map(|k| format!("page:tasks/{k}:x"));
        for text in bad_kinds {
            assert_eq!(parse_address(&text), None, "{text}");
        }
        let escaped = parse_address("page:plugin%3aacme.board%2Fmain").unwrap();
        assert_eq!(escaped.path[0].id, "plugin:acme.board/main");
        let bad = [
            "",
            "space/nav:x",
            "page/x",
            "nav:x",
            "space:Ops",
            "space:",
            ":x",
            "space:a%2",
            "space:a%zz",
            "Space:a",
            "space:a/nav:",
        ];
        for text in bad {
            assert_eq!(parse_address(text), None, "{text}");
        }
    }

    #[test]
    fn hide_show_and_set_change_nodes_in_place() {
        let out = run(&[layer(
            "org",
            json!([
                {"op": "hide", "target": "space:sales"},
                {"op": "hide", "target": "space:ops/nav:board"},
                {"op": "show", "target": "space:ops/nav:board"},
                {"op": "set", "target": "page:tasks", "values": {"title": "To do", "icon": "check"}},
                {"op": "set", "target": "page:tasks/section:list", "values": {"props": {"api": null, "view": {"wide": 1}, "rows": 5}, "params": {"q": "x"}}},
                {"op": "hide", "target": "page:tasks/column:side/section:note"}
            ]),
        )]);
        assert_eq!(
            (
                &out["spaces"][1]["hidden"],
                &out["spaces"][0]["nav"][1].get("hidden")
            ),
            (&json!(true), &None)
        );
        assert_eq!(
            (
                &out["pages"]["tasks"]["title"],
                &out["pages"]["tasks"]["icon"]
            ),
            (&json!("To do"), &json!("check"))
        );
        let list = &out["pages"]["tasks"]["sections"][0];
        assert_eq!(
            list["props"],
            json!({"view": {"dense": true, "wide": 1}, "rows": 5})
        );
        assert_eq!(list["params"], json!({"q": "x"}));
        assert_eq!(
            out["pages"]["tasks"]["sections"][1]["children"][0]["hidden"],
            json!(true)
        );
        assert_eq!(warned(&out), []);
        assert_eq!(out["warnings"][0]["code"], json!("kept"));
        assert_eq!(
            serde_json::to_value(base()).unwrap()["spaces"][1].get("hidden"),
            None
        );
    }

    #[test]
    fn add_places_new_nodes_and_updates_existing_ones() {
        let out = run(&[layer(
            "org",
            json!([
                {"op": "add", "parent": "space:ops", "node": {"id": "first", "page": "home"}, "index": -3},
                {"op": "add", "parent": "space:ops", "node": {"id": "mid", "page": "home"}, "after": "tasks"},
                {"op": "add", "parent": "space:ops", "node": {"id": "pre", "page": "home"}, "before": "board"},
                {"op": "add", "parent": "space:ops", "node": {"id": "last", "page": "home"}, "index": 99},
                {"op": "add", "parent": "space:ops", "node": {"id": "lost", "page": "home"}, "before": "nope"},
                {"op": "add", "parent": "space:ops", "node": {"id": "tasks", "label": "Todo", "props": {"badge": 2}}},
                {"op": "add", "parent": "space:ops", "node": {"id": "board"}, "index": 0},
                {"op": "add", "parent": "page", "node": {"id": "new", "title": "New", "sections": [{"id": "s"}]}},
                {"op": "add", "parent": "page", "node": {"id": "home", "title": "Start"}},
                {"op": "add", "parent": "page:tasks", "node": {"id": "chart"}},
                {"op": "add", "parent": "space", "node": {"id": "hr", "title": "HR"}, "index": 1},
                {"op": "add", "parent": "global", "node": {"id": "help", "page": "home"}}
            ]),
        )]);
        let ops = &out["spaces"][0]["nav"];
        assert_eq!(
            ids(ops),
            ["board", "first", "tasks", "mid", "pre", "last", "lost"]
        );
        assert_eq!(
            (&ops[2]["label"], &ops[2]["props"]),
            (&json!("Todo"), &json!({"badge": 2}))
        );
        assert_eq!(warned(&out), [(4, "anchor_missing")]);
        assert_eq!(out["pages"]["new"]["sections"][0]["id"], json!("s"));
        assert_eq!(out["pages"]["home"]["title"], json!("Start"));
        assert_eq!(
            out["pages"]["tasks"]["sections"][2],
            json!({"id": "chart", "kind": "section"})
        );
        assert_eq!(
            (ids(&out["spaces"]), ids(&out["global"])),
            (vec!["ops", "hr", "sales"], vec!["home", "help"])
        );
    }

    #[test]
    fn re_adding_a_node_moves_it_only_when_placed() {
        let cases = [
            (
                json!({"node": {"id": "board"}, "before": "tasks"}),
                ["board", "tasks"],
            ),
            (
                json!({"node": {"id": "tasks"}, "after": "board"}),
                ["board", "tasks"],
            ),
            (
                json!({"node": {"id": "board"}, "index": 0}),
                ["board", "tasks"],
            ),
            (json!({"node": {"id": "board"}}), ["tasks", "board"]),
        ];
        for (mut op, want) in cases {
            op["op"] = json!("add");
            op["parent"] = json!("space:ops");
            let out = run(&[layer("org", json!([op]))]);
            assert_eq!(ids(&out["spaces"][0]["nav"]), want, "{op}");
        }
    }

    #[test]
    fn move_reorders_and_reparents_within_a_level() {
        let out = run(&[layer(
            "org",
            json!([
                {"op": "move", "target": "space:ops/nav:board", "index": 0},
                {"op": "move", "target": "space:ops/nav:tasks", "parent": "space:sales", "after": "leads"},
                {"op": "move", "target": "space:sales", "before": "ops"},
                {"op": "move", "target": "page:tasks/section:list", "parent": "page:tasks/column:side", "index": 0},
                {"op": "move", "target": "space:ops/nav:board", "parent": "page:tasks"},
                {"op": "move", "target": "page:board"},
                {"op": "move", "target": "page:tasks/column:side", "parent": "page:tasks/column:side"},
                {"op": "move", "target": "space:sales/nav:leads", "parent": "space:ops"},
                {"op": "move", "target": "space:ops/nav:board", "parent": "space:sales"},
                {"op": "move", "target": "space:sales/nav:board", "after": "nope"}
            ]),
        )]);
        assert_eq!(ids(&out["spaces"]), ["sales", "ops"]);
        assert_eq!(ids(&out["spaces"][0]["nav"]), ["tasks", "board"]);
        assert_eq!(ids(&out["spaces"][1]["nav"]), ["leads"]);
        assert_eq!(
            ids(&out["pages"]["tasks"]["sections"][0]["children"]),
            ["list", "note"]
        );
        let codes = [
            (4, "kind_mismatch"),
            (5, "kind_mismatch"),
            (6, "invalid_op"),
            (9, "anchor_missing"),
        ];
        assert_eq!(warned(&out), codes);
    }

    #[test]
    fn moves_keep_their_place_when_an_earlier_sibling_leaves() {
        let mut layout = base();
        layout.spaces[0].nav[1].nav.clear();
        let ops = json!([
            {"op": "add", "parent": "page:tasks", "node": {"id": "a", "children": [{"id": "x"}]}, "index": 0},
            {"op": "move", "target": "page:tasks/section:a", "parent": "page:tasks/column:side", "index": 0},
            {"op": "move", "target": "page:tasks/column:side/section:a/section:x", "parent": "page:tasks/column:side"},
            {"op": "add", "parent": "space:ops", "node": {"id": "clash", "page": "home"}},
            {"op": "add", "parent": "space:sales", "node": {"id": "clash", "page": "home"}},
            {"op": "move", "target": "space:ops/nav:clash", "parent": "space:sales"}
        ]);
        let out = serde_json::to_value(resolve(&layout, &[layer("org", ops)])).unwrap();
        let side = &out["pages"]["tasks"]["sections"][1];
        assert_eq!(ids(&out["pages"]["tasks"]["sections"]), ["list", "side"]);
        assert_eq!(ids(&side["children"]), ["a", "note", "x"]);
        assert_eq!(warned(&out), [(5, "id_conflict")]);
    }

    #[test]
    fn remove_deletes_added_nodes_and_hides_the_rest() {
        let out = run(&[layer(
            "org",
            json!([
                {"op": "add", "parent": "space:ops", "node": {"id": "extra", "page": "home"}},
                {"op": "add", "parent": "page", "node": {"id": "scratch", "sections": [{"id": "s"}]}},
                {"op": "remove", "target": "space:ops/nav:extra"},
                {"op": "remove", "target": "page:scratch/section:s"},
                {"op": "remove", "target": "page:scratch"},
                {"op": "remove", "target": "space:ops/nav:tasks"},
                {"op": "remove", "target": "page:board"},
                {"op": "remove", "target": "space:ops/nav:extra"}
            ]),
        )]);
        assert_eq!(ids(&out["spaces"][0]["nav"]), ["tasks", "board"]);
        assert_eq!(out["spaces"][0]["nav"][0]["hidden"], json!(true));
        assert_eq!(out["pages"]["board"]["hidden"], json!(true));
        assert!(out["pages"].get("scratch").is_none());
        assert_eq!(warned(&out), [(7, "target_missing")]);
    }

    #[test]
    fn bad_ops_become_warnings_and_the_rest_still_apply() {
        let out = run(&[layer(
            "org",
            json!([
                {"op": "hide", "target": "space:nope"},
                {"op": "hide", "target": "space:ops/section:tasks"},
                {"op": "hide", "target": "not an address"},
                {"op": "hide", "target": "space"},
                {"op": "add", "parent": "space:nope", "node": {"id": "x"}},
                {"op": "add", "parent": "space:ops/nav:tasks", "node": {"id": "x"}},
                {"op": "add", "parent": "space:ops", "node": {"id": "Bad Id"}},
                {"op": "add", "parent": "space:ops/page:x", "node": {"id": "x"}},
                {"op": "set", "target": "page:nope", "values": {"title": "x"}},
                {"op": "hide", "target": "global/nav:home"}
            ]),
        )]);
        let codes = [
            (0, "target_missing"),
            (1, "kind_mismatch"),
            (2, "invalid_op"),
            (3, "invalid_op"),
            (4, "parent_missing"),
            (5, "kind_mismatch"),
            (6, "invalid_op"),
            (7, "parent_missing"),
            (8, "target_missing"),
        ];
        assert_eq!(warned(&out), codes);
        assert_eq!(
            out["warnings"][5],
            json!({"overlay": "org", "op": 4, "code": "parent_missing", "target": "space:nope"})
        );
        assert_eq!(out["global"][0]["hidden"], json!(true));
    }

    #[test]
    fn locked_hides_stick_against_a_persons_overlay() {
        let out = run(&[
            locked(
                "policy",
                json!([
                    {"op": "hide", "target": "space:sales"},
                    {"op": "hide", "target": "page:board"},
                    {"op": "hide", "target": "page:tasks/column:side"}
                ]),
            ),
            layer(
                "team",
                json!([{"op": "hide", "target": "space:ops/nav:board"}, {"op": "hide", "target": "page:tasks"}]),
            ),
            person(json!([
                {"op": "show", "target": "space:sales"},
                {"op": "show", "target": "space:sales/nav:leads"},
                {"op": "show", "target": "page:board"},
                {"op": "show", "target": "page:tasks/column:side/section:note"},
                {"op": "show", "target": "space:ops/nav:board"},
                {"op": "hide", "target": "space:ops/nav:tasks"},
                {"op": "remove", "target": "space:ops"}
            ])),
        ]);
        assert_eq!(
            warned(&out),
            [(0, "locked"), (1, "locked"), (2, "locked"), (3, "locked")]
        );
        let sales = &out["spaces"][1];
        assert_eq!(
            (&sales["hidden"], &sales["locked"]),
            (&json!(true), &json!(true))
        );
        assert_eq!(out["pages"]["board"]["locked"], json!(true));
        let tasks = &out["pages"]["tasks"];
        assert_eq!(
            (&tasks["hidden"], tasks.get("locked")),
            (&json!(true), None)
        );
        assert_eq!(out["pages"]["tasks"]["sections"][1]["locked"], json!(true));
        let ops = &out["spaces"][0];
        assert_eq!((&ops["hidden"], ops.get("locked")), (&json!(true), None));
        assert_eq!(
            (ops["nav"][0]["hidden"].clone(), ops["nav"][1].get("hidden")),
            (json!(true), None)
        );
        let after = run(&[
            locked("policy", json!([{"op": "hide", "target": "space:sales"}])),
            layer("org", json!([{"op": "show", "target": "space:sales"}])),
            person(
                json!([{"op": "hide", "target": "space:sales"}, {"op": "show", "target": "space:sales"}]),
            ),
        ]);
        assert_eq!(
            (after["spaces"][1].get("hidden"), warned(&after)),
            (None, vec![])
        );
        let person_lock = run(&[Layer {
            locked: true,
            ..person(json!([{"op": "hide", "target": "space:sales"}]))
        }]);
        assert_eq!(person_lock["spaces"][1].get("locked"), None);
    }

    fn plugin(status: &str) -> PluginInput {
        serde_json::from_value(json!({
            "id": "acme.board", "version": "1.0.0", "digest": "d", "status": status, "settings": {},
            "remote": {"name": "acme_board", "entry": "/plugins/acme.board/remoteEntry.js"},
            "exposes": {"./Board": {"kind": "page"}},
            "contributes": {
                "spaces": [{"id": "acme", "name": "Acme", "icon": "box", "home": "main", "index": 0}],
                "pages": [{"id": "main", "title": "Board", "icon": "grid", "component": "./Board"}],
                "nav": [{"space": "acme", "page": "main"}, {"space": "ops", "page": "main", "label": "Acme", "icon": "star", "index": 0}]
            }
        }))
        .unwrap()
    }

    #[test]
    fn plugin_contributions_add_spaces_pages_and_nav() {
        let layer = plugin_layer(&plugin("installed")).unwrap();
        assert_eq!(
            (layer.overlay.as_str(), layer.person, layer.locked),
            ("plugin:acme.board", false, false)
        );
        let out = run(&[layer]);
        assert_eq!(warned(&out), []);
        let space = &out["spaces"][0];
        let want = json!({"id": "acme", "title": "Acme", "icon": "box", "home": "plugin:acme.board/main", "plugin": "acme.board",
            "nav": [{"id": "acme.board.main", "label": "main", "page": "plugin:acme.board/main"}]});
        assert_eq!(space, &want);
        let page = json!({"id": "plugin:acme.board/main", "title": "Board", "icon": "grid", "component": "plugin:acme.board/Board",
            "source": "plugin", "plugin": "acme.board"});
        assert_eq!(out["pages"]["plugin:acme.board/main"], page);
        let entry = &out["spaces"][1]["nav"][0];
        assert_eq!(
            (&entry["label"], &entry["icon"]),
            (&json!("Acme"), &json!("star"))
        );
        assert!(plugin_layer(&plugin("dismissed")).is_none());
        let ops: Vec<LayoutOp> = plugin_layer(&plugin("update")).unwrap().ops;
        assert_eq!(ops.len(), 4);
    }
}
