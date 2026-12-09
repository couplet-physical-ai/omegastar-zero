use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;

use crate::audience::Audience;
use crate::plugins::model::PluginInput;

pub const LAYOUT_SCHEMA: &str = "omegastar-layout/1";

/// One node of the layout tree. Spaces hold `nav`, pages hold `sections`, sections hold `children`.
/// The schema describes those lists as plain objects, so tools that inline `$ref`s never recurse.
/// No-code pages are pages whose sections name a view (`os.table`, `os.form`, `os.detail`) and an API in `props`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct LayoutNode {
    /// `^[a-z0-9][a-z0-9._:/~-]{0,127}$`, unique among its siblings.
    pub id: String,
    /// A section's kind (`section`, `tab`, `column`, …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Nav entries: the page they open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    /// Spaces: the page they land on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home: Option<String>,
    /// Pages and sections: `os.<name>` or `plugin:<plugin-id>/<expose>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub component: Option<String>,
    /// Pages: `builtin`, `config` or `plugin`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub hidden: bool,
    /// Resolved layouts only: hidden by a locked overlay, so a person's own overlay cannot show it.
    #[serde(default, skip_serializing_if = "is_false")]
    pub locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    #[schema(value_type = Object)]
    pub props: Map<String, Value>,
    /// Spaces: their nav entries, each a layout node.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schema(value_type = Vec<Object>)]
    pub nav: Vec<LayoutNode>,
    /// Pages: their sections, each a layout node.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schema(value_type = Vec<Object>)]
    pub sections: Vec<LayoutNode>,
    /// Sections: the sections inside them, each a layout node.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schema(value_type = Vec<Object>)]
    pub children: Vec<LayoutNode>,
    /// What resolution knows about the node beyond its fields.
    #[serde(skip)]
    #[schema(ignore)]
    pub(crate) mark: Mark,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Mark {
    /// Added by an overlay: `remove` deletes it instead of hiding it.
    pub(crate) added: bool,
    /// Hidden by a locked overlay.
    pub(crate) locked_hide: bool,
}

#[expect(
    clippy::trivially_copy_pass_by_ref,
    reason = "serde's skip_serializing_if passes a reference"
)]
fn is_false(value: &bool) -> bool {
    !*value
}

/// A layout: the base, or the base with overlays applied.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct Layout {
    #[serde(default = "schema")]
    pub schema: String,
    #[serde(default)]
    pub revision: String,
    /// What the layout was resolved on: `stored-<revision>`, or `empty` before a base is stored.
    #[serde(default)]
    pub base: String,
    #[serde(default)]
    pub global: Vec<LayoutNode>,
    #[serde(default)]
    pub spaces: Vec<LayoutNode>,
    #[serde(default)]
    pub pages: BTreeMap<String, LayoutNode>,
    #[serde(default)]
    pub warnings: Vec<LayoutWarning>,
}

fn schema() -> String {
    LAYOUT_SCHEMA.to_owned()
}

impl Layout {
    pub(crate) fn empty(base: &str) -> Self {
        Self {
            schema: LAYOUT_SCHEMA.to_owned(),
            revision: String::new(),
            base: base.to_owned(),
            global: Vec::new(),
            spaces: Vec::new(),
            pages: BTreeMap::new(),
            warnings: Vec::new(),
        }
    }
}

/// An op that did not apply: its overlay, its index there, why, and the address it names.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct LayoutWarning {
    pub overlay: String,
    pub op: usize,
    /// `target_missing`, `parent_missing`, `kind_mismatch`, `anchor_missing`, `id_conflict`, `invalid_op` or `locked`.
    pub code: String,
    pub target: String,
}

/// Where an added or moved node goes; the end of its list when none is set.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Placement {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct SetValues {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<BTreeMap<String, String>>,
    /// Merged into the node's props; a null value deletes that key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<Object>)]
    pub props: Option<Map<String, Value>>,
}

impl From<&LayoutNode> for SetValues {
    fn from(node: &LayoutNode) -> Self {
        Self {
            title: node.title.clone(),
            label: node.label.clone(),
            icon: node.icon.clone(),
            description: node.description.clone(),
            params: node.params.clone(),
            props: (!node.props.is_empty()).then(|| node.props.clone()),
        }
    }
}

/// One change to a layout. Addresses are `/`-joined `kind:id` segments (`space:ops/nav:tasks`,
/// `page:tasks/section:list`); `global`, `space` and `page` name the top-level lists.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum LayoutOp {
    Hide {
        target: String,
    },
    Show {
        target: String,
    },
    /// Sets display fields; `props` merge.
    Set {
        target: String,
        values: SetValues,
    },
    /// Reorders a node, or moves it to another list of the same kind.
    Move {
        target: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
        #[serde(flatten)]
        place: Placement,
    },
    /// Inserts a node. An existing sibling with its id is updated instead, and moved when the op places it.
    Add {
        parent: String,
        node: Box<LayoutNode>,
        #[serde(flatten)]
        place: Placement,
    },
    /// Deletes a node an overlay added; hides any other.
    Remove {
        target: String,
    },
}

impl LayoutOp {
    /// The address the op names first, as warnings report it.
    pub(crate) fn address(&self) -> &str {
        match self {
            Self::Add { parent, .. } => parent,
            Self::Hide { target }
            | Self::Show { target }
            | Self::Set { target, .. }
            | Self::Move { target, .. }
            | Self::Remove { target } => target,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
pub enum OverlayScope {
    Org,
    Audience,
    Person,
}

/// One overlay as a resolution input, in resolution order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct OverlayInput {
    pub slug: String,
    pub scope: OverlayScope,
    pub revision: i64,
    pub locked: bool,
    pub ops: Vec<LayoutOp>,
}

/// An org, audience or person overlay as stored.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema, sqlx::FromRow)]
pub struct Overlay {
    pub slug: String,
    pub name: String,
    pub scope: OverlayScope,
    #[sqlx(json)]
    pub audience: Audience,
    pub priority: i32,
    pub enabled: bool,
    /// Its hides stick against people's own overlays.
    pub locked: bool,
    #[sqlx(json)]
    pub ops: Vec<LayoutOp>,
    pub revision: i64,
    pub updated_at: DateTime<Utc>,
}

/// `PUT /api/v1/platform/layout/overlays/{slug}`: an org or audience overlay.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct OverlayPut {
    pub name: String,
    pub scope: OverlayScope,
    #[serde(default)]
    pub audience: Audience,
    #[serde(default)]
    pub priority: i32,
    #[serde(default = "enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub locked: bool,
    pub ops: Vec<LayoutOp>,
}

fn enabled() -> bool {
    true
}

/// The layout inputs of one person: the base version, their overlays in order and the plugins that reach them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct LayoutInputs {
    /// Changes whenever any input changes.
    pub revision: String,
    pub base_version: String,
    pub overlays: Vec<OverlayInput>,
    pub plugins: Vec<PluginInput>,
}

/// A person's own overlay.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct MyOverlay {
    pub ops: Vec<LayoutOp>,
    #[serde(default)]
    pub revision: i64,
}
