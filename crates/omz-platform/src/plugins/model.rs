use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;

use crate::audience::Audience;

/// The manifest file a plugin bundle may carry at its root.
pub const MANIFEST_FILE: &str = "omegastar-plugin.json";

/// What a plugin says about itself (its manifest); every key is optional.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct Manifest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<ManifestRemote>,
    /// Expose name (`./Board`) to what it is.
    #[serde(default)]
    pub exposes: BTreeMap<String, Expose>,
    #[serde(default)]
    pub contributes: Contributes,
    /// Permissions the plugin needs, such as `x.tasks:read`: people without every one of them do not get it in
    /// their layout, so they never open a page that can only fail.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requires: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ManifestRemote {
    /// The Module Federation container name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The remote entry's path inside the bundle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ExposeKind {
    Page,
    Section,
    Widget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Expose {
    pub kind: ExposeKind,
}

/// The spaces, pages and nav entries a plugin adds to the layout of the people it reaches.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Contributes {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub spaces: Vec<ContributedSpace>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pages: Vec<ContributedPage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub nav: Vec<ContributedNav>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ContributedSpace {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// A page id of the same plugin.
    pub home: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ContributedPage {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// The expose that renders it (`./Board`).
    pub component: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ContributedNav {
    /// The space it goes in.
    pub space: String,
    /// A page id of the same plugin.
    pub page: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<i64>,
}

/// How a client loads a plugin: its container name and remote entry URL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PluginRemote {
    pub name: String,
    pub entry: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PluginStatus {
    Available,
    Installed,
    Update,
    Dismissed,
}

/// One plugin in a person's layout inputs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct PluginInput {
    pub id: String,
    pub version: String,
    pub digest: String,
    pub remote: PluginRemote,
    pub exposes: BTreeMap<String, Expose>,
    pub contributes: Contributes,
    #[schema(value_type = Object)]
    pub settings: Map<String, Value>,
    pub status: PluginStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    Upload,
    Url,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct VersionSource {
    pub kind: SourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PluginVersion {
    pub version: String,
    pub digest: String,
    pub source: VersionSource,
    pub created_at: DateTime<Utc>,
}

/// A registered plugin as admins manage it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct PluginSummary {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub enabled: bool,
    pub audience: Audience,
    pub current_version: Option<String>,
    pub contributes: Contributes,
    pub versions: Vec<PluginVersion>,
}

/// `PUT /api/v1/platform/plugins/{id}`: registers a plugin or renames it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PluginPut {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

/// `PATCH /api/v1/platform/plugins/{id}`: turn it on or off, choose who it reaches and which version runs.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PluginPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<Audience>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_version: Option<String>,
}

/// `POST /api/v1/platform/plugins/{id}/versions` with JSON: a remote entry served elsewhere.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct RemoteVersion {
    /// The `https` URL of the remote entry (`…/remoteEntry.js`).
    pub url: String,
    /// The plugin's manifest; when absent the server reads `omegastar-plugin.json` next to the entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest: Option<Manifest>,
}

/// `POST /api/v1/platform/plugins/{id}/versions` as `multipart/form-data`: a built bundle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BundleUpload {
    /// A `.zip` or `.tar.gz` of the built plugin.
    #[schema(value_type = String, format = Binary)]
    pub bundle: String,
}

/// A new version: its name, digest, and what the server noticed about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PluginIngest {
    pub version: String,
    pub digest: String,
    pub warnings: Vec<String>,
}
