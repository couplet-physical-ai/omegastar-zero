//! `omz-module.json`: what a service module says about itself, and the checks it must pass.
//!
//! Errors: `parse` and `validated` throw the `invalid_manifest` error (422), as the Rust functions returned it.
//! `parse` and `fromValue` use core's serde layer over `ManifestSchema`.
//! It uses serde_json's reader with serde's derived visitors. Malformed manifests fail with serde's message.
//! Text input errors also include the line and column.
//! Other files read bodies holding a manifest with `ManifestSchema`, then use `manifestOf`
//! to turn the result into a `Manifest`.

import { z } from "zod";

import {
  bool,
  compareUtf8,
  fromValue as coreFromValue,
  deserializeJson,
  OmzError,
  SerdeError,
  serde,
  string,
  u16,
} from "../../core/index.ts";

/** The manifest file a service carries at the root of its repository or image. */
export const MANIFEST_FILE = "omz-module.json";
/** Permission levels every module has. */
export const LEVELS = ["read", "write", "admin"] as const;
/** Events a service may subscribe to. */
export const EVENTS = [
  "person.created",
  "person.updated",
  "person.deactivated",
  "person.deleted",
  "group.member_added",
  "group.member_removed",
] as const;
/** Ids a service may not take: built-in modules, API words and database schemas of the server. */
const RESERVED: readonly string[] = [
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
/**
 * Built-in modules that [`RESERVED`] does not name, most of them newer than v0.2.5. A service may not take their ids
 * either. Their engines keep databases and secrets under these ids, so [`isModuleId`] still accepts them.
 */
const BUILT_IN: readonly string[] = [
  "erp",
  "sign",
  "drive",
  "meet",
  "tasks",
  "mentions",
  "proxmox",
  "ui",
  "expenses",
  "crm",
  "audit",
];
/**
 * Built-in modules new in v0.3.0. v0.2.5 let a service module take these ids. On a server that has one installed,
 * the service module keeps the id and the built-in module of that name stays dormant until it is removed.
 */
export const NEW_BUILT_INS: readonly string[] = ["drive", "expenses", "crm", "audit"];
/** Environment variables the server sets itself, which declared secrets may not shadow. */
const SERVER_ENV: readonly string[] = ["PORT", "HOST", "DATABASE_URL", "DATABASE_CA", "PATH"];

/** How a service's PostgreSQL driver reads `sslmode`, which decides how its `DATABASE_URL` asks for TLS. */
export type DatabaseDriver =
  /**
   * node-postgres (`pg`), as the server's engines: it checks the certificate on `require`,
   * so an unchecked connection gets `sslmode=no-verify`. The default.
   */
  | "node-postgres"
  /**
   * libpq and the drivers that read `sslmode` as it does: an unchecked connection gets `sslmode=require`.
   * Bun's SQL, sqlx, pgx, psycopg, JDBC and Prisma are among them.
   */
  | "libpq";

/** `DatabaseDriver::is_node_postgres`. */
export function isNodePostgres(driver: DatabaseDriver): boolean {
  return driver === "node-postgres";
}

/** How the service runs: an OCI image on K3s, or a single binary under systemd. */
export interface Runtime {
  image: string | null;
  /** An `https://` URL, or an absolute path (or `file://` URL) on the server. */
  binary: string | null;
  /** SHA-256 (hex) the downloaded binary must have. */
  sha256: string | null;
  /** The port the server gives the service when it is free; any free port otherwise. Passed as `PORT`. */
  port: number | null;
  /** Path that answers 2xx once the service is up. */
  health: string;
}

export interface Api {
  /** Always `/api/v1/<id>`; may be left out. */
  prefix: string | null;
  /** Path of the service's `OpenAPI` document. */
  openapi: string | null;
}

export interface Ui {
  /** The Module Federation remote entry, under `/ui/`, with `omegastar-plugin.json` next to it. */
  plugin: string;
}

export interface Events {
  /** Path the server posts events to. */
  webhook: string;
  /** Event types to receive; all of them when empty. */
  types: string[];
}

/**
 * A service module's manifest, with every default filled in (`Option` is `null`). Wire keys as serde wrote them;
 * `serializeManifest` gives the JSON serde wrote.
 */
export interface Manifest {
  /** JSON Schema reference for editors; ignored. */
  $schema: string | null;
  /** Module id: the permission prefix, the API prefix `/api/v1/<id>` and the database schema name. */
  id: string;
  name: string;
  version: string;
  description: string;
  runtime: Runtime;
  api: Api;
  /** Paths anyone may call without signing in: exact, or a prefix ending in `/*`. */
  public_paths: string[];
  ui: Ui | null;
  /** Permissions beyond `<id>:read`, `<id>:write` and `<id>:admin`, with what each allows. Sorted keys. */
  permissions: Record<string, string>;
  /** Permissions added to the built-in `member` and `guest` roles. Sorted keys. */
  roles: Record<string, string[]>;
  /** Whether the service gets a schema of its own in the server's database. */
  database: boolean;
  /** The driver family the service reads `DATABASE_URL` with, which decides how the URL asks for TLS. */
  database_driver: DatabaseDriver;
  /** Environment variables the server generates once and keeps, such as encryption keys. */
  secrets: string[];
  /** Connections the service uses through the Connections module. */
  connections: string[];
  events: Events | null;
}

function defaultHealth(): string {
  return "/healthz";
}

// Text helpers with Rust semantics

const isAsciiLowercase = (c: string): boolean => c >= "a" && c <= "z";
const isAsciiUppercase = (c: string): boolean => c >= "A" && c <= "Z";
const isAsciiDigit = (c: string): boolean => c >= "0" && c <= "9";
const isAsciiAlphanumeric = (c: string): boolean => isAsciiLowercase(c) || isAsciiUppercase(c) || isAsciiDigit(c);
const isAsciiHexdigit = (c: string): boolean =>
  isAsciiDigit(c) || (c >= "a" && c <= "f") || (c >= "A" && c <= "F");

function isWord(text: string, max: number): boolean {
  const chars = [...text];
  const first = chars[0];
  return (
    first !== undefined &&
    isAsciiLowercase(first) &&
    Buffer.byteLength(text) <= max &&
    chars.slice(1).every((c) => isAsciiLowercase(c) || isAsciiDigit(c) || c === "_")
  );
}

/** `^[a-z][a-z0-9_]{1,30}$` and not a name the server uses itself. */
export function isModuleId(id: string): boolean {
  return Buffer.byteLength(id) >= 2 && isWord(id, 31) && !RESERVED.includes(id) && !id.startsWith("pg_");
}

/** Whether a manifest may take `id`: a module id that names no built-in module. */
export function isServiceId(id: string): boolean {
  return isModuleId(id) && !BUILT_IN.includes(id);
}

function isVersion(version: string): boolean {
  const chars = [...version];
  const first = chars[0];
  return (
    first !== undefined &&
    isAsciiAlphanumeric(first) &&
    Buffer.byteLength(version) <= 64 &&
    chars.slice(1).every((c) => isAsciiAlphanumeric(c) || ".+_-".includes(c))
  );
}

function isEnvName(name: string): boolean {
  const chars = [...name];
  const first = chars[0];
  return (
    first !== undefined &&
    isAsciiUppercase(first) &&
    Buffer.byteLength(name) <= 64 &&
    chars.slice(1).every((c) => isAsciiUppercase(c) || isAsciiDigit(c) || c === "_") &&
    !name.startsWith("OMZ_") &&
    !SERVER_ENV.includes(name)
  );
}

function isPath(path: string): boolean {
  return path.startsWith("/") && !path.includes("..") && !/\p{White_Space}/u.test(path);
}

/** `Path::new(path).extension()` for a `/`-separated path. */
function extension(path: string): string | null {
  // `Path::components` drops empty and `.` parts. It keeps a leading `.` in a relative path.
  const parts = path.split("/").filter((part, i) => part !== "" && (part !== "." || i === 0));
  const name = parts.at(-1);
  if (name === undefined || name === ".." || name === "." || path === "/") {
    return null;
  }
  const dot = name.lastIndexOf(".");
  if (dot <= 0) {
    return null;
  }
  return name.slice(dot + 1);
}

// Manifest methods

/** `/api/v1/<id>`. */
export function prefix(manifest: Manifest): string {
  return `/api/v1/${manifest.id}`;
}

/** Every permission of the module: the three levels, then the declared ones. */
export function allPermissions(manifest: Manifest): string[] {
  return [
    ...LEVELS.map((level) => `${manifest.id}:${level}`),
    ...Object.keys(manifest.permissions).toSorted(compareUtf8),
  ];
}

/** Whether `path` is one of the public paths. */
export function isPublic(manifest: Manifest, path: string): boolean {
  return manifest.public_paths.some((pub) => {
    if (pub.endsWith("/*")) {
      const base = pub.slice(0, -2);
      return path === base || path.startsWith(`${base}/`);
    }
    return path === pub;
  });
}

/** Whether the service wants events of `kind`. */
export function wants(manifest: Manifest, kind: string): boolean {
  const events = manifest.events;
  return events !== null && (events.types.length === 0 || events.types.some((t) => t === kind));
}

type Check = (ok: boolean, field: string, reason: string) => void;

/** Every problem with the manifest, each as `field: reason`. */
export function problems(manifest: Manifest): string[] {
  const out: string[] = [];
  const check: Check = (ok, field, reason) => {
    if (!ok) {
      out.push(`${field}: ${reason}`);
    }
  };
  const id = manifest.id;
  check(isServiceId(id), "id", "must match ^[a-z][a-z0-9_]{1,30}$ and not be a built-in name");
  // `str::trim` as JS `trim`: they differ only on U+0085 (Rust trims it) and U+FEFF (JS trims it).
  const name = manifest.name.trim();
  check(name !== "" && Buffer.byteLength(name) <= 80, "name", "must be 1 to 80 characters");
  check(isVersion(manifest.version), "version", "must match ^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$");
  runtimeProblems(manifest, check);
  const own = prefix(manifest);
  check(manifest.api.prefix === null || manifest.api.prefix === own, "api.prefix", "must be /api/v1/<id>");
  check(
    manifest.api.openapi === null || isPath(manifest.api.openapi),
    "api.openapi",
    "must be a path starting with /",
  );
  for (const path of manifest.public_paths) {
    const base = path.endsWith("/*") ? path.slice(0, -2) : path;
    check(
      isPath(path) && (base === own || base.startsWith(`${own}/`)),
      "public_paths",
      "each must be under /api/v1/<id>, exact or ending in /*",
    );
  }
  if (manifest.ui !== null) {
    const plugin = manifest.ui.plugin;
    const ext = extension(plugin);
    check(
      plugin.startsWith("/ui/") && isPath(plugin) && ext !== null && ext.toLowerCase() === "js" && ext.length === 2,
      "ui.plugin",
      "must be a .js path under /ui/",
    );
  }
  accessProblems(manifest, check);
  for (const secret of manifest.secrets) {
    check(
      isEnvName(secret),
      "secrets",
      "each must be an upper-case variable name that is not PORT, HOST, DATABASE_URL, PATH or OMZ_*",
    );
  }
  for (const connection of manifest.connections) {
    check(
      isWord(connection.replaceAll("-", "_"), 63),
      "connections",
      "each must be a connection name such as ramp or my-erp",
    );
  }
  if (manifest.events !== null) {
    check(isPath(manifest.events.webhook), "events.webhook", "must be a path starting with /");
    check(
      manifest.events.types.every((t) => (EVENTS as readonly string[]).includes(t)),
      "events.types",
      "must name known events",
    );
  }
  return out;
}

function runtimeProblems(manifest: Manifest, check: Check): void {
  const runtime = manifest.runtime;
  check((runtime.image !== null) !== (runtime.binary !== null), "runtime", "give either image or binary");
  if (runtime.image !== null) {
    check(runtime.image !== "" && !/\p{White_Space}/u.test(runtime.image), "runtime.image", "must be an image reference");
  }
  if (runtime.binary !== null) {
    const binary = runtime.binary;
    check(
      binary.startsWith("https://") ||
        binary.startsWith("http://") ||
        binary.startsWith("file:///") ||
        binary.startsWith("/"),
      "runtime.binary",
      "must be an http(s) URL or an absolute path on the server",
    );
  }
  if (runtime.sha256 !== null) {
    const sha = runtime.sha256;
    check(Buffer.byteLength(sha) === 64 && [...sha].every(isAsciiHexdigit), "runtime.sha256", "must be 64 hex characters");
  }
  check(runtime.port === null || runtime.port >= 1024, "runtime.port", "must be 1024 or higher");
  check(isPath(runtime.health), "runtime.health", "must be a path starting with /");
}

function accessProblems(manifest: Manifest, check: Check): void {
  const own = `${manifest.id}:`;
  for (const permission of Object.keys(manifest.permissions).toSorted(compareUtf8)) {
    const about = manifest.permissions[permission] ?? "";
    const name = permission.startsWith(own) ? permission.slice(own.length) : "";
    check(
      isWord(name, 31) && !(LEVELS as readonly string[]).includes(name),
      "permissions",
      "each must be <id>:<name> with a lowercase name other than read, write or admin",
    );
    check(about.trim() !== "", "permissions", "each needs a description");
  }
  check(
    manifest.database || isNodePostgres(manifest.database_driver),
    "database_driver",
    'only means something with "database": true',
  );
  const known = allPermissions(manifest);
  for (const role of Object.keys(manifest.roles).toSorted(compareUtf8)) {
    const granted = manifest.roles[role] ?? [];
    check(
      role === "member" || role === "guest",
      "roles",
      "only member and guest take defaults; admin holds every permission",
    );
    check(
      granted.every((p) => known.includes(p)),
      "roles",
      "may only grant the module's own permissions",
    );
  }
}

/** The manifest when it passes every check, else throws an `invalid_manifest` error listing the problems. */
export function validated(manifest: Manifest): Manifest {
  const found = problems(manifest);
  if (found.length === 0) {
    return manifest;
  }
  throw invalid(found.join("; "));
}

/** Reads a manifest from JSON text (bytes or a string), as `serde_json::from_slice` then `validated`. */
export function parse(text: Uint8Array | string): Manifest {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  return validated(read(() => deserializeJson(bytes, ManifestSchema, { paths: false })));
}

/** A manifest from an already parsed JSON value (`serde_json::from_value`): no validation, as in Rust. */
export function fromValue(value: unknown): Manifest {
  return read(() => coreFromValue(ManifestSchema, value));
}

/** What `read` gave, as a [`Manifest`]; serde's error is the `invalid_manifest` error. */
function read(from: () => z.output<typeof ManifestSchema>): Manifest {
  try {
    return manifestOf(from());
  } catch (error) {
    if (error instanceof SerdeError) throw invalid(error.message);
    throw error;
  }
}

/** `422 invalid_manifest`. */
export function invalid(message: string) {
  return OmzError.domain(
    422,
    "invalid_manifest",
    `the module manifest is not valid: ${message}`,
    "Fix omz-module.json; docs/build/service.md lists every field.",
  );
}

/** The manifest methods under the type's name: `Manifest.parse(text)`, `Manifest.prefix(m)`, and so on. */
export const Manifest = {
  parse,
  fromValue,
  validated,
  problems,
  prefix,
  allPermissions,
  isPublic,
  wants,
  serialize: serializeManifest,
} as const;

/** `Manifest::parse` under the name other files of the module import. */
export const manifestParse = parse;
/** `Manifest::prefix`. */
export const manifestPrefix = prefix;
/** `Manifest::validated`. */
export const manifestValidated = validated;

// Serialization: the JSON serde wrote

/** A `BTreeMap`: keys in byte order (`Object.fromEntries` keeps a `"__proto__"` key as a key). */
function sortedRecord<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.keys(record).toSorted(compareUtf8).map((key) => [key, record[key] as T]));
}

export function serializeRuntime(runtime: Runtime): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (runtime.image !== null) out.image = runtime.image;
  if (runtime.binary !== null) out.binary = runtime.binary;
  if (runtime.sha256 !== null) out.sha256 = runtime.sha256;
  if (runtime.port !== null) out.port = runtime.port;
  out.health = runtime.health;
  return out;
}

export function serializeApi(api: Api): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (api.prefix !== null) out.prefix = api.prefix;
  if (api.openapi !== null) out.openapi = api.openapi;
  return out;
}

export function serializeUi(ui: Ui): Record<string, unknown> {
  return { plugin: ui.plugin };
}

export function serializeEvents(events: Events): Record<string, unknown> {
  const out: Record<string, unknown> = { webhook: events.webhook };
  if (events.types.length > 0) out.types = [...events.types];
  return out;
}

/** The manifest as serde serializes it: declaration order, skipped empties, sorted maps. */
export function serializeManifest(manifest: Manifest): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (manifest.$schema !== null) out.$schema = manifest.$schema;
  out.id = manifest.id;
  out.name = manifest.name;
  out.version = manifest.version;
  if (manifest.description !== "") out.description = manifest.description;
  out.runtime = serializeRuntime(manifest.runtime);
  out.api = serializeApi(manifest.api);
  if (manifest.public_paths.length > 0) out.public_paths = [...manifest.public_paths];
  if (manifest.ui !== null) out.ui = serializeUi(manifest.ui);
  if (Object.keys(manifest.permissions).length > 0) out.permissions = sortedRecord(manifest.permissions);
  if (Object.keys(manifest.roles).length > 0) {
    out.roles = sortedRecord(Object.fromEntries(Object.entries(manifest.roles).map(([k, v]) => [k, [...v]])));
  }
  out.database = manifest.database;
  if (!isNodePostgres(manifest.database_driver)) out.database_driver = manifest.database_driver;
  if (manifest.secrets.length > 0) out.secrets = [...manifest.secrets];
  if (manifest.connections.length > 0) out.connections = [...manifest.connections];
  if (manifest.events !== null) out.events = serializeEvents(manifest.events);
  return out;
}

// Reading: the Rust types for core's serde layer (`jsonBody`, `deserializeJson`, `fromValue`)

/** `#[serde(default)] Option<T>`: missing (also from a short sequence) or null is `None`. */
const opt = <S extends z.ZodType>(schema: S) => serde(schema.nullish(), { default: true });

export const DatabaseDriverSchema = serde(z.enum(["node-postgres", "libpq"]), { name: "DatabaseDriver" });

export const RuntimeSchema = serde(
  z
    .object({
      image: opt(string()),
      binary: opt(string()),
      sha256: opt(string()),
      port: opt(u16()),
      health: string().default(defaultHealth),
    })
    .strict(),
  { name: "Runtime" },
);

export const ApiSchema = serde(z.object({ prefix: opt(string()), openapi: opt(string()) }).strict(), { name: "Api" });

export const UiSchema = serde(z.object({ plugin: string() }).strict(), { name: "Ui" });

export const EventsSchema = serde(
  z.object({ webhook: string(), types: z.array(string()).default(() => []) }).strict(),
  { name: "Events" },
);

/** `Manifest`, read as serde reads it (no validation: that is [`validated`]); [`manifestOf`] its output. */
export const ManifestSchema = serde(
  z
    .object({
      $schema: opt(string()),
      id: string(),
      name: string(),
      version: string(),
      description: string().default(""),
      runtime: RuntimeSchema,
      api: ApiSchema.default(() => ({})),
      public_paths: z.array(string()).default(() => []),
      ui: opt(UiSchema),
      permissions: z.record(z.string(), string()).default(() => ({})),
      roles: z.record(z.string(), z.array(string())).default(() => ({})),
      database: bool().default(false),
      database_driver: DatabaseDriverSchema.default("node-postgres"),
      secrets: z.array(string()).default(() => []),
      connections: z.array(string()).default(() => []),
      events: opt(EventsSchema),
    })
    .strict(),
  { name: "Manifest" },
);

/** The `Manifest` (every `None` a `null`) of what core's serde layer read with [`ManifestSchema`]. */
export function manifestOf(raw: z.output<typeof ManifestSchema>): Manifest {
  const { runtime, api, ui, events } = raw;
  return {
    $schema: raw.$schema ?? null,
    id: raw.id,
    name: raw.name,
    version: raw.version,
    description: raw.description,
    runtime: {
      image: runtime.image ?? null,
      binary: runtime.binary ?? null,
      sha256: runtime.sha256 ?? null,
      port: runtime.port ?? null,
      health: runtime.health,
    },
    api: { prefix: api.prefix ?? null, openapi: api.openapi ?? null },
    public_paths: raw.public_paths,
    ui: ui == null ? null : { plugin: ui.plugin },
    permissions: raw.permissions,
    roles: raw.roles,
    database: raw.database,
    database_driver: raw.database_driver,
    secrets: raw.secrets,
    connections: raw.connections,
    events: events == null ? null : { webhook: events.webhook, types: events.types },
  };
}
