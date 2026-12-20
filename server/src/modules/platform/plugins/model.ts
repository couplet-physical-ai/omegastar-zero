//
// Each wire type has a TypeScript interface mirroring its JSON and a `<Name>Schema` zod schema.
// The schema describes the Rust type for core's serde layer.
// `jsonBody` and [`fromJson`] read through it as `serde_json` and `serde_derive` did.
// No zod refinements or transforms are applied.
//
// `serialize<Name>` matches serde's output: skipped `None` values are omitted, other `None` values become `null`,
// and keys keep declaration order.
// `BTreeMap` and `serde_json::Map` keys sort by byte order.
// `manifestJson` gives the exact bytes of `serde_json::to_vec(&manifest)`. Plugin digests hash those bytes.
//
// A parsed `Option` with `None` is an absent key (`undefined`). Code compares it with `== null`.

import { z } from "zod";

import {
  compareUtf8,
  datetime,
  deserializeJsonText,
  i64Exact,
  jsonText,
  serde,
  sortKeys,
  value as jsonValueSchema,
} from "../../../core/index.ts";
import { intValue } from "../apis/spec.ts";
import { type Audience, AudienceSchema, serializeAudience } from "../audience.ts";

/** The manifest file a plugin bundle may carry at its root. */
export const MANIFEST_FILE = "omegastar-plugin.json";

// serde helpers

/**
 * `fromJson` decodes values with core's serde layer.
 * It accepts `serde_json::from_value::<T>(value)`-style values or sqlx's `Json<T>` from stored `jsonb`.
 * `value` may be a JSON column read by core's `Db` or a plain JavaScript value.
 * The result is read as the Rust type described by `schema`.
 * Failures throw `SerdeError` with serde_json's text.
 */
export function fromJson<S extends z.ZodType>(schema: S, stored: unknown): z.output<S> {
  return deserializeJsonText(jsonText(stored), schema);
}

/** Byte-order (`BTreeMap`) comparison of two strings (core's `compareUtf8`). */
export const compareKeys: (a: string, b: string) => number = compareUtf8;

/**
 * A struct as serde writes it: these fields in this (declaration) order, `undefined` ones (skipped) left out.
 * Core's `jsonText` keeps the order; a map holding array-index keys (`"10"`) it writes in byte order.
 */
function ordered(entries: [string, unknown][]): Record<string, unknown> {
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

/** A `BTreeMap<String, T>` with its values serialized by `each` (`Object.fromEntries` keeps a `"__proto__"` key). */
function sortedMap<T>(map: Record<string, T>, each: (value: T) => unknown): Record<string, unknown> {
  return Object.fromEntries(Object.keys(map).toSorted(compareUtf8).map((k) => [k, each(map[k] as T)]));
}

function opt<T>(value: T | null | undefined, each: (value: T) => unknown = (v) => v): unknown {
  return value == null ? undefined : each(value);
}

// Manifest

export interface ManifestRemote {
  /** The Module Federation container name. */
  name?: string | null;
  /** The remote entry's path inside the bundle. */
  entry?: string | null;
}

export const ManifestRemoteSchema: z.ZodType<ManifestRemote> = serde(
  z.object({
    name: z.string().nullish(),
    entry: z.string().nullish(),
  }),
  { name: "ManifestRemote" },
) as unknown as z.ZodType<ManifestRemote>;

export function serializeManifestRemote(remote: ManifestRemote): unknown {
  return ordered([
    ["name", opt(remote.name)],
    ["entry", opt(remote.entry)],
  ]);
}

export type ExposeKind = "page" | "section" | "widget";

export const ExposeKindSchema: z.ZodType<ExposeKind> = serde(z.enum(["page", "section", "widget"]), { name: "ExposeKind" });

export interface Expose {
  kind: ExposeKind;
}

export const ExposeSchema: z.ZodType<Expose> = serde(z.object({ kind: ExposeKindSchema }), { name: "Expose" });

export function serializeExpose(expose: Expose): unknown {
  return ordered([["kind", expose.kind]]);
}

export interface ContributedSpace {
  id: string;
  name: string;
  icon?: string | null;
  /** A page id of the same plugin. */
  home: string;
  /** An `i64`. */
  index?: number | bigint | null;
  /**
   * Added in 0.3.0, optional: `true` shows the space as its own collapsible group in the sidebar, `false` as
   * a titled list under More. Absent, the app makes the spaces of a service module's plugin (`service.<id>`) groups.
   */
  group?: boolean | null;
}

export const ContributedSpaceSchema: z.ZodType<ContributedSpace> = serde(
  z.object({
    id: z.string(),
    name: z.string(),
    icon: z.string().nullish(),
    home: z.string(),
    index: i64Exact().nullish(),
    group: z.boolean().nullish(),
  }),
  { name: "ContributedSpace" },
) as unknown as z.ZodType<ContributedSpace>;

export function serializeContributedSpace(space: ContributedSpace): unknown {
  return ordered([
    ["id", space.id],
    ["name", space.name],
    ["icon", opt(space.icon)],
    ["home", space.home],
    ["index", opt(space.index, intValue)],
    ["group", opt(space.group)],
  ]);
}

export interface ContributedPage {
  id: string;
  title: string;
  icon?: string | null;
  /** The expose that renders it (`./Board`). */
  component: string;
}

export const ContributedPageSchema: z.ZodType<ContributedPage> = serde(
  z.object({
    id: z.string(),
    title: z.string(),
    icon: z.string().nullish(),
    component: z.string(),
  }),
  { name: "ContributedPage" },
) as unknown as z.ZodType<ContributedPage>;

export function serializeContributedPage(page: ContributedPage): unknown {
  return ordered([
    ["id", page.id],
    ["title", page.title],
    ["icon", opt(page.icon)],
    ["component", page.component],
  ]);
}

export interface ContributedNav {
  /** The space it goes in. */
  space: string;
  /** A page id of the same plugin. */
  page: string;
  label?: string | null;
  icon?: string | null;
  /** An `i64`. */
  index?: number | bigint | null;
}

export const ContributedNavSchema: z.ZodType<ContributedNav> = serde(
  z.object({
    space: z.string(),
    page: z.string(),
    label: z.string().nullish(),
    icon: z.string().nullish(),
    index: i64Exact().nullish(),
  }),
  { name: "ContributedNav" },
) as unknown as z.ZodType<ContributedNav>;

export function serializeContributedNav(nav: ContributedNav): unknown {
  return ordered([
    ["space", nav.space],
    ["page", nav.page],
    ["label", opt(nav.label)],
    ["icon", opt(nav.icon)],
    ["index", opt(nav.index, intValue)],
  ]);
}

/** The spaces, pages and nav entries a plugin adds to the layout of the people it reaches. */
export interface Contributes {
  spaces: ContributedSpace[];
  pages: ContributedPage[];
  nav: ContributedNav[];
}

export const ContributesSchema: z.ZodType<Contributes> = serde(
  z.object({
    spaces: z.array(ContributedSpaceSchema).default(() => []),
    pages: z.array(ContributedPageSchema).default(() => []),
    nav: z.array(ContributedNavSchema).default(() => []),
  }),
  { name: "Contributes" },
) as unknown as z.ZodType<Contributes>;

/** `Contributes::default()`. */
export function defaultContributes(): Contributes {
  return { spaces: [], pages: [], nav: [] };
}

/** A `Vec` with `skip_serializing_if = "Vec::is_empty"`. */
function nonEmpty<T>(list: T[], each: (value: T) => unknown): unknown {
  return list.length === 0 ? undefined : list.map(each);
}

export function serializeContributes(contributes: Contributes): unknown {
  return ordered([
    ["spaces", nonEmpty(contributes.spaces, serializeContributedSpace)],
    ["pages", nonEmpty(contributes.pages, serializeContributedPage)],
    ["nav", nonEmpty(contributes.nav, serializeContributedNav)],
  ]);
}

/** What a plugin says about itself (its manifest); every key is optional. */
export interface Manifest {
  version?: string | null;
  remote?: ManifestRemote | null;
  /** Expose name (`./Board`) to what it is. */
  exposes: Record<string, Expose>;
  contributes: Contributes;
  /**
   * Permissions the plugin needs, such as `x.tasks:read`.
   * People without every one of them do not get it in their layout, so they never open a page that can only fail.
   */
  requires: string[];
}

export const ManifestSchema: z.ZodType<Manifest> = serde(
  z.object({
    version: z.string().nullish(),
    remote: ManifestRemoteSchema.nullish(),
    exposes: z.record(z.string(), ExposeSchema).default(() => ({})),
    contributes: ContributesSchema.default(defaultContributes),
    requires: z.array(z.string()).default(() => []),
  }),
  { name: "Manifest" },
) as unknown as z.ZodType<Manifest>;

/** `Manifest::default()`. */
export function defaultManifest(): Manifest {
  return { exposes: {}, contributes: defaultContributes(), requires: [] };
}

export function serializeManifest(manifest: Manifest): unknown {
  return ordered([
    ["version", opt(manifest.version)],
    ["remote", opt(manifest.remote, serializeManifestRemote)],
    ["exposes", sortedMap(manifest.exposes, serializeExpose)],
    ["contributes", serializeContributes(manifest.contributes)],
    ["requires", manifest.requires.length === 0 ? undefined : [...manifest.requires]],
  ]);
}

/** The exact text of `serde_json::to_vec(&manifest)` (hash its UTF-8 bytes for digests). */
export function manifestJson(manifest: Manifest): string {
  return jsonText(serializeManifest(manifest));
}

// Plugins in layouts

/** How a client loads a plugin: its container name and remote entry URL. */
export interface PluginRemote {
  name: string;
  entry: string;
}

export const PluginRemoteSchema: z.ZodType<PluginRemote> = serde(
  z.object({
    name: z.string(),
    entry: z.string(),
  }),
  { name: "PluginRemote" },
);

export function serializePluginRemote(remote: PluginRemote): unknown {
  return ordered([
    ["name", remote.name],
    ["entry", remote.entry],
  ]);
}

export type PluginStatus = "available" | "installed" | "update" | "dismissed";

export const PluginStatusSchema: z.ZodType<PluginStatus> = serde(z.enum(["available", "installed", "update", "dismissed"]), {
  name: "PluginStatus",
});

/** One plugin in a person's layout inputs. */
export interface PluginInput {
  id: string;
  version: string;
  digest: string;
  remote: PluginRemote;
  exposes: Record<string, Expose>;
  contributes: Contributes;
  settings: Record<string, unknown>;
  status: PluginStatus;
}

export const PluginInputSchema: z.ZodType<PluginInput> = serde(
  z.object({
    id: z.string(),
    version: z.string(),
    digest: z.string(),
    remote: PluginRemoteSchema,
    exposes: z.record(z.string(), ExposeSchema),
    contributes: ContributesSchema,
    // A `serde_json::Map`: any JSON values (core's `F64` and raw JSON integers included).
    settings: z.record(z.string(), jsonValueSchema()),
    status: PluginStatusSchema,
  }),
  { name: "PluginInput" },
) as unknown as z.ZodType<PluginInput>;

export function serializePluginInput(input: PluginInput): unknown {
  return ordered([
    ["id", input.id],
    ["version", input.version],
    ["digest", input.digest],
    ["remote", serializePluginRemote(input.remote)],
    ["exposes", sortedMap(input.exposes, serializeExpose)],
    ["contributes", serializeContributes(input.contributes)],
    ["settings", sortKeys(input.settings)],
    ["status", input.status],
  ]);
}

/** The exact text of `serde_json::to_vec(&input)`. */
export function pluginInputJson(input: PluginInput): string {
  return jsonText(serializePluginInput(input));
}

// Admin API

export type SourceKind = "upload" | "url";

export const SourceKindSchema: z.ZodType<SourceKind> = serde(z.enum(["upload", "url"]), { name: "SourceKind" });

export interface VersionSource {
  kind: SourceKind;
  url?: string | null;
}

export const VersionSourceSchema: z.ZodType<VersionSource> = serde(
  z.object({
    kind: SourceKindSchema,
    url: z.string().nullish(),
  }),
  { name: "VersionSource" },
) as unknown as z.ZodType<VersionSource>;

export function serializeVersionSource(source: VersionSource): unknown {
  return ordered([
    ["kind", source.kind],
    ["url", opt(source.url)],
  ]);
}

export interface PluginVersion {
  version: string;
  digest: string;
  source: VersionSource;
  /** RFC 3339, as chrono serializes `DateTime<Utc>`. */
  created_at: string;
}

export const PluginVersionSchema: z.ZodType<PluginVersion> = serde(
  z.object({
    version: z.string(),
    digest: z.string(),
    source: VersionSourceSchema,
    // `DateTime<Utc>`: chrono's text, as core's serde layer reads it.
    created_at: datetime(),
  }),
  { name: "PluginVersion" },
);

export function serializePluginVersion(version: PluginVersion): unknown {
  return ordered([
    ["version", version.version],
    ["digest", version.digest],
    ["source", serializeVersionSource(version.source)],
    ["created_at", version.created_at],
  ]);
}

/** A registered plugin as admins manage it. */
export interface PluginSummary {
  id: string;
  name: string;
  description: string;
  icon?: string | null;
  enabled: boolean;
  audience: Audience;
  current_version?: string | null;
  contributes: Contributes;
  versions: PluginVersion[];
}

export const PluginSummarySchema: z.ZodType<PluginSummary> = serde(
  z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    icon: z.string().nullish(),
    enabled: z.boolean(),
    audience: AudienceSchema,
    // `Option` without `#[serde(default)]`: serde still reads a missing key as `None`.
    current_version: z.string().nullish(),
    contributes: ContributesSchema,
    versions: z.array(PluginVersionSchema),
  }),
  { name: "PluginSummary" },
) as unknown as z.ZodType<PluginSummary>;

export function serializePluginSummary(summary: PluginSummary): unknown {
  const audience = serializeAudience(summary.audience);
  return ordered([
    ["id", summary.id],
    ["name", summary.name],
    ["description", summary.description],
    ["icon", opt(summary.icon)],
    ["enabled", summary.enabled],
    [
      "audience",
      ordered([
        ["everyone", audience.everyone],
        ["people", audience.people],
        ["roles", audience.roles],
        ["groups", audience.groups],
      ]),
    ],
    ["current_version", summary.current_version ?? null],
    ["contributes", serializeContributes(summary.contributes)],
    ["versions", summary.versions.map(serializePluginVersion)],
  ]);
}

/** `PUT /api/v1/platform/plugins/{id}`: registers a plugin or renames it. */
export interface PluginPut {
  name: string;
  description: string;
  icon?: string | null;
}

export const PluginPutSchema: z.ZodType<PluginPut> = serde(
  z.object({
    name: z.string(),
    description: z.string().default(""),
    icon: z.string().nullish(),
  }),
  { name: "PluginPut" },
) as unknown as z.ZodType<PluginPut>;

export function serializePluginPut(put: PluginPut): unknown {
  return ordered([
    ["name", put.name],
    ["description", put.description],
    ["icon", opt(put.icon)],
  ]);
}

/** `PATCH /api/v1/platform/plugins/{id}`: turn it on or off, choose who it reaches and which version runs. */
export interface PluginPatch {
  enabled?: boolean | null;
  audience?: Audience | null;
  current_version?: string | null;
}

export const PluginPatchSchema: z.ZodType<PluginPatch> = serde(
  z.object({
    enabled: z.boolean().nullish(),
    audience: AudienceSchema.nullish(),
    current_version: z.string().nullish(),
  }),
  { name: "PluginPatch" },
) as unknown as z.ZodType<PluginPatch>;

/** `PluginPatch::default()`. */
export function defaultPluginPatch(): PluginPatch {
  return {};
}

export function serializePluginPatch(patch: PluginPatch): unknown {
  return ordered([
    ["enabled", opt(patch.enabled)],
    ["audience", opt(patch.audience, serializeAudience)],
    ["current_version", opt(patch.current_version)],
  ]);
}

/** `POST /api/v1/platform/plugins/{id}/versions` with JSON: a remote entry served elsewhere. */
export interface RemoteVersion {
  /** The `https` URL of the remote entry (`…/remoteEntry.js`). */
  url: string;
  /** The plugin's manifest; when absent the server reads `omegastar-plugin.json` next to the entry. */
  manifest?: Manifest | null;
}

export const RemoteVersionSchema: z.ZodType<RemoteVersion> = serde(
  z.object({
    url: z.string(),
    manifest: ManifestSchema.nullish(),
  }),
  { name: "RemoteVersion" },
) as unknown as z.ZodType<RemoteVersion>;

export function serializeRemoteVersion(remote: RemoteVersion): unknown {
  return ordered([
    ["url", remote.url],
    ["manifest", opt(remote.manifest, serializeManifest)],
  ]);
}

/** `POST /api/v1/platform/plugins/{id}/versions` as `multipart/form-data`: a built bundle. */
export interface BundleUpload {
  /** A `.zip` or `.tar.gz` of the built plugin. */
  bundle: string;
}

export const BundleUploadSchema: z.ZodType<BundleUpload> = serde(z.object({ bundle: z.string() }), { name: "BundleUpload" });

export function serializeBundleUpload(upload: BundleUpload): unknown {
  return { bundle: upload.bundle };
}

/** A new version: its name, digest, and what the server noticed about it. */
export interface PluginIngest {
  version: string;
  digest: string;
  warnings: string[];
}

export const PluginIngestSchema: z.ZodType<PluginIngest> = serde(
  z.object({
    version: z.string(),
    digest: z.string(),
    warnings: z.array(z.string()),
  }),
  { name: "PluginIngest" },
);

export function serializePluginIngest(ingest: PluginIngest): unknown {
  return { version: ingest.version, digest: ingest.digest, warnings: [...ingest.warnings] };
}
