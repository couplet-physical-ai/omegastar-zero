//! `omz-module.json`: what a service module says about itself, and the checks it must pass.

use std::collections::BTreeMap;
use std::path::Path;

use axum::http::StatusCode;
use omz_core::Error;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// The manifest file a service carries at the root of its repository or image.
pub const MANIFEST_FILE: &str = "omz-module.json";
/// Permission levels every module has.
pub const LEVELS: [&str; 3] = ["read", "write", "admin"];
/// Events a service may subscribe to.
pub const EVENTS: [&str; 6] = [
    "person.created",
    "person.updated",
    "person.deactivated",
    "person.deleted",
    "group.member_added",
    "group.member_removed",
];
/// Ids a service may not take: built-in modules, API words and database schemas of the server.
const RESERVED: [&str; 26] = [
    "setup",
    "access",
    "platform",
    "people",
    "connections",
    "vault",
    "passwords",
    "chat",
    "docs",
    "mcp",
    "services",
    "notify",
    "modules",
    "auth",
    "keys",
    "me",
    "x",
    "omz",
    "keycloak",
    "zulip",
    "public",
    "information_schema",
    "plugins",
    "admin",
    "catalog",
    "backups",
];
/// Environment variables the server sets itself, which declared secrets may not shadow.
const SERVER_ENV: [&str; 5] = ["PORT", "HOST", "DATABASE_URL", "DATABASE_CA", "PATH"];

/// A service module's manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    /// JSON Schema reference for editors; ignored.
    #[serde(rename = "$schema", default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    /// Module id: the permission prefix, the API prefix `/api/v1/<id>` and the database schema name.
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    pub runtime: Runtime,
    #[serde(default)]
    pub api: Api,
    /// Paths anyone may call without signing in: exact, or a prefix ending in `/*`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub public_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui: Option<Ui>,
    /// Permissions beyond `<id>:read`, `<id>:write` and `<id>:admin`, with what each allows.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub permissions: BTreeMap<String, String>,
    /// Permissions added to the built-in `member` and `guest` roles.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub roles: BTreeMap<String, Vec<String>>,
    /// Whether the service gets a schema of its own in the server's database.
    #[serde(default)]
    pub database: bool,
    /// The driver family the service reads `DATABASE_URL` with, which decides how the URL asks for TLS.
    #[serde(default, skip_serializing_if = "DatabaseDriver::is_node_postgres")]
    pub database_driver: DatabaseDriver,
    /// Environment variables the server generates once and keeps, such as encryption keys.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secrets: Vec<String>,
    /// Connections the service uses through the Connections module.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub connections: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub events: Option<Events>,
}

/// How the service runs: an OCI image on K3s, or a single binary under systemd.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Runtime {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// An `https://` URL, or an absolute path (or `file://` URL) on the server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary: Option<String>,
    /// SHA-256 (hex) the downloaded binary must have.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// The port the server gives the service when it is free; any free port otherwise. Passed as `PORT`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// Path that answers 2xx once the service is up.
    #[serde(default = "default_health")]
    pub health: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Api {
    /// Always `/api/v1/<id>`; may be left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    /// Path of the service's `OpenAPI` document.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub openapi: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Ui {
    /// The Module Federation remote entry, under `/ui/`, with `omegastar-plugin.json` next to it.
    pub plugin: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Events {
    /// Path the server posts events to.
    pub webhook: String,
    /// Event types to receive; all of them when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub types: Vec<String>,
}

fn default_health() -> String {
    "/healthz".to_owned()
}

/// How a service's PostgreSQL driver reads `sslmode`, which decides how its `DATABASE_URL` asks for TLS.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "kebab-case")]
pub enum DatabaseDriver {
    /// node-postgres (`pg`), as the server's engines: it checks the certificate on `require`,
    /// so an unchecked connection gets `sslmode=no-verify`.
    #[default]
    NodePostgres,
    /// libpq and the drivers that read `sslmode` as it does: an unchecked connection gets `sslmode=require`.
    /// Bun's SQL, sqlx, pgx, psycopg, JDBC and Prisma are among them.
    Libpq,
}

impl DatabaseDriver {
    #[expect(
        clippy::trivially_copy_pass_by_ref,
        reason = "serde's skip_serializing_if passes a reference"
    )]
    const fn is_node_postgres(&self) -> bool {
        matches!(self, Self::NodePostgres)
    }
}

fn is_word(text: &str, max: usize) -> bool {
    let mut chars = text.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && text.len() <= max
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

/// `^[a-z][a-z0-9_]{1,30}$` and not a name the server uses itself.
pub fn is_module_id(id: &str) -> bool {
    id.len() >= 2 && is_word(id, 31) && !RESERVED.contains(&id) && !id.starts_with("pg_")
}

fn is_version(version: &str) -> bool {
    let mut chars = version.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && version.len() <= 64
        && chars.all(|c| c.is_ascii_alphanumeric() || ".+_-".contains(c))
}

fn is_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_uppercase())
        && name.len() <= 64
        && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        && !name.starts_with("OMZ_")
        && !SERVER_ENV.contains(&name)
}

fn is_path(path: &str) -> bool {
    path.starts_with('/') && !path.contains("..") && !path.chars().any(char::is_whitespace)
}

impl Manifest {
    /// `/api/v1/<id>`.
    pub fn prefix(&self) -> String {
        format!("/api/v1/{}", self.id)
    }

    /// Every permission of the module: the three levels, then the declared ones.
    pub fn all_permissions(&self) -> Vec<String> {
        LEVELS
            .iter()
            .map(|level| format!("{}:{level}", self.id))
            .chain(self.permissions.keys().cloned())
            .collect()
    }

    /// Whether `path` is one of the public paths.
    pub fn is_public(&self, path: &str) -> bool {
        self.public_paths
            .iter()
            .any(|public| match public.strip_suffix("/*") {
                Some(base) => path == base || path.starts_with(&format!("{base}/")),
                None => path == public,
            })
    }

    /// Whether the service wants events of `kind`.
    pub fn wants(&self, kind: &str) -> bool {
        self.events
            .as_ref()
            .is_some_and(|e| e.types.is_empty() || e.types.iter().any(|t| t == kind))
    }

    /// Every problem with the manifest, each as `field: reason`.
    pub fn problems(&self) -> Vec<String> {
        let mut out = Vec::new();
        let mut check = |ok: bool, field: &str, reason: &str| {
            if !ok {
                out.push(format!("{field}: {reason}"));
            }
        };
        check(
            is_module_id(&self.id),
            "id",
            "must match ^[a-z][a-z0-9_]{1,30}$ and not be a built-in name",
        );
        let name = self.name.trim();
        check(
            !name.is_empty() && name.len() <= 80,
            "name",
            "must be 1 to 80 characters",
        );
        check(
            is_version(&self.version),
            "version",
            "must match ^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$",
        );
        self.runtime_problems(&mut check);
        let prefix = self.prefix();
        check(
            self.api.prefix.as_ref().is_none_or(|p| *p == prefix),
            "api.prefix",
            "must be /api/v1/<id>",
        );
        check(
            self.api.openapi.as_deref().is_none_or(is_path),
            "api.openapi",
            "must be a path starting with /",
        );
        for path in &self.public_paths {
            let base = path.strip_suffix("/*").unwrap_or(path);
            check(
                is_path(path) && (base == prefix || base.starts_with(&format!("{prefix}/"))),
                "public_paths",
                "each must be under /api/v1/<id>, exact or ending in /*",
            );
        }
        if let Some(ui) = &self.ui {
            check(
                ui.plugin.starts_with("/ui/")
                    && is_path(&ui.plugin)
                    && Path::new(&ui.plugin)
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("js")),
                "ui.plugin",
                "must be a .js path under /ui/",
            );
        }
        self.access_problems(&mut check);
        for secret in &self.secrets {
            check(
                is_env_name(secret),
                "secrets",
                "each must be an upper-case variable name that is not PORT, HOST, DATABASE_URL, PATH or OMZ_*",
            );
        }
        for connection in &self.connections {
            check(
                is_word(&connection.replace('-', "_"), 63),
                "connections",
                "each must be a connection name such as ramp or my-erp",
            );
        }
        if let Some(events) = &self.events {
            check(
                is_path(&events.webhook),
                "events.webhook",
                "must be a path starting with /",
            );
            check(
                events.types.iter().all(|t| EVENTS.contains(&t.as_str())),
                "events.types",
                "must name known events",
            );
        }
        out
    }

    fn runtime_problems(&self, check: &mut impl FnMut(bool, &str, &str)) {
        let runtime = &self.runtime;
        check(
            runtime.image.is_some() != runtime.binary.is_some(),
            "runtime",
            "give either image or binary",
        );
        if let Some(image) = &runtime.image {
            check(
                !image.is_empty() && !image.chars().any(char::is_whitespace),
                "runtime.image",
                "must be an image reference",
            );
        }
        if let Some(binary) = &runtime.binary {
            check(
                binary.starts_with("https://")
                    || binary.starts_with("http://")
                    || binary.starts_with("file:///")
                    || binary.starts_with('/'),
                "runtime.binary",
                "must be an http(s) URL or an absolute path on the server",
            );
        }
        if let Some(sha) = &runtime.sha256 {
            check(
                sha.len() == 64 && sha.chars().all(|c| c.is_ascii_hexdigit()),
                "runtime.sha256",
                "must be 64 hex characters",
            );
        }
        check(
            runtime.port.is_none_or(|port| port >= 1024),
            "runtime.port",
            "must be 1024 or higher",
        );
        check(
            is_path(&runtime.health),
            "runtime.health",
            "must be a path starting with /",
        );
    }

    fn access_problems(&self, check: &mut impl FnMut(bool, &str, &str)) {
        let own = format!("{}:", self.id);
        for (permission, about) in &self.permissions {
            let name = permission.strip_prefix(&own).unwrap_or_default();
            check(
                is_word(name, 31) && !LEVELS.contains(&name),
                "permissions",
                "each must be <id>:<name> with a lowercase name other than read, write or admin",
            );
            check(
                !about.trim().is_empty(),
                "permissions",
                "each needs a description",
            );
        }
        check(
            self.database || self.database_driver.is_node_postgres(),
            "database_driver",
            "only means something with \"database\": true",
        );
        let known = self.all_permissions();
        for (role, granted) in &self.roles {
            check(
                role == "member" || role == "guest",
                "roles",
                "only member and guest take defaults; admin holds every permission",
            );
            check(
                granted.iter().all(|p| known.contains(p)),
                "roles",
                "may only grant the module's own permissions",
            );
        }
    }

    /// The manifest when it passes every check, else an `invalid_manifest` error listing the problems.
    pub fn validated(self) -> Result<Self, Error> {
        let problems = self.problems();
        if problems.is_empty() {
            Ok(self)
        } else {
            Err(invalid(&problems.join("; ")))
        }
    }

    /// Reads a manifest from JSON text.
    pub fn parse(text: &[u8]) -> Result<Self, Error> {
        serde_json::from_slice::<Self>(text)
            .map_err(|error| invalid(&error.to_string()))?
            .validated()
    }
}

pub(crate) fn invalid(message: &str) -> Error {
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code: "invalid_manifest",
        message: format!("the module manifest is not valid: {message}"),
        hint: "Fix omz-module.json; docs/build/service.md lists every field.",
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{DatabaseDriver, Manifest, is_module_id};

    fn base() -> Value {
        json!({
            "id": "procure",
            "name": "Procurement",
            "version": "0.1.0",
            "runtime": {"image": "ghcr.io/org/procure:0.1.0", "port": 3000},
            "api": {"prefix": "/api/v1/procure", "openapi": "/api/openapi.json"},
            "public_paths": ["/api/v1/procure/portal/*", "/api/v1/procure/ping"],
            "ui": {"plugin": "/ui/remoteEntry.js"},
            "permissions": {"procure:approve": "Approve requests"},
            "roles": {"member": ["procure:read", "procure:approve"]},
            "database": true,
            "secrets": ["ENCRYPTION_KEY"],
            "connections": ["my-erp"],
            "events": {"webhook": "/omz/events", "types": ["person.created"]}
        })
    }

    fn with(path: &str, value: Value) -> Value {
        let mut manifest = base();
        let pointer = path.rsplit_once('/').map_or("", |(parent, _)| parent);
        let key = path.rsplit('/').next().unwrap();
        manifest
            .pointer_mut(pointer)
            .unwrap()
            .as_object_mut()
            .unwrap()
            .insert(key.to_owned(), value);
        manifest
    }

    fn problems(value: &Value) -> Vec<String> {
        serde_json::from_value::<Manifest>(value.clone())
            .unwrap()
            .problems()
    }

    #[test]
    fn a_full_manifest_is_valid_and_reads_back() {
        let parsed = Manifest::parse(base().to_string().as_bytes()).unwrap();
        assert_eq!(parsed.prefix(), "/api/v1/procure");
        assert_eq!(parsed.runtime.health, "/healthz");
        assert_eq!(
            parsed.all_permissions(),
            [
                "procure:read",
                "procure:write",
                "procure:admin",
                "procure:approve"
            ]
        );
        assert_eq!(serde_json::to_value(&parsed).unwrap()["database"], true);
        assert_eq!(parsed.database_driver, DatabaseDriver::NodePostgres);
        assert_eq!(
            serde_json::to_value(&parsed)
                .unwrap()
                .get("database_driver"),
            None
        );
    }

    #[test]
    fn a_libpq_service_says_so_and_only_with_a_database() {
        let libpq = with("/database_driver", json!("libpq"));
        let parsed = Manifest::parse(libpq.to_string().as_bytes()).unwrap();
        assert_eq!(parsed.database_driver, DatabaseDriver::Libpq);
        assert_eq!(
            serde_json::to_value(&parsed).unwrap()["database_driver"],
            "libpq"
        );
        let node = with("/database_driver", json!("node-postgres"));
        let parsed = Manifest::parse(node.to_string().as_bytes()).unwrap();
        assert_eq!(parsed.database_driver, DatabaseDriver::NodePostgres);
        let mut without = libpq;
        without["database"] = json!(false);
        let found = problems(&without);
        assert_eq!(found.len(), 1, "{found:?}");
        assert!(found[0].starts_with("database_driver: "), "{found:?}");
        let unknown = with("/database_driver", json!("odbc"));
        let error = Manifest::parse(unknown.to_string().as_bytes()).unwrap_err();
        assert_eq!(error.status().as_u16(), 422);
    }

    #[test]
    fn each_bad_field_is_named() {
        let cases = [
            ("/name", json!("  "), "name"),
            ("/version", json!("-1"), "version"),
            ("/runtime/binary", json!("/opt/procure"), "runtime"),
            ("/runtime/image", json!("bad image"), "runtime.image"),
            ("/runtime/port", json!(80), "runtime.port"),
            ("/runtime/health", json!("healthz"), "runtime.health"),
            ("/runtime/sha256", json!("abc"), "runtime.sha256"),
            ("/api/prefix", json!("/api/v1/other"), "api.prefix"),
            ("/api/openapi", json!("openapi.json"), "api.openapi"),
            ("/public_paths", json!(["/api/v1/other/*"]), "public_paths"),
            (
                "/public_paths",
                json!(["/api/v1/procurement"]),
                "public_paths",
            ),
            ("/ui/plugin", json!("/remoteEntry.js"), "ui.plugin"),
            ("/ui/plugin", json!("/ui/entry.css"), "ui.plugin"),
            (
                "/permissions",
                json!({"procure:approve": "a", "other:approve": "x"}),
                "permissions",
            ),
            (
                "/permissions",
                json!({"procure:approve": "a", "procure:read": "x"}),
                "permissions",
            ),
            (
                "/permissions",
                json!({"procure:approve": " "}),
                "permissions",
            ),
            ("/roles", json!({"admin": ["procure:read"]}), "roles"),
            ("/roles", json!({"member": ["people:read"]}), "roles"),
            ("/secrets", json!(["PORT"]), "secrets"),
            ("/secrets", json!(["DATABASE_CA"]), "secrets"),
            ("/secrets", json!(["OMZ_TOKEN"]), "secrets"),
            ("/secrets", json!(["lower"]), "secrets"),
            ("/connections", json!(["Bad Name"]), "connections"),
            ("/events/webhook", json!("events"), "events.webhook"),
            ("/events/types", json!(["person.exploded"]), "events.types"),
        ];
        for (path, value, field) in cases {
            let found = problems(&with(path, value.clone()));
            assert_eq!(found.len(), 1, "{path}={value}: {found:?}");
            assert!(
                found[0].starts_with(&format!("{field}: ")),
                "{path}: {found:?}"
            );
        }
    }

    #[test]
    fn module_ids_are_short_lowercase_words_the_server_does_not_use() {
        let long = format!("a{}", "b".repeat(30));
        let longer = format!("a{}", "b".repeat(31));
        for good in ["procure", "ab", "hello_2", long.as_str()] {
            assert!(is_module_id(good), "{good}");
        }
        for bad in [
            "p",
            "Procure",
            "2fa",
            "_x",
            "a-b",
            "people",
            "services",
            "catalog",
            "backups",
            "omz",
            "pg_stat",
            longer.as_str(),
        ] {
            assert!(!is_module_id(bad), "{bad}");
        }
        let mut manifest = base();
        manifest["id"] = json!("people");
        assert!(problems(&manifest)[0].starts_with("id: "));
    }

    #[test]
    fn a_binary_runtime_needs_an_absolute_place() {
        let binary = |value: &str| {
            let mut manifest = base();
            manifest["runtime"] = json!({"binary": value});
            problems(&manifest)
        };
        for good in [
            "https://example.com/procure",
            "http://10.0.0.5/procure",
            "file:///opt/procure",
            "/opt/procure",
        ] {
            assert!(binary(good).is_empty(), "{good}");
        }
        assert_eq!(binary("procure").len(), 1);
        let mut manifest = base();
        manifest["runtime"] = json!({});
        assert_eq!(problems(&manifest).len(), 1);
    }

    #[test]
    fn parse_rejects_unknown_fields_and_bad_values() {
        let mut typo = base();
        typo["publicPaths"] = json!([]);
        let error = Manifest::parse(typo.to_string().as_bytes()).unwrap_err();
        assert!(error.to_string().contains("publicPaths"), "{error}");
        let bad = with("/id", json!("people"));
        let error = Manifest::parse(bad.to_string().as_bytes()).unwrap_err();
        assert_eq!(error.status().as_u16(), 422);
        assert!(error.to_string().contains("id: "), "{error}");
    }

    #[test]
    fn public_paths_match_exactly_or_by_prefix() {
        let manifest: Manifest = serde_json::from_value(base()).unwrap();
        let cases = [
            ("/api/v1/procure/portal", true),
            ("/api/v1/procure/portal/abc", true),
            ("/api/v1/procure/portalx", false),
            ("/api/v1/procure/ping", true),
            ("/api/v1/procure/ping/x", false),
            ("/api/v1/procure/orders", false),
        ];
        for (path, public) in cases {
            assert_eq!(manifest.is_public(path), public, "{path}");
        }
    }

    #[test]
    fn events_are_wanted_by_type_or_all() {
        let manifest: Manifest = serde_json::from_value(base()).unwrap();
        assert!(manifest.wants("person.created"));
        assert!(!manifest.wants("person.updated"));
        let all: Manifest = serde_json::from_value(with("/events/types", json!([]))).unwrap();
        assert!(all.wants("group.member_added"));
        let mut none = base();
        none.as_object_mut().unwrap().remove("events");
        let none: Manifest = serde_json::from_value(none).unwrap();
        assert!(!none.wants("person.created"));
    }
}
